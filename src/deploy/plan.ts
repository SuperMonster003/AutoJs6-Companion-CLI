import { INSTALLER_PACKAGE, OFFICIAL_SIGNERS } from '../pack/format.js';
import type { PackManifest, PluginInfo } from '../pack/manifest.js';

/**
 * The plan of deploy for one device (P7.5): what happens to AutoJs6 and to each plugin. The plugin rules are those of
 * the app's CompanionPackPlanner (pack-format-v1.md section 7), so that the command line and the wizard on the device
 * decide alike (Q18 A, D11, R7); the command line adds the checks of the packages it holds (T6, R3) and installs with
 * adb what the unattended entry does not install (T33). Pure functions: tested without devices.
 */

export type PluginAction = 'INSTALL' | 'DOWNLOAD' | 'SKIP' | 'NOT_APPLICABLE' | 'UNAVAILABLE' | 'REJECTED' | 'EXCLUDED';

export type PluginReason =
    | 'DESELECTED'
    | 'INSTALLED_UNOFFICIAL'
    | 'UNOFFICIAL_SIGNER'
    | 'UNOFFICIAL_PACKAGE'
    | 'PACKAGE_MISMATCH'
    | 'INSTALLED_SAME'
    | 'INSTALLED_NEWER'
    | 'LATEST'
    | 'PACK_VERSION'
    | 'ABI_MISMATCH'
    | 'ABI'
    | 'MIN_SDK'
    | 'HOST_VERSION'
    | 'OFFLINE'
    | 'NOT_IN_INDEX'
    | 'MANIFEST_ONLY';

const ACTION: Readonly<Record<PluginReason, PluginAction>> = {
    DESELECTED: 'EXCLUDED',
    INSTALLED_UNOFFICIAL: 'REJECTED',
    UNOFFICIAL_SIGNER: 'REJECTED',
    UNOFFICIAL_PACKAGE: 'REJECTED',
    PACKAGE_MISMATCH: 'REJECTED',
    INSTALLED_SAME: 'SKIP',
    INSTALLED_NEWER: 'SKIP',
    LATEST: 'DOWNLOAD',
    PACK_VERSION: 'INSTALL',
    ABI_MISMATCH: 'DOWNLOAD',
    ABI: 'NOT_APPLICABLE',
    MIN_SDK: 'NOT_APPLICABLE',
    HOST_VERSION: 'NOT_APPLICABLE',
    OFFLINE: 'UNAVAILABLE',
    NOT_IN_INDEX: 'UNAVAILABLE',
    MANIFEST_ONLY: 'DOWNLOAD',
};

export interface PlanDevice {
    sdk: number;
    /** In order of preference. */
    abis: string[];
    /** The versionCode of AutoJs6 on the device after its own step (null when it is missing). */
    hostVersionCode: number | null;
}

export interface PlanInstalled {
    versionCode: number;
    /** null when the signature of the installed package could not be read (adb then refuses a different signer). */
    official: boolean | null;
}

/** A release of the official index: ABIs with a package of their own (empty: one package for all). */
export interface IndexRelease {
    versionCode: number;
    versionName: string;
    abis: string[];
    minSdk: number | null;
    requiresHostVersion: number | null;
}

/** What deploy knows of the official index: releases by package name; null when it is not used (offline). */
export interface PlanIndex {
    releases: ReadonlyMap<string, readonly IndexRelease[]>;
}

/** The check of an embedded package before deploy (T6, R3): its signer and what its AndroidManifest.xml says. */
export interface EmbeddedCheck {
    official: boolean;
    packageName: string | null;
    versionCode: number | null;
}

export interface PluginTarget {
    versionCode: number;
    versionName: string;
    source: 'pack' | 'index';
    /** The pack entry of an embedded package. */
    entry: string | null;
    /** The ABI of the package to download; null for one package for all ABIs. */
    abi: string | null;
    sizeBytes: number | null;
}

export interface PluginPlan {
    packageName: string;
    title: string;
    action: PluginAction;
    reason: PluginReason;
    packVersionCode: number;
    packVersionName: string;
    installedVersionCode: number | null;
    target: PluginTarget | null;
    /** A newer release of the index than the device has after this step (D11 hint), when the index was read. */
    latest: { versionCode: number; versionName: string } | null;
    /** The replacement of a retired package name (Q18 A: planned like any other, only named). */
    replacement: string | null;
}

export interface PlanChoices {
    /** --latest (D11). */
    latest: boolean;
    /** false with --no-plugins: every plugin is EXCLUDED. */
    plugins: boolean;
}

function fits(abis: readonly string[], minSdk: number | null, requiresHostVersion: number | null, device: PlanDevice): PluginReason | null {
    if (abis.length > 0 && !abis.some(a => device.abis.includes(a))) return 'ABI';
    if (minSdk !== null && minSdk > device.sdk) return 'MIN_SDK';
    if (requiresHostVersion !== null && (device.hostVersionCode === null || requiresHostVersion > device.hostVersionCode)) return 'HOST_VERSION';
    return null;
}

function chooseAbi(releaseAbis: readonly string[], deviceAbis: readonly string[]): string | null {
    return releaseAbis.length === 0 ? null : (deviceAbis.find(a => releaseAbis.includes(a)) ?? null);
}

/** Whether planning [manifest] for [device] needs the official index (manifest-only plugins, ABI mismatch, --latest). */
export function needsIndex(manifest: PackManifest, device: Pick<PlanDevice, 'abis'>, choices: PlanChoices): boolean {
    if (!choices.plugins || manifest.plugins.length === 0) return false;
    if (choices.latest) return true;
    return manifest.plugins.some(p => p.apk === null || (p.abis.length > 0 && !p.abis.some(a => device.abis.includes(a))));
}

/** The plan of one plugin (the order of checks of CompanionPackPlanner.plugin, pack-format-v1.md section 7). */
export function planPlugin(
    plugin: PluginInfo,
    device: PlanDevice,
    installed: PlanInstalled | undefined,
    index: PlanIndex | null,
    choices: PlanChoices,
    embedded: EmbeddedCheck | undefined,
    replacement: string | null,
): PluginPlan {
    const step = (reason: PluginReason, target: PluginTarget | null = null, latest: IndexRelease | null = null): PluginPlan => ({
        packageName: plugin.packageName,
        title: plugin.title,
        action: ACTION[reason],
        reason,
        packVersionCode: plugin.versionCode,
        packVersionName: plugin.versionName,
        installedVersionCode: installed && installed.official !== false ? installed.versionCode : null,
        target,
        latest: latest ? { versionCode: latest.versionCode, versionName: latest.versionName } : null,
        replacement,
    });

    if (!choices.plugins) return step('DESELECTED');
    if (installed && installed.official === false) return step('INSTALLED_UNOFFICIAL');
    if (plugin.signerSha256.length > 0 && !plugin.signerSha256.some(s => OFFICIAL_SIGNERS.has(s))) return step('UNOFFICIAL_SIGNER');

    const releases = index?.releases.get(plugin.packageName);
    const applicable = (r: IndexRelease): boolean => fits(r.abis, r.minSdk, r.requiresHostVersion, device) === null;
    const newest = releases?.filter(applicable).reduce<IndexRelease | null>((best, r) => (best === null || r.versionCode > best.versionCode ? r : best), null) ?? null;
    const useLatest = choices.latest && newest !== null && newest.versionCode > plugin.versionCode;
    const latestAfter = (versionCode: number): IndexRelease | null => (newest && newest.versionCode > versionCode ? newest : null);

    const wanted = useLatest ? newest.versionCode : plugin.versionCode;
    if (installed && installed.versionCode >= wanted) {
        return step(installed.versionCode === wanted ? 'INSTALLED_SAME' : 'INSTALLED_NEWER', null, latestAfter(installed.versionCode));
    }

    const download = (release: IndexRelease, reason: PluginReason): PluginPlan => {
        // A fallback release may be older than the pack's version (a stale index); never below what is installed (R7).
        if (installed && installed.versionCode >= release.versionCode) {
            return step(installed.versionCode === release.versionCode ? 'INSTALLED_SAME' : 'INSTALLED_NEWER', null, latestAfter(installed.versionCode));
        }
        const target: PluginTarget = {
            versionCode: release.versionCode,
            versionName: release.versionName,
            source: 'index',
            entry: null,
            abi: chooseAbi(release.abis, device.abis),
            sizeBytes: null,
        };
        return step(reason, target, latestAfter(release.versionCode));
    };

    if (useLatest) return download(newest, 'LATEST');
    const apk = plugin.apk;
    if (apk !== null) {
        if (embedded && !embedded.official) return step('UNOFFICIAL_PACKAGE');
        if (embedded && (embedded.packageName !== plugin.packageName || embedded.versionCode !== plugin.versionCode)) return step('PACKAGE_MISMATCH');
        const unmet = fits(plugin.abis, plugin.minSdk, plugin.requiresHostVersion, device);
        if (unmet === null) {
            const target: PluginTarget = {
                versionCode: plugin.versionCode,
                versionName: plugin.versionName,
                source: 'pack',
                entry: apk.file,
                abi: null,
                sizeBytes: apk.sizeBytes,
            };
            return step('PACK_VERSION', target, latestAfter(plugin.versionCode));
        }
        if (unmet !== 'ABI') return step(unmet);
        const alternative = releases?.find(r => r.versionCode === plugin.versionCode && applicable(r)) ?? newest;
        return alternative ? download(alternative, 'ABI_MISMATCH') : step('ABI');
    }
    if (index === null) return step('OFFLINE');
    if (!releases || releases.length === 0) return step('NOT_IN_INDEX');
    const pinned = releases.find(r => r.versionCode === plugin.versionCode && applicable(r)) ?? newest;
    if (pinned) return download(pinned, 'MANIFEST_ONLY');
    const best = releases.find(r => r.versionCode === plugin.versionCode) ?? releases.reduce((a, b) => (b.versionCode > a.versionCode ? b : a));
    return step(fits(best.abis, best.minSdk, best.requiresHostVersion, device) ?? 'ABI');
}

/** The plans of all plugins: 3-Setup Installer first (T7), the others in the order of pack.json. */
export function planPlugins(
    manifest: PackManifest,
    device: PlanDevice,
    installed: ReadonlyMap<string, PlanInstalled>,
    index: PlanIndex | null,
    choices: PlanChoices,
    embedded: ReadonlyMap<string, EmbeddedCheck>,
    retired: ReadonlyMap<string, string>,
): PluginPlan[] {
    const ordered = [...manifest.plugins.filter(p => p.packageName === INSTALLER_PACKAGE), ...manifest.plugins.filter(p => p.packageName !== INSTALLER_PACKAGE)];
    return ordered.map(p =>
        planPlugin(p, device, installed.get(p.packageName), index, choices, p.apk ? embedded.get(p.apk.file) : undefined, retired.get(p.packageName) ?? null),
    );
}

export type HostAction = 'INSTALL' | 'SKIP' | 'KEEP' | 'MISSING';

export interface HostPlan {
    action: HostAction;
    /** NOT_INSTALLED / OLDER (INSTALL), INSTALLED_SAME / INSTALLED_NEWER (SKIP), NO_PACKAGE / UNOFFICIAL_PACKAGE (KEEP, MISSING). */
    reason: 'NOT_INSTALLED' | 'OLDER' | 'INSTALLED_SAME' | 'INSTALLED_NEWER' | 'NO_PACKAGE' | 'UNOFFICIAL_PACKAGE' | 'OTHER_PACKAGE';
    source: 'option' | 'pack' | null;
    versionCode: number | null;
    versionName: string | null;
    installedVersionCode: number | null;
}

export interface HostCandidate {
    source: 'option' | 'pack';
    packageName: string | null;
    versionCode: number | null;
    versionName: string | null;
    official: boolean;
}

/**
 * AutoJs6 itself (T18): the package of --host-apk, else the one embedded in the pack; skipped when the device has the
 * same or a newer version (never a downgrade, R7). Without a package, an installed AutoJs6 is kept as it is.
 */
export function planHost(hostPackage: string, candidate: HostCandidate | null, installedVersionCode: number | null): HostPlan {
    const plan = (action: HostAction, reason: HostPlan['reason'], c: HostCandidate | null): HostPlan => ({
        action,
        reason,
        source: c?.source ?? null,
        versionCode: c?.versionCode ?? null,
        versionName: c?.versionName ?? null,
        installedVersionCode,
    });
    const usable = candidate && candidate.official && candidate.packageName === hostPackage && candidate.versionCode !== null ? candidate : null;
    if (!usable) {
        const reason = !candidate ? 'NO_PACKAGE' : !candidate.official ? 'UNOFFICIAL_PACKAGE' : candidate.packageName !== hostPackage ? 'OTHER_PACKAGE' : 'NO_PACKAGE';
        return plan(installedVersionCode === null ? 'MISSING' : 'KEEP', reason, candidate);
    }
    if (installedVersionCode !== null && installedVersionCode >= usable.versionCode!) {
        return plan('SKIP', installedVersionCode === usable.versionCode ? 'INSTALLED_SAME' : 'INSTALLED_NEWER', usable);
    }
    return plan('INSTALL', installedVersionCode === null ? 'NOT_INSTALLED' : 'OLDER', usable);
}
