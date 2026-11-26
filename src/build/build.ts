import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { readApkInfo } from '../apk/manifest.js';
import { checkApkSignature } from '../apk/signing.js';
import { cancelRequested, CancelledError } from '../cancel.js';
import { UsageError } from '../cli/exit-codes.js';
import { HOST_PACKAGE } from '../deploy/entry.js';
import { RETIRED_PACKAGES } from '../deploy/retired.js';
import { CANCEL_MESSAGES, emitEvent, watchCancel, type EventListener } from '../events.js';
import { downloadPackage, removePartial } from '../index-client/download.js';
import type { IndexClient, LatestRelease } from '../index-client/index-client.js';
import { FILE_EXTENSION, FORMAT_VERSION, isFilePath, isPackageName, MAX_SETTINGS_BYTES, OFFICIAL_SIGNERS, SETTINGS, utf8Length } from '../pack/format.js';
import { inspectFile } from '../pack/inspector.js';
import { decodeManifest, encodeManifest, type FileEntry, type HostInfo, type PackManifest, type PermissionsInfo, type PluginInfo } from '../pack/manifest.js';
import { readSettingsArchiveFacts, type SettingsArchiveFacts } from '../pack/settings-archive.js';
import { writePack, type EntryContent } from '../pack/writer.js';
import { readEntryBytes, type ZipEntry } from '../pack/zip.js';
import { FileSource } from '../util/source.js';

/**
 * The build command (ROADMAP P9.1, D15): a companion pack made on a computer from a list of plugins of the official
 * index (embedded for the target ABIs, or manifest-only, D3), a settings archive exported on a device (--settings),
 * a permission profile (--permissions), a directory of files (--files-dir) and an AutoJs6 package (--host-apk). Only
 * officially signed packages go in (D4, T6): each downloaded package is checked for the official certificate and for
 * the package name and versionCode of the index before it is written (R3, as deploy does, T39). The pack follows
 * pack-format-v1.md (written by the rules of its section 5, T1, T24) and is checked as inspect checks it before it
 * gets its name; a failed or interrupted build leaves no file (R5). Setting values are never read out (R4).
 */

const PLUGIN_PREFIX = 'io.github.supermonster003.autojs6.plugin.';

/** The ABIs of a pack when none are given: phones (T45). */
export const DEFAULT_ABIS: readonly string[] = ['arm64-v8a'];

/**
 * The AutoJs6 pack.json names when neither --host-apk nor --settings tells one (T45): the first version that opens
 * companion packs.
 */
export const DEFAULT_HOST: Readonly<{ packageName: string; versionCode: number; versionName: string }> = {
    packageName: HOST_PACKAGE,
    versionCode: 6641,
    versionName: '6.8.1',
};

/** The lowest Android of AutoJs6 (pack.json device.sdk without --settings, T45). */
export const DEFAULT_SDK = 24;

/** Files of --files-dir at most (as the export wizard of the app, T27). */
export const MAX_FILES = 4000;

/** The entries of the permission wizard of AutoJs6 6.8.1 (D14), and the id that asks for the accessibility service. */
export const PERMISSION_IDS: readonly string[] = [
    'all_files_access',
    'post_notifications',
    'ignore_battery_optimizations',
    'display_over_other_apps',
    'usage_stats',
    'write_system_settings',
    'write_secure_settings',
    'project_media',
    'notification_access',
    'xiaomi_background_popup',
    'vivo_background_popup',
    'shizuku',
    'local_network',
];
export const ACCESSIBILITY_PERMISSION = 'accessibility_service';

/** A plugin to put in a pack. */
export interface BuildPluginSpec {
    /** The package name, or the part after `io.github.supermonster003.autojs6.plugin.` (`mcp.server`). */
    name: string;
    /** A versionCode of the official index; the latest release when absent. */
    versionCode?: number;
    /** false: listed only (manifest-only, D3), the device downloads it from the official index; default true. */
    embed?: boolean;
}

export interface BuildPermissions {
    /** Ids of the permission wizard (PERMISSION_IDS). */
    entries: readonly string[];
    /** Whether the device should turn the accessibility service of AutoJs6 on. */
    accessibilityService?: boolean;
}

export interface BuildOptions {
    /** The pack to write (`.aj6pack`). */
    output: string;
    /** Plugins as specs or as text (`name`, `name@versionCode`). */
    plugins?: ReadonlyArray<string | BuildPluginSpec>;
    /** Every plugin manifest-only (D3), whatever its spec says. */
    manifestOnly?: boolean;
    /** The target ABIs, in order of preference (default DEFAULT_ABIS): the embedded packages are those for them. */
    abis?: readonly string[];
    /** A settings archive exported on a device (`.zip`), or a pack whose settings to take (`.aj6pack`). */
    settings?: string;
    /** The permission profile: a pack or a JSON file (path), or the ids. */
    permissions?: string | readonly string[] | BuildPermissions;
    /** A directory whose files (all of them, recursively) the pack writes into the working directory of AutoJs6. */
    filesDir?: string;
    /** What the pack suggests for files that exist with other content (default skip, D13). */
    filePolicy?: 'skip' | 'overwrite';
    /** An AutoJs6 package to embed (official signature only). */
    hostApk?: string;
    /** The name of the pack, shown on the device. */
    name?: string;
    /** Replace [output] when it exists (default: refuse). */
    overwrite?: boolean;
    /** The time of pack.json `createdAt` (default now). */
    createdAt?: Date;
    /**
     * Cancels the build when aborted (P11.3, T51, since 1.2.0): checked before each download and before the pack is
     * written; a download under way stops and leaves no file. build then throws CancelledError and writes no pack.
     */
    signal?: AbortSignal;
}

export interface BuildEnvironment {
    /** The official index client, created when plugins are listed. */
    index: () => IndexClient;
    /** The package store for downloads (P7.6). */
    cacheDir: string;
    /** Progress events (P9.2). */
    onEvent?: EventListener;
    /** The version of the tool, for pack.json device.model. */
    version?: string;
    now?: () => number;
}

export interface BuildPluginReport {
    packageName: string;
    title: string;
    versionCode: number;
    versionName: string;
    /** false for a manifest-only plugin. */
    embedded: boolean;
    /** Native ABIs of the embedded package ([] without native code, or manifest-only). */
    abis: string[];
    sizeBytes: number | null;
    /** The release is the latest of the official index. */
    latest: boolean;
    /** A retired package name: its replacement (Q18 A, a hint only). */
    replacement: string | null;
    /** The download was found in the package store. */
    reused: boolean;
}

export interface BuildReport {
    pack: { file: string; path: string; bytes: number; sha256: string; name: string; createdAt: string };
    host: { packageName: string; versionCode: number; versionName: string; source: 'host-apk' | 'settings' | 'default'; embedded: boolean; sizeBytes: number | null };
    device: { model: string; sdk: number; abis: string[] };
    plugins: BuildPluginReport[];
    settings: { source: string; sizeBytes: number; categories: number; plugins: number; sealed: boolean; passwordSlot: boolean } | null;
    permissions: { entries: string[]; accessibilityService: boolean } | null;
    files: { count: number; bytes: number; policyHint: 'skip' | 'overwrite' } | null;
    notes: string[];
    durationMs: number;
}

/** An input of build is not fit for a pack (exit status 1): a plugin outside the official index, a package or an archive that fails its checks. */
export class BuildRefusedError extends Error {
    constructor(message: string, readonly hint?: string, readonly problems: string[] = []) {
        super(message);
        this.name = 'BuildRefusedError';
    }
}

const SPEC = /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)(?:@(\d{1,10}|latest))?$/;
const ABI = /^[A-Za-z0-9_-]{1,64}$/;

/** A plugin spec of the command line or of a list file: `name`, `name@versionCode` or `name@latest`. */
export function parsePluginSpec(text: string): BuildPluginSpec {
    const m = SPEC.exec(text.trim());
    if (!m) throw new UsageError(`${text.trim() || '(empty)'} is not a plugin: give a package name, optionally with @<versionCode>`);
    const versionCode = m[2] === undefined || m[2] === 'latest' ? undefined : Number(m[2]);
    if (versionCode !== undefined && (versionCode < 1 || !Number.isSafeInteger(versionCode))) throw new UsageError(`${text.trim()}: the versionCode must be 1 or more`);
    return versionCode === undefined ? { name: m[1] } : { name: m[1], versionCode };
}

/**
 * The plugins of a list file (UTF-8): one per line, `name[@versionCode] [manifest-only]`; blank lines and text after
 * `#` are ignored.
 */
export function parsePluginList(text: string): BuildPluginSpec[] {
    const specs: BuildPluginSpec[] = [];
    text.replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .forEach((raw, i) => {
            const line = raw.replace(/#.*$/, '').trim();
            if (line === '') return;
            const [first, second, ...rest] = line.split(/\s+/);
            if (rest.length > 0 || (second !== undefined && second !== 'manifest-only')) {
                throw new UsageError(`line ${i + 1} of the plugin list: expected "<name>[@<versionCode>] [manifest-only]"`);
            }
            let spec: BuildPluginSpec;
            try {
                spec = parsePluginSpec(first);
            } catch (error) {
                throw new UsageError(`line ${i + 1} of the plugin list: ${(error as Error).message}`);
            }
            specs.push(second === 'manifest-only' ? { ...spec, embed: false } : spec);
        });
    return specs;
}

/** The permission profile of [value] (see BuildOptions.permissions): a pack, a JSON file, or ids. */
export async function readPermissions(value: string | readonly string[] | BuildPermissions): Promise<PermissionsInfo> {
    let entries: readonly string[];
    let accessibility = false;
    if (typeof value === 'string') {
        const isFile = await stat(value).then(s => s.isFile(), () => false);
        if (isFile && value.toLowerCase().endsWith(FILE_EXTENSION)) {
            const result = await inspectFile(value);
            if (!result.manifest || result.problems.length > 0) throw new BuildRefusedError(`--permissions ${path.basename(value)} is a pack with problems; run inspect for the details`);
            if (!result.manifest.permissions) throw new BuildRefusedError(`--permissions ${path.basename(value)} is a pack without a permission profile`);
            // A device exported it: its ids are those of that AutoJs6, taken as they are.
            return { entries: [...result.manifest.permissions.entries], accessibilityService: result.manifest.permissions.accessibilityService };
        }
        if (isFile) {
            let doc: unknown;
            try {
                doc = JSON.parse((await readFile(value, 'utf8')).replace(/^\uFEFF/, ''));
            } catch (error) {
                throw new UsageError(`--permissions ${path.basename(value)} is not JSON: ${(error as Error).message}`);
            }
            if (Array.isArray(doc)) {
                entries = doc as string[];
            } else if (doc !== null && typeof doc === 'object' && Array.isArray((doc as { entries?: unknown }).entries)) {
                entries = (doc as { entries: string[] }).entries;
                accessibility = (doc as { accessibilityService?: unknown }).accessibilityService === true;
            } else {
                throw new UsageError(`--permissions ${path.basename(value)}: expected an array of ids or {"entries": [...], "accessibilityService": true|false}`);
            }
        } else {
            entries = value.split(',').map(v => v.trim());
        }
    } else if (Array.isArray(value)) {
        entries = value as readonly string[];
    } else {
        const profile = value as BuildPermissions;
        entries = profile.entries;
        accessibility = profile.accessibilityService === true;
    }
    const ids: string[] = [];
    for (const id of entries) {
        if (typeof id !== 'string') throw new UsageError('--permissions: every id must be a string');
        if (id === ACCESSIBILITY_PERMISSION) {
            accessibility = true;
            continue;
        }
        if (!PERMISSION_IDS.includes(id)) {
            throw new UsageError(`--permissions: ${id || '(empty)'} is not a permission of AutoJs6; known: ${[...PERMISSION_IDS, ACCESSIBILITY_PERMISSION].join(', ')}`);
        }
        if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0 && !accessibility) throw new UsageError('--permissions names no permission');
    return { entries: ids, accessibilityService: accessibility };
}

/** The settings archive of [file]: an archive (`.zip`) or a pack (`.aj6pack`) whose embedded archive to take. */
async function readSettingsInput(file: string): Promise<{ data: Buffer; facts: SettingsArchiveFacts }> {
    let data: Buffer;
    if (file.toLowerCase().endsWith(FILE_EXTENSION)) {
        const result = await inspectFile(file);
        if (!result.manifest || result.problems.length > 0) throw new BuildRefusedError(`--settings ${path.basename(file)} is a pack with problems; run inspect for the details`);
        const entry = result.verified.get(SETTINGS);
        if (!result.manifest.settings || !entry) throw new BuildRefusedError(`--settings ${path.basename(file)} is a pack without settings`);
        data = await readEntryBytesOf(file, entry, result.manifest.settings.sizeBytes);
    } else {
        const size = (await stat(file)).size;
        if (size > MAX_SETTINGS_BYTES) throw new BuildRefusedError(`--settings ${path.basename(file)} has ${size} bytes; a settings archive has at most ${MAX_SETTINGS_BYTES}`);
        data = await readFile(file);
    }
    const facts = await readSettingsArchiveFacts(data);
    if (facts.problems.length > 0) {
        throw new BuildRefusedError(
            `--settings ${path.basename(file)} is not a settings archive AutoJs6 can import (${facts.problems.length} problem(s))`,
            'Export it with "Manage AutoJs6 settings > Export settings" on a device.',
            facts.problems,
        );
    }
    return { data, facts };
}

/** The bytes of a checked entry of the pack [file]. */
async function readEntryBytesOf(file: string, entry: ZipEntry, limit: number): Promise<Buffer> {
    const source = await FileSource.open(file);
    try {
        return await readEntryBytes(source, entry, limit);
    } finally {
        await source.close();
    }
}

async function sha256Of(file: string): Promise<{ sha256: string; size: number }> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
        hash.update(chunk as Buffer);
        size += (chunk as Buffer).length;
    }
    return { sha256: hash.digest('hex'), size };
}

/** The files of [dir], recursively, as entries of files/ (pack-format-v1.md 2.3); symbolic links are not followed. */
async function readFilesDir(dir: string, notes: string[]): Promise<{ entries: FileEntry[]; files: Map<string, string> }> {
    const top = await stat(dir).catch(error => {
        throw error;
    });
    if (!top.isDirectory()) throw Object.assign(new Error(`--files-dir ${dir} is not a directory`), { code: 'ENOTDIR' });
    const found: Array<{ rel: string; file: string }> = [];
    let links = 0;
    const walk = async (current: string, rel: string): Promise<void> => {
        const names = (await readdir(current)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const name of names) {
            const file = path.join(current, name);
            const relative = rel ? `${rel}/${name}` : name;
            const info = await lstat(file);
            if (info.isSymbolicLink()) {
                links++;
            } else if (info.isDirectory()) {
                await walk(file, relative);
            } else if (info.isFile()) {
                found.push({ rel: relative, file });
                if (found.length > MAX_FILES) {
                    throw new UsageError(`--files-dir has more than ${MAX_FILES} files; choose a smaller directory`);
                }
            }
        }
    };
    await walk(dir, '');
    if (links > 0) notes.push(`${links} symbolic link(s) in --files-dir are not followed`);
    if (found.length === 0) throw new UsageError(`--files-dir ${dir} has no file`);
    const entries: FileEntry[] = [];
    const files = new Map<string, string>();
    const keys = new Map<string, string>();
    for (const { rel, file } of found) {
        if (!isFilePath(rel)) {
            throw new BuildRefusedError(`--files-dir: ${rel} cannot be written on Android (a character such as : * ? " < > | or a name too long)`, 'Rename it or leave it out.');
        }
        const key = rel.toLowerCase();
        if (keys.has(key)) throw new BuildRefusedError(`--files-dir: ${rel} and ${keys.get(key)} differ only in case; Android storage does not tell them apart`);
        keys.set(key, rel);
        const { sha256, size } = await sha256Of(file);
        entries.push({ path: rel, sizeBytes: size, sha256 });
        files.set(`files/${rel}`, file);
    }
    return { entries, files };
}

/** `yyyy-MM-ddTHH:mm:ss+hh:mm` in the zone of this computer, as the export wizard writes createdAt. */
export function localTime(date: Date): string {
    const pad = (n: number): string => String(n).padStart(2, '0');
    const offset = -date.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const abs = Math.abs(offset);
    return (
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
        `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    );
}

const CANCELLED_MESSAGE = 'cancelled; the pack was not written';

/** The name of a plugin in the index: as given, or with the prefix of official plugins (`mcp.server`). */
function resolveName(name: string, latest: ReadonlyMap<string, LatestRelease>, retired: ReadonlyMap<string, string>): string | null {
    for (const candidate of [name, PLUGIN_PREFIX + name]) {
        if (isPackageName(candidate) && (latest.has(candidate) || retired.has(candidate))) return candidate;
    }
    return null;
}

/**
 * Builds the pack of [options] and returns what went in; throws (and writes nothing) when an input is refused, or
 * CancelledError when [options.signal] cancelled it.
 */
export async function build(options: BuildOptions, env: BuildEnvironment): Promise<BuildReport> {
    const unwatch = watchCancel(options.signal, env.onEvent, CANCEL_MESSAGES.build);
    try {
        return await buildPack(options, env);
    } finally {
        unwatch();
    }
}

async function buildPack(options: BuildOptions, env: BuildEnvironment): Promise<BuildReport> {
    const now = env.now ?? Date.now;
    const started = now();
    const output = path.resolve(options.output);
    const notes: string[] = [];
    if (!output.toLowerCase().endsWith(FILE_EXTENSION)) throw new UsageError(`the pack must be a ${FILE_EXTENSION} file`);
    if (!options.overwrite && (await stat(output).then(() => true, () => false))) {
        throw Object.assign(new Error(`${output} exists; pass --force to replace it`), { code: 'EEXIST' });
    }
    const abis = [...(options.abis && options.abis.length > 0 ? options.abis : DEFAULT_ABIS)];
    for (const abi of abis) if (!ABI.test(abi)) throw new UsageError(`--abi: ${abi} is not an ABI (e.g. arm64-v8a, armeabi-v7a, x86_64, x86)`);
    const specs = (options.plugins ?? []).map(p => (typeof p === 'string' ? parsePluginSpec(p) : p));
    if (specs.length === 0 && !options.settings && options.permissions === undefined && !options.filesDir && !options.hostApk) {
        throw new UsageError('build needs something to put in the pack: plugins, --settings, --permissions, --files-dir or --host-apk');
    }
    const name = options.name ?? '';
    if (/[\u0000-\u001f\u007f]/.test(name) || utf8Length(name) > 256) throw new UsageError('--name must be one line of at most 256 bytes');

    // Local inputs first: a refused input stops the build before anything is downloaded.
    const contents = new Map<string, EntryContent>();
    let settingsInput: { data: Buffer; facts: SettingsArchiveFacts } | null = null;
    if (options.settings) settingsInput = await readSettingsInput(options.settings);
    const permissions = options.permissions === undefined ? null : await readPermissions(options.permissions);
    const files = options.filesDir ? await readFilesDir(options.filesDir, notes) : null;

    let host: HostInfo;
    let hostSource: BuildReport['host']['source'];
    if (options.hostApk) {
        const source = await FileSource.open(options.hostApk);
        try {
            const info = await readApkInfo(source).catch(error => {
                throw new BuildRefusedError(`--host-apk ${path.basename(options.hostApk!)} cannot be read as an APK: ${(error as Error).message}`);
            });
            const verdict = await checkApkSignature(source);
            if (info.packageName !== HOST_PACKAGE) throw new BuildRefusedError(`--host-apk is ${info.packageName}, not AutoJs6 (${HOST_PACKAGE})`);
            if (verdict.status !== 'official') throw new BuildRefusedError('--host-apk is not signed with the official certificate of AutoJs6 (R3)');
            host = {
                packageName: info.packageName,
                versionCode: info.versionCode,
                versionName: info.versionName ?? String(info.versionCode),
                abis: info.nativeAbis,
                signerSha256: verdict.signerSha256,
                apk: { file: 'host/base.apk', sha256: (await sha256Of(options.hostApk)).sha256, sizeBytes: source.size },
            };
        } finally {
            await source.close();
        }
        contents.set('host/base.apk', { file: options.hostApk });
        hostSource = 'host-apk';
    } else if (settingsInput?.facts.host && settingsInput.facts.host.packageName === HOST_PACKAGE) {
        host = { ...settingsInput.facts.host, abis: [], signerSha256: [], apk: null };
        hostSource = 'settings';
    } else {
        host = { ...DEFAULT_HOST, abis: [], signerSha256: [], apk: null };
        hostSource = 'default';
    }

    // Plugins from the official index (T39): resolved, then downloaded and checked one by one.
    const plugins: PluginInfo[] = [];
    const pluginReports: BuildPluginReport[] = [];
    if (specs.length > 0) {
        const index = env.index();
        const latest = await index.latestReleases();
        // The snapshot of the app, completed (and overridden) by the list of the index (Q18 A).
        const retired = new Map([...RETIRED_PACKAGES, ...(await index.retiredPackages().catch(() => new Map<string, string>()))]);
        const seen = new Set<string>();
        for (const spec of specs) {
            const packageName = resolveName(spec.name, latest, retired);
            const replacement = packageName ? (retired.get(packageName) ?? null) : null;
            if (!packageName || !latest.has(packageName)) {
                throw new BuildRefusedError(
                    `${spec.name} is not in the official index of AutoJs6 plugins`,
                    replacement ? `It was retired; its replacement is ${replacement}.` : 'Only official plugins go into a pack (D4); check the name with inspect --index or the plugin center.',
                );
            }
            if (seen.has(packageName)) throw new UsageError(`${packageName} is listed twice`);
            seen.add(packageName);
            const newest = latest.get(packageName)!;
            const versionCode = spec.versionCode ?? newest.versionCode;
            const resolved = await index.resolve(packageName, versionCode, abis);
            if (!resolved) throw new BuildRefusedError(`version ${versionCode} of ${packageName} is not in the official index`, `The latest is ${newest.versionName} (${newest.versionCode}).`);
            const embed = spec.embed !== false && options.manifestOnly !== true;
            const isLatest = versionCode === newest.versionCode;
            const signers = resolved.manifest.signerSha256 ?? [];
            if (signers.length > 0 && !signers.some(s => OFFICIAL_SIGNERS.has(s))) {
                throw new BuildRefusedError(`${packageName} ${versionCode} is not signed with the official certificate in the index (D4)`);
            }
            const versionName = resolved.target.versionName || resolved.manifest.versionName;
            emitEvent(env.onEvent, {
                type: 'resolve',
                serial: null,
                packageName,
                versionCode,
                versionName,
                embedded: embed,
                message: `${embed ? 'embedding' : 'listing'} ${packageName} ${versionName} (${versionCode})${embed ? ` for ${resolved.target.name}` : ' (manifest-only)'}`,
            });
            if (replacement) notes.push(`${packageName} is retired; its replacement is ${replacement} (Q18 A: planned as usual, a hint on the device)`);
            const base: PluginInfo = {
                packageName,
                title: newest.title || packageName,
                versionCode,
                versionName,
                abis: [],
                minSdk: null,
                requiresHostVersion: isLatest ? newest.requiresHostVersion : null,
                signerSha256: signers,
                apk: null,
            };
            const report: BuildPluginReport = { packageName, title: base.title, versionCode, versionName, embedded: embed, abis: [], sizeBytes: null, latest: isLatest, replacement, reused: false };
            if (embed) {
                const target = resolved.target;
                let sent = -1;
                let printed = -1;
                if (cancelRequested(options.signal)) throw new CancelledError(CANCELLED_MESSAGE);
                const result = await downloadPackage(env.cacheDir, target, {
                    fetch: index.fetch,
                    userAgent: index.userAgent,
                    signal: options.signal,
                    onProgress: (done, total) => {
                        const percent = total > 0 ? Math.min(100, Math.floor((done * 100) / total)) : 0;
                        if (percent === sent) return;
                        sent = percent;
                        const quarter = Math.floor(percent / 25) * 25;
                        const message = quarter !== printed ? `downloading ${packageName} ${versionName} (${versionCode}): ${quarter}%` : null;
                        if (message) printed = quarter;
                        emitEvent(env.onEvent, { type: 'download', serial: null, message, packageName, versionCode, versionName, doneBytes: done, totalBytes: total, percent });
                    },
                }).catch(async error => {
                    if (!cancelRequested(options.signal)) throw error;
                    // Cancelled: the download stops and leaves no part behind.
                    await removePartial(env.cacheDir, target.sha256);
                    throw new CancelledError(CANCELLED_MESSAGE);
                });
                const source = await FileSource.open(result.path);
                try {
                    const verdict = await checkApkSignature(source);
                    if (verdict.status !== 'official') throw new BuildRefusedError(`the downloaded package of ${packageName} is not signed with the official certificate (R3)`);
                    const info = await readApkInfo(source);
                    if (info.packageName !== packageName || info.versionCode !== versionCode) {
                        throw new BuildRefusedError(`the downloaded package is ${info.packageName} ${info.versionCode}, not ${packageName} ${versionCode} (R3)`);
                    }
                    base.abis = info.nativeAbis;
                    base.minSdk = info.minSdk;
                    base.signerSha256 = verdict.signerSha256;
                    base.apk = { file: `plugins/${packageName}/base.apk`, sha256: target.sha256, sizeBytes: source.size };
                } finally {
                    await source.close();
                }
                if (base.abis.length > 0 && !base.abis.some(a => abis.includes(a))) {
                    notes.push(`${packageName} has no package for ${abis.join(', ')}; the ${base.abis.join(', ')} package is embedded (a device of another ABI downloads its own)`);
                }
                contents.set(base.apk.file, { file: result.path });
                Object.assign(report, { abis: base.abis, sizeBytes: source.size, reused: result.reused });
            }
            plugins.push(base);
            pluginReports.push(report);
        }
    }

    // pack.json (pack-format-v1.md section 3; T45 for host and device).
    const settingsFacts = settingsInput?.facts ?? null;
    if (settingsInput) contents.set(SETTINGS, settingsInput.data);
    if (files) for (const [entry, file] of files.files) contents.set(entry, { file });
    const createdAt = localTime(options.createdAt ?? new Date(now()));
    const device = {
        model: `autojs6-companion${env.version ? ` ${env.version}` : ''}`,
        sdk: settingsFacts?.device?.sdk ?? DEFAULT_SDK,
        abis,
    };
    const manifest: PackManifest = {
        formatVersion: FORMAT_VERSION,
        createdAt,
        name,
        host,
        device,
        plugins,
        settings:
            settingsInput && settingsFacts
                ? {
                      file: SETTINGS,
                      sha256: createHash('sha256').update(settingsInput.data).digest('hex'),
                      sizeBytes: settingsInput.data.length,
                      categories: settingsFacts.categories,
                      plugins: settingsFacts.pluginIds.length,
                      sealed: settingsFacts.sealed,
                      passwordSlot: settingsFacts.passwordSlot,
                  }
                : null,
        permissions,
        files: files ? { policyHint: options.filePolicy ?? 'skip', entries: files.entries } : null,
    };
    // The checks of readers (pack-format-v1.md 3.3) before a byte is written: sizes, names, unique paths.
    decodeManifest(encodeManifest(manifest));
    if (Buffer.byteLength(encodeManifest(manifest), 'utf8') > 1024 * 1024) {
        throw new BuildRefusedError('pack.json would have more than 1 MiB; put fewer files in the pack');
    }

    // The last check: once the pack is being written, it is finished.
    if (cancelRequested(options.signal)) throw new CancelledError(CANCELLED_MESSAGE);
    // Written under a temporary name next to the output, checked, then renamed (R5).
    const temp = path.join(path.dirname(output), `.${path.basename(output)}.${randomBytes(4).toString('hex')}.part`);
    const message = `writing ${path.basename(output)} (${contents.size + 1} entries)`;
    emitEvent(env.onEvent, { type: 'write', serial: null, file: output, entries: contents.size + 1, message });
    try {
        await writePack(temp, manifest, contents);
        emitEvent(env.onEvent, { type: 'check', serial: null, file: output, entries: contents.size + 1, message: `checking ${path.basename(output)}` });
        const checked = await inspectFile(temp);
        if (checked.problems.length > 0) {
            throw new Error(`the written pack fails its own checks: ${checked.problems.map(p => p.code).join(', ')}`);
        }
        if (options.overwrite) await rm(output, { force: true });
        await rename(temp, output);
    } catch (error) {
        await rm(temp, { force: true });
        throw error;
    }
    const written = await sha256Of(output);
    return {
        pack: { file: path.basename(output), path: output, bytes: written.size, sha256: written.sha256, name, createdAt },
        host: {
            packageName: host.packageName,
            versionCode: host.versionCode,
            versionName: host.versionName,
            source: hostSource,
            embedded: host.apk !== null,
            sizeBytes: host.apk?.sizeBytes ?? null,
        },
        device,
        plugins: pluginReports,
        settings:
            manifest.settings && options.settings
                ? {
                      source: path.basename(options.settings),
                      sizeBytes: manifest.settings.sizeBytes,
                      categories: manifest.settings.categories,
                      plugins: manifest.settings.plugins,
                      sealed: manifest.settings.sealed,
                      passwordSlot: manifest.settings.passwordSlot,
                  }
                : null,
        permissions: permissions ? { entries: permissions.entries, accessibilityService: permissions.accessibilityService } : null,
        files: manifest.files ? { count: manifest.files.entries.length, bytes: manifest.files.entries.reduce((n, e) => n + e.sizeBytes, 0), policyHint: manifest.files.policyHint } : null,
        notes,
        durationMs: now() - started,
    };
}
