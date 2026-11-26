import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { INSTALL_TIMEOUT_MS, type Adb } from '../adb/adb.js';
import { AdbError } from '../adb/errors.js';
import type { AdbDevice, DeviceFacts } from '../adb/parse.js';
import { readApkInfo, type ApkInfo } from '../apk/manifest.js';
import { checkApkSignature } from '../apk/signing.js';
import { cancelRequested } from '../cancel.js';
import { CANCEL_MESSAGES, emitEvent, watchCancel, type CompanionEvent, type EventListener } from '../events.js';
import { DownloadError, downloadPackage, removePartial } from '../index-client/download.js';
import { IndexContentError, IndexUnavailableError, type DownloadTarget, type IndexClient } from '../index-client/index-client.js';
import { isPackageName, OFFICIAL_SIGNERS, SETTINGS } from '../pack/format.js';
import { extractEntry, inspectSource, storedEntrySource, type Problem } from '../pack/inspector.js';
import { readSettingsArchiveFacts } from '../pack/settings-archive.js';
import { readEntryBytes } from '../pack/zip.js';
import { listedEntries, type PackManifest } from '../pack/manifest.js';
import { writePack, type EntryContent } from '../pack/writer.js';
import type { ZipEntry } from '../pack/zip.js';
import { FileSource } from '../util/source.js';
import { ENTRY_AUTHORITY, EntryClient, FEATURE_PLUGINS, HOST_PACKAGE, type InfoAnswer, type TaskRecord, type TaskResult } from './entry.js';
import { ACCESSIBILITY_ID, grantFailed, grantPlan, withAccessibilityService, type GrantStep } from './grants.js';
import { inboxRoute, writeInbox, type InboxRoute } from './inbox.js';
import {
    needsIndex,
    planHost,
    planPlugins,
    type EmbeddedCheck,
    type HostCandidate,
    type HostPlan,
    type IndexRelease,
    type PlanIndex,
    type PlanInstalled,
    type PluginPlan,
} from './plan.js';
import { RETIRED_PACKAGES } from './retired.js';

/**
 * The deploy command (P7.5): a pack onto devices over adb with no tap on the device. For each device, in parallel
 * when several are chosen (R10): AutoJs6 (T18) -> the plugins with adb (T33; embedded, or from the official index for
 * manifest-only packs, an ABI mismatch or --latest, D3 / D11) -> permissions with adb (T17) -> the slim pack (T16) and
 * the password file into the inbox (Q26 A, D9) -> `apply` -> `status` until the task ends -> the report. Setting
 * values and the password never reach the output (R4).
 */

export interface DeployOptions {
    pack: string;
    serials?: string[];
    all?: boolean;
    hostApk?: string;
    latest?: boolean;
    offline?: boolean;
    plugins?: boolean;
    settings?: boolean;
    permissions?: boolean;
    files?: boolean;
    /** Comma-separated setting category ids (Q27 A: without them the defaults of the import wizard). */
    categories?: string;
    filePolicy?: 'skip' | 'overwrite';
    /** The password of the sealed settings (D9); zeroed by the caller after deploy. */
    password?: Buffer | null;
    /**
     * The plugins whose settings to import (appendix C Q38 B): package names, or the part after
     * `io.github.supermonster003.autojs6.plugin.`; an empty list imports none; undefined or null imports those the
     * import wizard ticks. Needs AutoJs6 whose unattended entry lists the feature `plugins` (T44), checked on each
     * device before plugins or permissions are touched. Since 1.1.0.
     */
    pluginSettings?: readonly string[] | null;
    dryRun?: boolean;
    /** How long to wait for the task on the device (default 30 min). */
    taskTimeoutMs?: number;
    /**
     * Cancels the deployment when aborted (P11.3, T51, since 1.2.0). Checked before each device starts, before each
     * package is installed, before each permission is granted, before the inbox is written and before apply; an adb
     * install under way finishes, a download stops and leaves no file, a task already started is waited for (up to
     * taskTimeoutMs) and reported as usual. What was left out is `cancelled` / `CANCELLED` in the report.
     */
    signal?: AbortSignal;
}

export interface DeployEnvironment {
    adb: Adb;
    /** The official index client, created when a plan needs it. */
    index: () => IndexClient;
    /** The package store for downloads (P7.6). */
    cacheDir: string;
    /** The progress lines of the command line, by device (the `message` of the events that have one). */
    progress?: (serial: string, text: string) => void;
    /** Progress events (P9.2, since 1.1.0). */
    onEvent?: EventListener;
    now?: () => number;
    delay?: (ms: number) => Promise<void>;
    tempRoot?: string;
    /** A random part of the inbox file names (tests make it fixed). */
    nonce?: () => string;
    /** The poll interval of status (long polling, default 15 s) and of the inbox listing. */
    statusWaitMs?: number;
    inboxPollMs?: number;
}

/** The pack failed its checks: nothing is deployed (exit status 1). */
export class PackRejectedError extends Error {
    constructor(readonly file: string, readonly problems: Problem[]) {
        super(`the pack ${file} has ${problems.length} problem(s); nothing was deployed`);
        this.name = 'PackRejectedError';
    }
}

/** A package given to deploy is refused before any device is touched (R3; exit status 1). */
export class PackageRefusedError extends Error {
    constructor(message: string, readonly hint?: string) {
        super(message);
        this.name = 'PackageRefusedError';
    }
}

/** A step of one device failed; the device's report says which and why. */
export class StepError extends Error {
    constructor(readonly step: string, message: string, readonly hint?: string) {
        super(message);
        this.name = 'StepError';
    }
}

/** Internal: the caller cancelled (P11.3); [steps] are the steps left out that have no item in the report. */
class Cancelled extends Error {
    constructor(readonly steps: readonly string[] = []) {
        super('cancelled');
        this.name = 'Cancelled';
    }
}

/** `cancelled` (since 1.2.0) only when the caller asked to cancel and an item was left out because of it. */
export type DeviceStatus = 'done' | 'incomplete' | 'failed' | 'planned' | 'cancelled';

export type PluginOutcome = 'INSTALLED' | 'SKIPPED' | 'FAILED' | 'NOT_APPLICABLE' | 'UNAVAILABLE' | 'REJECTED' | 'EXCLUDED' | 'PLANNED' | 'CANCELLED';

export interface PluginReport extends PluginPlan {
    outcome: PluginOutcome;
    message: string | null;
    hint: string | null;
    /** What the task reported for the plugin (outcome, ready, plugin center switch). */
    onDevice: { outcome: string; ready: boolean | null; enabled: boolean | null } | null;
}

export interface HostReport extends HostPlan {
    outcome: 'INSTALLED' | 'SKIPPED' | 'KEPT' | 'FAILED' | 'PLANNED' | 'CANCELLED';
    message: string | null;
    hint: string | null;
}

export interface GrantReport {
    id: string;
    /**
     * GRANTED by adb, FAILED, ON_DEVICE (no adb way, T17), NOT_NEEDED on this API level, PLANNED (--dry-run), CANCELLED
     * (not granted because the caller cancelled, since 1.2.0).
     */
    outcome: 'GRANTED' | 'FAILED' | 'ON_DEVICE' | 'NOT_NEEDED' | 'PLANNED' | 'CANCELLED';
    commands: string[];
    reason: 'files' | null;
    message: string | null;
}

export interface DeviceReport {
    serial: string;
    model: string;
    sdk: number;
    release: string;
    abis: string[];
    rom: DeviceFacts['rom'] | null;
    status: DeviceStatus;
    /** The step that stopped the device, when it failed. */
    error: { step: string; message: string; hint: string | null } | null;
    /** Items not done although the device did not fail (status incomplete, or cancelled). */
    undone: string[];
    durationMs: number;
    host: HostReport | null;
    plugins: PluginReport[];
    grants: GrantReport[] | null;
    inbox: { route: InboxRoute; pack: string; bytes: number; passwordFile: boolean } | null;
    /** [plugins]: the plugin settings asked for (null: those the import wizard ticks; since 1.1.0, Q38 B). */
    apply: { sections: string[]; categories: string | null; filePolicy: string | null; passwordFile: boolean; plugins: string[] | null } | null;
    task: { id: string; state: string; code: string | null; detail: string | null; durationMs: number } | null;
    result: TaskResult | null;
    notes: string[];
}

export interface DeployReport {
    pack: { file: string; bytes: number; name: string; plugins: number; settings: boolean; permissions: number; files: number; slimBytes: number | null };
    dryRun: boolean;
    devices: DeviceReport[];
    /** [cancelled]: only when the caller asked to cancel (since 1.2.0). */
    summary: { devices: number; done: number; incomplete: number; failed: number; planned: number; cancelled?: number };
    durationMs: number;
}

const PLUGIN_PREFIX = 'io.github.supermonster003.autojs6.plugin.';

/** The short name of a plugin package for messages. */
export function shortName(packageName: string): string {
    return packageName.startsWith(PLUGIN_PREFIX) ? packageName.slice(PLUGIN_PREFIX.length) : packageName;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function memo<T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
    let p = map.get(key);
    if (!p) {
        p = make();
        map.set(key, p);
        // A failure is not kept: another device may try again.
        p.catch(() => map.delete(key));
    }
    return p;
}

/** The sections the task applies (contract 5.2): those the pack has and the options keep. */
export function chosenSections(manifest: PackManifest, options: Pick<DeployOptions, 'settings' | 'permissions' | 'files'>): string[] {
    const sections: string[] = [];
    if (options.settings !== false && manifest.settings) sections.push('settings');
    if (options.permissions !== false && manifest.permissions) sections.push('permissions');
    if (options.files !== false && manifest.files) sections.push('files');
    return sections;
}

/** The slim pack of T16: pack.json without packages (the plugin list stays), the settings archive and the files. */
export function slimManifest(manifest: PackManifest): PackManifest {
    return { ...manifest, host: { ...manifest.host, apk: null }, plugins: manifest.plugins.map(p => ({ ...p, apk: null })) };
}

class Run {
    readonly extracted = new Map<string, Promise<string>>();
    readonly downloads = new Map<string, Promise<string>>();
    readonly verifiedDownloads = new Map<string, Promise<void>>();
    indexSnapshot: Promise<{ index: PlanIndex | null; retired: ReadonlyMap<string, string>; error: string | null }> | null = null;
    slim: Promise<{ file: string; size: number }> | null = null;
    readonly nonce: string;

    constructor(
        readonly options: DeployOptions,
        readonly env: DeployEnvironment,
        readonly source: FileSource,
        readonly manifest: PackManifest,
        readonly verified: Map<string, ZipEntry>,
        readonly embedded: ReadonlyMap<string, EmbeddedCheck>,
        readonly hostCandidate: HostCandidate | null,
        readonly temp: string,
        /** The plugin settings to ask for, by package name (null: the default ticks), and notes about the names. */
        readonly pluginSettings: { names: string[]; notes: string[] } | null = null,
    ) {
        this.nonce = env.nonce?.() ?? randomBytes(4).toString('hex');
    }

    get now(): () => number {
        return this.env.now ?? Date.now;
    }

    get delay(): (ms: number) => Promise<void> {
        return this.env.delay ?? sleep;
    }

    /** Whether the caller asked to cancel (P11.3). */
    get cancelled(): boolean {
        return cancelRequested(this.options.signal);
    }

    /** Sends [event] to the listener, and its message to the progress lines. */
    emit(event: CompanionEvent): void {
        emitEvent(this.env.onEvent, event);
        if (event.message !== null && event.serial !== null) this.env.progress?.(event.serial, event.message);
    }

    /** An embedded package written to the temporary directory once for all devices (checked while written, R5). */
    extract(entryName: string): Promise<string> {
        return memo(this.extracted, entryName, async () => {
            const entry = this.verified.get(entryName);
            const listed = listedEntries(this.manifest).get(entryName);
            if (!entry || !listed) throw new StepError('extract', `the pack has no checked entry ${entryName}`);
            const target = path.join(this.temp, `entry-${this.extracted.size}-${path.basename(entryName)}`);
            await extractEntry(this.source, entry, listed, target);
            return target;
        });
    }

    /** The slim pack, written once for all devices. */
    slimPack(): Promise<{ file: string; size: number }> {
        this.slim ??= (async () => {
            const contents = new Map<string, EntryContent>();
            const names = [...(this.manifest.settings ? [SETTINGS] : []), ...(this.manifest.files?.entries ?? []).map(f => `files/${f.path}`)];
            for (const name of names) {
                contents.set(name, { file: await this.extract(name) });
            }
            const file = path.join(this.temp, 'slim.aj6pack');
            await writePack(file, slimManifest(this.manifest), contents);
            return { file, size: (await stat(file)).size };
        })();
        return this.slim;
    }

    /** What deploy knows of the official index (once): the latest releases and the pack's versions of its plugins. */
    indexOnce(): Promise<{ index: PlanIndex | null; retired: ReadonlyMap<string, string>; error: string | null }> {
        this.indexSnapshot ??= (async () => {
            if (this.options.offline) return { index: null, retired: RETIRED_PACKAGES, error: null };
            try {
                const client = this.env.index();
                const latest = await client.latestReleases();
                const retired = await client.retiredPackages().catch(() => RETIRED_PACKAGES);
                const releases = new Map<string, IndexRelease[]>();
                for (const plugin of this.manifest.plugins) {
                    const list: IndexRelease[] = [];
                    const newest = latest.get(plugin.packageName);
                    if (newest) {
                        list.push({
                            versionCode: newest.versionCode,
                            versionName: newest.versionName,
                            abis: newest.supportedAbis ?? [],
                            minSdk: null,
                            requiresHostVersion: newest.requiresHostVersion,
                        });
                    }
                    if (newest && newest.versionCode !== plugin.versionCode && (plugin.apk === null || plugin.abis.length > 0)) {
                        const pinned = await client.releaseManifest(plugin.packageName, plugin.versionCode);
                        if (pinned) {
                            list.push({
                                versionCode: pinned.versionCode,
                                versionName: pinned.versionName,
                                abis: pinned.supportedAbis ?? [],
                                minSdk: null,
                                requiresHostVersion: plugin.requiresHostVersion,
                            });
                        }
                    }
                    if (list.length > 0) releases.set(plugin.packageName, list);
                }
                return { index: { releases }, retired: retired.size > 0 ? retired : RETIRED_PACKAGES, error: null };
            } catch (error) {
                if (error instanceof IndexUnavailableError || error instanceof IndexContentError) {
                    return { index: null, retired: RETIRED_PACKAGES, error: error.message };
                }
                throw error;
            }
        })();
        return this.indexSnapshot;
    }

    /** A package of the index, downloaded (or found in the package store) once for all devices and checked (T6, R3). */
    download(target: DownloadTarget, serial: string): Promise<string> {
        return memo(this.downloads, target.sha256, async () => {
            let printed = -1;
            let sent = -1;
            const client = this.env.index();
            const result = await downloadPackage(this.env.cacheDir, target, {
                fetch: client.fetch,
                userAgent: client.userAgent,
                signal: this.options.signal,
                onProgress: (done, total) => {
                    const percent = total > 0 ? Math.min(100, Math.floor((done * 100) / total)) : 0;
                    if (percent === sent) return;
                    sent = percent;
                    // The command line prints quarters; listeners get every percent.
                    const quarter = Math.floor(percent / 25) * 25;
                    const message = quarter !== printed ? `downloading ${shortName(target.packageName)} ${target.versionName} (${target.versionCode}): ${quarter}%` : null;
                    if (message) printed = quarter;
                    const { packageName, versionCode, versionName } = target;
                    this.emit({ type: 'download', serial, message, packageName, versionCode, versionName, doneBytes: done, totalBytes: total, percent });
                },
            }).catch(async error => {
                if (!this.cancelled) throw error;
                // Cancelled (P11.3): the download stops and leaves no part behind.
                await removePartial(this.env.cacheDir, target.sha256);
                throw new Cancelled();
            });
            const source = await FileSource.open(result.path);
            try {
                const verdict = await checkApkSignature(source);
                if (verdict.status !== 'official') {
                    throw new StepError('plugins', `the downloaded package of ${shortName(target.packageName)} is not signed with the official certificate (R3)`);
                }
                const info = await readApkInfo(source);
                if (info.packageName !== target.packageName || info.versionCode !== target.versionCode) {
                    throw new StepError('plugins', `the downloaded package is ${info.packageName} ${info.versionCode}, not ${target.packageName} ${target.versionCode} (R3)`);
                }
            } finally {
                await source.close();
            }
            return result.path;
        });
    }
}

/** Deploys [options.pack] to the chosen devices and returns the report; throws before any device for a bad pack. */
export async function deploy(options: DeployOptions, env: DeployEnvironment): Promise<DeployReport> {
    const now = env.now ?? Date.now;
    const started = now();
    const source = await FileSource.open(options.pack);
    let temp: string | undefined;
    const unwatch = watchCancel(options.signal, env.onEvent, CANCEL_MESSAGES.deploy);
    try {
        const inspected = await inspectSource(source);
        if (inspected.problems.length > 0 || !inspected.manifest) {
            throw new PackRejectedError(path.basename(options.pack), inspected.problems);
        }
        const manifest = inspected.manifest;
        const embedded = new Map<string, EmbeddedCheck>();
        const blobs = [manifest.host.apk, ...manifest.plugins.map(p => p.apk)].filter(b => b !== null);
        for (const blob of blobs) {
            const entry = inspected.verified.get(blob.file);
            if (!entry) continue;
            const apk = storedEntrySource(source, entry);
            const verdict = await checkApkSignature(apk);
            const info = await readApkInfo(apk).catch(() => null);
            embedded.set(blob.file, { official: verdict.status === 'official', packageName: info?.packageName ?? null, versionCode: info?.versionCode ?? null });
        }
        const hostCandidate = await hostCandidateOf(options, manifest, embedded);
        const pluginSettings = await pluginSettingsOf(options, source, manifest, inspected.verified);
        const devices = await env.adb.select({ serials: options.serials, all: options.all });
        temp = await mkdtemp(path.join(env.tempRoot ?? os.tmpdir(), 'autojs6-companion-'));
        const run = new Run(options, env, source, manifest, inspected.verified, embedded, hostCandidate, temp, pluginSettings);
        const reports = await Promise.all(devices.map(d => deployDevice(run, d)));
        const slim = run.slim ? await run.slim.catch(() => null) : null;
        const count = (s: DeviceStatus): number => reports.filter(r => r.status === s).length;
        return {
            pack: {
                file: path.basename(options.pack),
                bytes: source.size,
                name: manifest.name,
                plugins: manifest.plugins.length,
                settings: manifest.settings !== null,
                permissions: manifest.permissions?.entries.length ?? 0,
                files: manifest.files?.entries.length ?? 0,
                slimBytes: slim?.size ?? null,
            },
            dryRun: options.dryRun === true,
            devices: reports,
            summary: {
                devices: reports.length,
                done: count('done'),
                incomplete: count('incomplete'),
                failed: count('failed'),
                planned: count('planned'),
                ...(cancelRequested(options.signal) ? { cancelled: count('cancelled') } : {}),
            },
            durationMs: now() - started,
        };
    } finally {
        unwatch();
        await source.close();
        if (temp) await rm(temp, { recursive: true, force: true });
    }
}

/**
 * The plugin settings of --plugin-settings by package name (Q38 B): a name the settings archive of the pack has is
 * taken as it is; a short name (`mcp.server` for `io.github.supermonster003.autojs6.plugin.mcp.server`) is completed
 * when the archive has the plugin or the name has fewer than four parts. A name the archive does not have is still
 * passed on (the task lists it as ignored) with a note.
 */
async function pluginSettingsOf(
    options: DeployOptions,
    source: FileSource,
    manifest: PackManifest,
    verified: Map<string, ZipEntry>,
): Promise<{ names: string[]; notes: string[] } | null> {
    if (options.pluginSettings === undefined || options.pluginSettings === null) return null;
    const entry = verified.get(SETTINGS);
    const ids = manifest.settings && entry ? (await readSettingsArchiveFacts(await readEntryBytes(source, entry, manifest.settings.sizeBytes))).pluginIds : [];
    const names: string[] = [];
    const notes: string[] = [];
    for (const asked of options.pluginSettings) {
        const name = ids.includes(asked) || (!ids.includes(PLUGIN_PREFIX + asked) && asked.split('.').length > 3) ? asked : PLUGIN_PREFIX + asked;
        if (!isPackageName(name)) {
            throw new PackageRefusedError(`--plugin-settings: ${asked} is not a package name`);
        }
        if (names.includes(name)) continue;
        names.push(name);
        if (!ids.includes(name)) notes.push(`the settings of the pack have no settings of ${shortName(name)} (--plugin-settings)`);
    }
    return { names, notes };
}

async function hostCandidateOf(options: DeployOptions, manifest: PackManifest, embedded: ReadonlyMap<string, EmbeddedCheck>): Promise<HostCandidate | null> {
    if (options.hostApk) {
        const source = await FileSource.open(options.hostApk);
        let info: ApkInfo;
        let official: boolean;
        try {
            info = await readApkInfo(source).catch(error => {
                throw new PackageRefusedError(`--host-apk ${path.basename(options.hostApk!)} cannot be read as an APK: ${(error as Error).message}`);
            });
            official = (await checkApkSignature(source)).status === 'official';
        } finally {
            await source.close();
        }
        if (info.packageName !== HOST_PACKAGE) {
            throw new PackageRefusedError(`--host-apk is ${info.packageName}, not AutoJs6 (${HOST_PACKAGE})`, 'deploy installs AutoJs6 itself (the app with the unattended entry, T32).');
        }
        if (!official) {
            throw new PackageRefusedError(`--host-apk is not signed with the official certificate of AutoJs6 (R3)`);
        }
        return { source: 'option', packageName: info.packageName, versionCode: info.versionCode, versionName: info.versionName, official };
    }
    const blob = manifest.host.apk;
    if (!blob) return null;
    const check = embedded.get(blob.file);
    const matches = check?.packageName === manifest.host.packageName && check?.versionCode === manifest.host.versionCode;
    return {
        source: 'pack',
        packageName: check?.packageName ?? manifest.host.packageName,
        versionCode: check?.versionCode ?? null,
        versionName: manifest.host.versionName,
        official: check?.official === true && matches,
    };
}

function failure(error: unknown, step: string): { step: string; message: string; hint: string | null } {
    if (error instanceof StepError) return { step: error.step, message: error.message, hint: error.hint ?? null };
    if (error instanceof AdbError) return { step, message: error.message, hint: error.hint ?? null };
    if (error instanceof DownloadError) return { step, message: error.message, hint: null };
    return { step, message: error instanceof Error ? `${error.name}: ${error.message}` : String(error), hint: null };
}

async function deployDevice(run: Run, device: AdbDevice): Promise<DeviceReport> {
    const { adb } = run.env;
    const serial = device.serial;
    const started = run.now();
    const report: DeviceReport = {
        serial,
        model: device.model ?? '',
        sdk: 0,
        release: '',
        abis: [],
        rom: null,
        status: run.options.dryRun ? 'planned' : 'done',
        error: null,
        undone: [],
        durationMs: 0,
        host: null,
        plugins: [],
        grants: null,
        inbox: null,
        apply: null,
        task: null,
        result: null,
        notes: [],
    };
    if (run.cancelled) {
        // Cancelled before the device started (P11.3): nothing is read from it or changed on it.
        report.status = 'cancelled';
        report.undone = ['device: CANCELLED'];
        run.emit({ type: 'device', serial, status: 'cancelled', message: null });
        return report;
    }
    let step = 'device';
    run.emit({ type: 'device', serial, status: 'started', message: null });
    try {
        const facts = await adb.facts(serial);
        Object.assign(report, { model: facts.model || report.model, sdk: facts.sdk, release: facts.release, abis: facts.abis, rom: facts.rom });
        const names = [HOST_PACKAGE, ...run.manifest.plugins.map(p => p.packageName)];
        const installed = await adb.installedPackages(serial, names);

        step = 'host';
        const hostInstalled = installed.get(HOST_PACKAGE)?.versionCode ?? null;
        const hostPlan = planHost(HOST_PACKAGE, run.hostCandidate, hostInstalled);
        report.host = { ...hostPlan, outcome: 'PLANNED', message: null, hint: null };
        let hostVersion = hostInstalled;
        if (hostPlan.action === 'MISSING') {
            throw new StepError(
                'host',
                `AutoJs6 is not installed on ${serial} and ${hostPlan.reason === 'NO_PACKAGE' ? 'the pack has no AutoJs6 package' : 'the AutoJs6 package of the pack cannot be used (not official or another package)'}`,
                'Pass --host-apk with an AutoJs6 package (6.8.1 or later).',
            );
        }
        const sections = chosenSections(run.manifest, run.options);
        if (sections.length > 0 && (hostPlan.action === 'KEEP' || hostPlan.action === 'SKIP')) {
            // T43: the AutoJs6 that stays must have the unattended entry; checked before anything is changed (read only,
            // so a dry run tells it too), not after the plugins are installed and the permissions granted.
            if ((await adb.declaresProvider(serial, HOST_PACKAGE, ENTRY_AUTHORITY)) === false) {
                throw new StepError(
                    'host',
                    `AutoJs6 on ${serial} has no unattended entry (installed: ${hostInstalled}); nothing was changed`,
                    'It needs AutoJs6 6.8.1 or later (the app, not a packaged script app); pass --host-apk with a newer AutoJs6 package.',
                );
            }
        }
        if (!run.options.dryRun) {
            if (hostPlan.action === 'INSTALL') {
                if (run.cancelled) {
                    // The plugins are planned for the AutoJs6 installed by this step: they are left out unplanned.
                    report.host.outcome = 'CANCELLED';
                    throw new Cancelled(stepsLeftOut(run, sections, facts.sdk));
                }
                const apk = hostPlan.source === 'option' ? run.options.hostApk! : await run.extract(run.manifest.host.apk!.file);
                run.emit({
                    type: 'install',
                    serial,
                    message: `installing AutoJs6 ${hostPlan.versionName ?? ''} (${hostPlan.versionCode})`,
                    packageName: HOST_PACKAGE,
                    versionCode: hostPlan.versionCode,
                    versionName: hostPlan.versionName,
                    source: hostPlan.source === 'option' ? 'option' : 'pack',
                });
                const t = run.now();
                const result = await adb.install(serial, apk, await installTimeout(apk));
                if (!result.ok) {
                    report.host.outcome = 'FAILED';
                    throw new StepError('host', `installing AutoJs6 failed: ${result.code} ${result.message}`, result.hint);
                }
                report.host.outcome = 'INSTALLED';
                report.host.message = `${Math.round((run.now() - t) / 100) / 10} s`;
                hostVersion = hostPlan.versionCode;
            } else {
                report.host.outcome = hostPlan.action === 'SKIP' ? 'SKIPPED' : 'KEPT';
            }
        }
        if (run.pluginSettings && sections.includes('settings')) {
            // T44: an AutoJs6 without the plugins extra (Q38 B) would refuse it only at apply, after the plugins and the
            // permissions; asked here, before them (read only, so a dry run would change nothing; it does not call).
            if (run.options.dryRun) {
                report.notes.push('--plugin-settings needs AutoJs6 whose unattended entry has the feature plugins; checked when deploying');
            } else {
                const info = await new EntryClient(adb, serial, undefined, run.delay).info();
                if (!(info.features ?? []).includes(FEATURE_PLUGINS)) {
                    throw new StepError(
                        'host',
                        `AutoJs6 on ${serial} (${info.host.versionName}, ${info.host.versionCode}) cannot choose plugin settings (--plugin-settings, --no-plugin-settings); ${hostPlan.action === 'INSTALL' ? 'only AutoJs6 was installed' : 'nothing was changed'}`,
                        'It needs an AutoJs6 whose unattended entry lists the feature plugins: pass --host-apk with a newer AutoJs6, or leave the option out to import the plugin settings the import wizard ticks.',
                    );
                }
            }
            report.notes.push(...run.pluginSettings.notes);
        }

        step = 'plugins';
        const pluginChoices = { latest: run.options.latest === true, plugins: run.options.plugins !== false };
        const planDevice = { sdk: facts.sdk, abis: facts.abis, hostVersionCode: hostVersion };
        let index: PlanIndex | null = null;
        let retired: ReadonlyMap<string, string> = RETIRED_PACKAGES;
        if (needsIndex(run.manifest, planDevice, pluginChoices)) {
            const snapshot = await run.indexOnce();
            index = snapshot.index;
            retired = snapshot.retired;
            if (snapshot.error) report.notes.push(`official index unreachable: ${snapshot.error}`);
        }
        const officialOf = new Map<string, PlanInstalled>();
        for (const plugin of run.manifest.plugins) {
            const info = installed.get(plugin.packageName);
            if (!info || info.versionCode === null) continue;
            let official: boolean | null = null;
            if (pluginChoices.plugins) {
                // Reading the signing block of the installed base.apk takes about 2 s on a phone (P7.3).
                const signers = await adb.installedSigners(serial, plugin.packageName).catch(() => null);
                official = signers === null || signers.scheme === null ? null : signers.signerSha256.some(s => OFFICIAL_SIGNERS.has(s));
            }
            officialOf.set(plugin.packageName, { versionCode: info.versionCode, official });
        }
        const plans = planPlugins(run.manifest, planDevice, officialOf, index, pluginChoices, run.embedded, retired);
        // Only when a plugin would have taken a package of the index (not for plugins installed already).
        if (run.options.offline && plans.some(p => p.reason === 'OFFLINE')) report.notes.push('official index not used (--offline)');
        report.plugins = plans.map(p => ({ ...p, outcome: 'PLANNED', message: null, hint: null, onDevice: null }));
        for (const plugin of report.plugins) {
            if (run.options.dryRun) continue;
            plugin.outcome = await installPlugin(run, serial, facts, plugin);
        }

        step = 'permissions';
        const filesChosen = sections.includes('files');
        const steps = grantSteps(run, sections, facts.sdk);
        report.grants = [];
        for (const s of steps) {
            report.grants.push(await grant(run, serial, s));
        }

        step = 'apply';
        const route = await inboxRoute(adb, serial);
        const passwordGiven = !!run.options.password && run.options.password.length > 0 && sections.includes('settings') && run.manifest.settings !== null;
        report.apply = {
            sections,
            categories: sections.includes('settings') ? (run.options.categories ?? null) : null,
            filePolicy: filesChosen ? (run.options.filePolicy ?? null) : null,
            passwordFile: passwordGiven,
            plugins: sections.includes('settings') && run.pluginSettings ? run.pluginSettings.names : null,
        };
        if (run.manifest.settings?.passwordSlot && sections.includes('settings') && !passwordGiven) {
            report.notes.push('the pack has settings sealed with a password; without the password they are left out (D9)');
        }
        if (sections.length === 0) {
            report.notes.push('no part of the pack is chosen: apply is skipped');
            report.apply = null;
        }
        if (run.options.dryRun) {
            report.inbox = { route, pack: '', bytes: 0, passwordFile: passwordGiven };
            return finish(run, report, started);
        }
        if (sections.length === 0) return finish(run, report, started);

        // Cancelled during the plugins or the grants: the entry is not asked and the slim pack not made.
        if (run.cancelled) throw new Cancelled(['apply: CANCELLED']);
        const entry = new EntryClient(adb, serial, undefined, run.delay);
        const info = await entry.info();
        if (info.task) {
            throw new StepError('apply', `AutoJs6 on ${serial} is already applying a pack (task ${info.task.id}, ${info.task.phase})`, 'Wait until it ends, then run deploy again.');
        }
        const slim = await run.slimPack();
        const packName = `aj6c-${run.nonce}.aj6pack`;
        const passwordName = `aj6c-${run.nonce}.pw`;
        if (run.cancelled) throw new Cancelled(['apply: CANCELLED']);
        report.inbox = { route, pack: packName, bytes: slim.size, passwordFile: passwordGiven };
        run.emit({ type: 'inbox', serial, route, bytes: slim.size, message: `writing the slim pack (${slim.size} bytes) into the inbox (${route === 'write' ? 'content write' : 'adb push'})` });
        const inboxOptions = { delay: run.delay, now: run.now, pollMs: run.env.inboxPollMs };
        try {
            await writeInbox(adb, entry, route, info, packName, slim, inboxOptions);
            // The last check before apply, before the password file: a cancel never leaves the password in the inbox.
            // The slim pack stays in the private inbox until AutoJs6 removes it (contract 4); the finally removes a
            // pushed one.
            if (run.cancelled) throw new Cancelled(['apply: CANCELLED']);
            if (passwordGiven) await writeInbox(adb, entry, route, info, passwordName, run.options.password!, inboxOptions);
            const answer = await entry.apply(packName, {
                sections: sections.length < 3 ? sections.join(',') : undefined,
                categories: report.apply!.categories ?? undefined,
                filePolicy: report.apply!.filePolicy ?? undefined,
                passwordFile: passwordGiven ? passwordName : undefined,
                plugins: report.apply!.plugins === null ? undefined : report.apply!.plugins.join(','),
            });
            if (passwordGiven && answer.passwordFileDeleted !== true) {
                report.notes.push('AutoJs6 did not confirm that it deleted the password file');
            }
            if (answer.code !== 'STARTED' || typeof answer.taskId !== 'string') {
                throw new StepError('apply', `apply was refused: ${answer.code}${answer.detail ? ` (${answer.detail})` : ''}`, applyHint(answer.code));
            }
            const taskId = answer.taskId;
            run.emit({ type: 'task', serial, taskId, state: 'running', phase: '', message: `applying (task ${taskId.slice(0, 8)})` });
            let phase = '';
            const task = await entry.waitTask(answer.taskId, {
                timeoutMs: run.options.taskTimeoutMs ?? 30 * 60_000,
                pollMs: run.env.statusWaitMs ?? 15_000,
                now: run.now,
                onTask: t => {
                    if (t.phase !== phase || t.state !== 'running') {
                        phase = t.phase;
                        run.emit({ type: 'task', serial, taskId, state: t.state, phase, message: t.state === 'running' ? `applying: ${phase}` : null });
                    }
                },
            });
            reportTask(report, task);
        } finally {
            if (route === 'push' && info.inbox) {
                // The host deletes what it read; files of a refused or failed apply are removed here (contract 4).
                await adb.shellLine(serial, `rm -f ${[packName, passwordName].map(n => `'${info.inbox}/${n}'`).join(' ')}`).catch(() => undefined);
            }
        }
        return finish(run, report, started);
    } catch (error) {
        if (error instanceof Cancelled) return finish(run, report, started, error.steps);
        report.status = 'failed';
        report.error = failure(error, step);
        report.durationMs = run.now() - started;
        return report;
    } finally {
        run.emit({ type: 'device', serial, status: report.status, message: null });
    }
}

function applyHint(code: string): string | undefined {
    switch (code) {
        case 'BUSY':
            return 'AutoJs6 is applying another pack; wait until it ends and run deploy again.';
        case 'PASSWORD_EMPTY':
            return 'The password is empty: give the password of the pack, or none to leave the sealed settings out.';
        case 'BAD_ARGUMENT':
            return 'Check --categories (ids such as appearance,developer).';
        case 'INVALID_PACK':
            return 'The pack was damaged on the way: run deploy again.';
        default:
            return undefined;
    }
}

async function installPlugin(run: Run, serial: string, facts: DeviceFacts, plugin: PluginReport): Promise<PluginOutcome> {
    const name = shortName(plugin.packageName);
    switch (plugin.action) {
        case 'SKIP':
            return 'SKIPPED';
        case 'EXCLUDED':
            return 'EXCLUDED';
        case 'REJECTED':
            return 'REJECTED';
        case 'NOT_APPLICABLE':
            return 'NOT_APPLICABLE';
        case 'UNAVAILABLE':
            return 'UNAVAILABLE';
        default:
            break;
    }
    if (run.cancelled) return 'CANCELLED';
    const target = plugin.target!;
    let apk: string;
    try {
        if (plugin.action === 'INSTALL') {
            apk = await run.extract(target.entry!);
        } else {
            const resolved = await run.env.index().resolve(plugin.packageName, target.versionCode, facts.abis);
            if (!resolved) {
                plugin.message = `version ${target.versionCode} is not in the official index`;
                return 'UNAVAILABLE';
            }
            target.sizeBytes = resolved.target.sizeBytes;
            apk = await run.download(resolved.target, serial);
        }
    } catch (error) {
        if (error instanceof Cancelled) return 'CANCELLED';
        const f = failure(error, 'plugins');
        plugin.message = f.message;
        plugin.hint = f.hint;
        return error instanceof StepError ? 'REJECTED' : 'FAILED';
    }
    // A package downloaded before the cancel stays in the package store, complete and checked.
    if (run.cancelled) return 'CANCELLED';
    run.emit({
        type: 'install',
        serial,
        message: `installing ${name} ${target.versionName} (${target.versionCode})${target.source === 'index' ? ' from the official index' : ''}`,
        packageName: plugin.packageName,
        versionCode: target.versionCode,
        versionName: target.versionName,
        source: target.source === 'index' ? 'index' : 'pack',
    });
    const result = await run.env.adb.install(serial, apk, await installTimeout(apk));
    if (!result.ok) {
        plugin.message = `${result.code}: ${result.message}`;
        plugin.hint = result.hint ?? null;
        return 'FAILED';
    }
    return 'INSTALLED';
}

/**
 * How long adb install may take: at least INSTALL_TIMEOUT_MS, more for a large package (2 min + 5 s per MiB), since a
 * slow or busy device (an old phone, an emulator just after its first boot) can take minutes to install 50 MB.
 */
export async function installTimeout(apk: string): Promise<number> {
    const bytes = await stat(apk).then(s => s.size, () => 0);
    return Math.max(INSTALL_TIMEOUT_MS, 120_000 + Math.ceil(bytes / 1_048_576) * 5_000);
}

async function grant(run: Run, serial: string, step: GrantStep): Promise<GrantReport> {
    const report: GrantReport = { id: step.id, outcome: 'PLANNED', commands: step.commands.map(c => c.join(' ')), reason: step.reason ?? null, message: null };
    if (step.kind === 'on-device') {
        report.outcome = 'ON_DEVICE';
        return report;
    }
    if (step.kind === 'not-needed') {
        report.outcome = 'NOT_NEEDED';
        return report;
    }
    if (!run.options.dryRun && run.cancelled) {
        report.outcome = 'CANCELLED';
        return report;
    }
    const { adb } = run.env;
    if (step.kind === 'accessibility') {
        report.commands = ['settings put secure enabled_accessibility_services <current>:org.autojs.autojs6/...AccessibilityServiceUsher', 'settings put secure accessibility_enabled 1'];
        if (run.options.dryRun) return report;
        const current = await adb.shellStatus(serial, ['settings', 'get', 'secure', 'enabled_accessibility_services']);
        const next = withAccessibilityService(current.output, HOST_PACKAGE);
        if (next.already) {
            report.outcome = 'GRANTED';
            report.message = 'already on';
            return report;
        }
        const put = await adb.shellStatus(serial, ['settings', 'put', 'secure', 'enabled_accessibility_services', next.value]);
        const enabled = await adb.shellStatus(serial, ['settings', 'put', 'secure', 'accessibility_enabled', '1']);
        const failed = grantFailed(put.code, put.output) || grantFailed(enabled.code, enabled.output);
        report.outcome = failed ? 'FAILED' : 'GRANTED';
        if (failed) report.message = (put.output || enabled.output).trim().split('\n').pop()!.slice(0, 200);
        return report;
    }
    if (run.options.dryRun) return report;
    for (const command of step.commands) {
        const result = await adb.shellStatus(serial, command);
        if (grantFailed(result.code, result.output)) {
            report.outcome = 'FAILED';
            report.message = result.output.trim().split('\n').filter(Boolean).pop()?.slice(0, 200) ?? `exit ${result.code}`;
            return report;
        }
    }
    report.outcome = 'GRANTED';
    return report;
}

/** The grant steps of the device (appendix G): the permissions of the pack, and storage for the files. */
function grantSteps(run: Run, sections: readonly string[], sdk: number): GrantStep[] {
    const grantPermissions = run.options.permissions !== false && run.manifest.permissions !== null;
    return grantPlan({
        ids: grantPermissions ? run.manifest.permissions!.entries : [],
        accessibility: grantPermissions && run.manifest.permissions!.accessibilityService,
        storageForFiles: sections.includes('files'),
        pkg: HOST_PACKAGE,
        sdk,
    });
}

/** The steps after AutoJs6 that have work, for a deployment cancelled before AutoJs6 was installed. */
function stepsLeftOut(run: Run, sections: readonly string[], sdk: number): string[] {
    const steps: string[] = [];
    if (run.options.plugins !== false && run.manifest.plugins.length > 0) steps.push('plugins: CANCELLED');
    if (grantSteps(run, sections, sdk).some(s => s.kind !== 'on-device' && s.kind !== 'not-needed')) steps.push('permissions: CANCELLED');
    if (sections.length > 0) steps.push('apply: CANCELLED');
    return steps;
}

function reportTask(report: DeviceReport, task: TaskRecord): void {
    report.task = { id: task.id, state: task.state, code: task.code, detail: task.detail, durationMs: Math.max(0, task.updatedAt - task.createdAt) };
    report.result = task.result;
    const onDevice = new Map((task.result?.plugins ?? []).map(p => [p.packageName, p]));
    for (const plugin of report.plugins) {
        const p = onDevice.get(plugin.packageName);
        if (p) plugin.onDevice = { outcome: p.outcome, ready: p.ready, enabled: p.enabled };
    }
    if (task.state !== 'done' || task.code !== 'OK') {
        throw new StepError(
            'apply',
            `the task ended ${task.state} with ${task.code ?? 'no code'}${task.detail ? ` (${task.detail})` : ''}`,
            task.code === 'PASSWORD_WRONG'
                ? 'The password does not open the sealed settings; nothing was changed by the task. Run again with the right password, or without one.'
                : task.code === 'INTERRUPTED'
                  ? 'AutoJs6 was stopped during the task; run deploy again (finished parts are skipped).'
                  : undefined,
        );
    }
}

/**
 * Sets the status: failed already set; cancelled when items were left out because the caller cancelled (P11.3; with
 * [cancelledSteps], the steps left out that have no item); incomplete when items were not done (listed in undone);
 * else done.
 */
function finish(run: Run, report: DeviceReport, started: number, cancelledSteps: readonly string[] = []): DeviceReport {
    report.durationMs = run.now() - started;
    if (run.options.dryRun) {
        report.status = 'planned';
        return report;
    }
    const undone: string[] = [];
    if (report.host?.outcome === 'CANCELLED') undone.push('AutoJs6: CANCELLED');
    for (const p of report.plugins) {
        if (['FAILED', 'NOT_APPLICABLE', 'UNAVAILABLE', 'REJECTED', 'CANCELLED'].includes(p.outcome)) undone.push(`plugin ${shortName(p.packageName)}: ${p.outcome}`);
    }
    for (const g of report.grants ?? []) {
        if (g.outcome === 'FAILED' || g.outcome === 'CANCELLED') undone.push(`permission ${g.id}: ${g.outcome}`);
    }
    undone.push(...cancelledSteps);
    const r = report.result;
    if (r) {
        if (r.cancelled) undone.push('task cancelled');
        for (const part of ['settings', 'permissions'] as const) {
            const state = r[part]?.state;
            if (state === 'FAILED' || state === 'CANCELLED') undone.push(`${part}: ${state}`);
        }
        const files = (r.files ?? []).filter(f => ['FAILED', 'CONFLICT', 'REFUSED', 'CANCELLED'].includes(f.outcome));
        if (files.length > 0) undone.push(`files: ${files.length} not written (${[...new Set(files.map(f => f.outcome))].join(', ')})`);
    }
    report.undone = undone;
    const cancelled =
        cancelledSteps.length > 0 ||
        report.host?.outcome === 'CANCELLED' ||
        report.plugins.some(p => p.outcome === 'CANCELLED') ||
        (report.grants ?? []).some(g => g.outcome === 'CANCELLED');
    report.status = cancelled ? 'cancelled' : undone.length > 0 ? 'incomplete' : 'done';
    return report;
}

export { ACCESSIBILITY_ID };
export type { InfoAnswer };
