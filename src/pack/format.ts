/**
 * The companion pack format v1 of AutoJs6 (docs/companion/pack-format-v1.md in the AutoJs6 repository): names,
 * limits, entry shapes and error codes, the same as CompanionPack.kt of the app and tools/companion/pack_inspect.py.
 *
 * Everything about the format is in src/pack/ (ROADMAP Q17 A: when the format changes during the first phase, this
 * directory follows it).
 */

export const FORMAT = 'autojs6-companion-pack';
export const FORMAT_VERSION = 1;
export const FILE_EXTENSION = '.aj6pack';
export const MANIFEST = 'pack.json';
export const SETTINGS = 'settings/archive.zip';
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
/** Each entry, the listed sizes together and the pack: less than 4 GiB (2^32 - 2), no zip64. */
export const MAX_PACK_BYTES = 0xfffffffe;
export const MAX_PATH_BYTES = 1024;
export const MAX_SEGMENT_BYTES = 255;

/** The package name of 3-Setup Installer, installed first (T7). */
export const INSTALLER_PACKAGE = 'io.github.supermonster003.autojs6.plugin.three.setup.installer';

/** Official signer certificates (SHA-256 of the DER certificate), PluginTrustManager.OFFICIAL_SHA_256 of the app. */
export const OFFICIAL_SIGNERS: ReadonlySet<string> = new Set(['31a681fcfffb3e428420cae280ded89292b12a3b0f59e19b7a73e32a8ae4c213']);

/** The error codes of section 6 (CompanionPackException.Reason), shared with pack_inspect.py. */
export const PROBLEM_CODES = [
    'NOT_A_ZIP',
    'MANIFEST_NOT_FIRST',
    'TOO_LARGE',
    'INVALID_MANIFEST',
    'BAD_ENTRY_NAME',
    'DUPLICATE_ENTRY',
    'ENTRY_ORDER',
    'BAD_COMPRESSION',
    'UNLISTED_ENTRY',
    'MISSING_ENTRY',
    'SIZE_MISMATCH',
    'HASH_MISMATCH',
    'INVALID_SETTINGS',
    'TRUNCATED',
    'CORRUPT',
    'SOURCE_CHANGED',
    'CANCELLED',
    'IO_ERROR',
] as const;

export type ProblemCode = (typeof PROBLEM_CODES)[number];

export type WarningCode = 'NEWER_FORMAT' | 'OTHER_HOST_PACKAGE';

export class PackProblem extends Error {
    constructor(readonly code: ProblemCode, message: string) {
        super(message);
        this.name = 'PackProblem';
    }
}

/** The kinds of entries in the order of T1. */
export const KINDS = ['MANIFEST', 'SETTINGS', 'HOST_APK', 'PLUGIN_APK', 'FILE'] as const;
export type EntryKind = (typeof KINDS)[number];

/** Whether an entry of the kind may be DEFLATED (packages and the settings archive are STORED). */
export const MAY_COMPRESS: Readonly<Record<EntryKind, boolean>> = {
    MANIFEST: true,
    SETTINGS: false,
    HOST_APK: false,
    PLUGIN_APK: false,
    FILE: true,
};

const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const APK_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.apk$/;
const FAT_FORBIDDEN = new Set(['"', '*', ':', '<', '>', '?', '|', '\\']);

export function utf8Length(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

export function isPackageName(name: string): boolean {
    return name.length <= 255 && PACKAGE_NAME.test(name);
}

export function isApkFileName(name: string): boolean {
    return name.length <= MAX_SEGMENT_BYTES && APK_FILE_NAME.test(name);
}

/** A relative path of section 2.3 (CompanionPack.isFilePath). */
export function isFilePath(path: string): boolean {
    if (!path || utf8Length(path) > MAX_PATH_BYTES) {
        return false;
    }
    for (const segment of path.split('/')) {
        if (!segment || segment === '.' || segment === '..' || utf8Length(segment) > MAX_SEGMENT_BYTES) {
            return false;
        }
        for (const ch of segment) {
            const c = ch.codePointAt(0)!;
            if (c < 0x20 || c === 0x7f || FAT_FORBIDDEN.has(ch)) {
                return false;
            }
        }
    }
    return true;
}

/** The kind of an entry name (CompanionPack.kindOf), or undefined outside the five shapes of T1. */
export function kindOf(name: string): EntryKind | undefined {
    if (name === MANIFEST) {
        return 'MANIFEST';
    }
    if (name === SETTINGS) {
        return 'SETTINGS';
    }
    if (name.startsWith('host/')) {
        return isApkFileName(name.slice('host/'.length)) ? 'HOST_APK' : undefined;
    }
    if (name.startsWith('plugins/')) {
        const rest = name.slice('plugins/'.length);
        const slash = rest.indexOf('/');
        const ok = slash > 0 && isPackageName(rest.slice(0, slash)) && isApkFileName(rest.slice(slash + 1));
        return ok ? 'PLUGIN_APK' : undefined;
    }
    if (name.startsWith('files/')) {
        return isFilePath(name.slice('files/'.length)) ? 'FILE' : undefined;
    }
    return undefined;
}

/** The package name of a plugin package entry, else undefined. */
export function pluginOf(name: string): string | undefined {
    return kindOf(name) === 'PLUGIN_APK' ? name.slice('plugins/'.length).split('/')[0] : undefined;
}
