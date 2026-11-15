import { isJsonObject, JsonDuplicateKeyError, JsonSyntaxError, parseJson, quoteJson, type JsonObject, type JsonValue } from '../util/json.js';
import {
    FORMAT,
    kindOf,
    MAX_PACK_BYTES,
    MAX_SETTINGS_BYTES,
    PackProblem,
    pluginOf,
    SETTINGS,
    isFilePath,
    isPackageName,
} from './format.js';

/** pack.json (section 3 of the format document; CompanionPackManifest of the app). */
export interface PackManifest {
    formatVersion: number;
    createdAt: string;
    name: string;
    host: HostInfo;
    device: DeviceInfo;
    plugins: PluginInfo[];
    settings: SettingsInfo | null;
    permissions: PermissionsInfo | null;
    files: FilesInfo | null;
}

export interface HostInfo {
    packageName: string;
    versionCode: number;
    versionName: string;
    abis: string[];
    signerSha256: string[];
    apk: Blob | null;
}

export interface DeviceInfo {
    model: string;
    sdk: number;
    abis: string[];
}

export interface PluginInfo {
    packageName: string;
    title: string;
    versionCode: number;
    versionName: string;
    abis: string[];
    minSdk: number | null;
    requiresHostVersion: number | null;
    signerSha256: string[];
    /** The embedded package, or null for a manifest-only plugin (D3). */
    apk: Blob | null;
}

/** An entry of a package (host.apk, plugins[].apk). */
export interface Blob {
    file: string;
    sha256: string;
    sizeBytes: number;
}

export interface SettingsInfo {
    file: string;
    sha256: string;
    sizeBytes: number;
    categories: number;
    plugins: number;
    sealed: boolean;
    passwordSlot: boolean;
}

export interface PermissionsInfo {
    entries: string[];
    accessibilityService: boolean;
}

export interface FilesInfo {
    policyHint: 'skip' | 'overwrite';
    entries: FileEntry[];
}

export interface FileEntry {
    path: string;
    sizeBytes: number;
    sha256: string;
}

export interface ListedEntry {
    kind: 'SETTINGS' | 'HOST_APK' | 'PLUGIN_APK' | 'FILE';
    sizeBytes: number;
    sha256: string;
}

const SHA_256 = /^[0-9a-f]{64}$/;
const ABI = /^[A-Za-z0-9_-]+$/;
const PERMISSION_ID = /^[a-z][a-z0-9_]*$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const INT_MIN = -(2n ** 31n);
const INT_MAX = 2n ** 31n - 1n;
const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;

function invalid(path: string, message: string): never {
    throw new PackProblem('INVALID_MANIFEST', path ? `pack.json: ${path} ${message}` : `pack.json ${message}`);
}

/** A JSON value and its path in pack.json, checked like CompanionPackManifest.Node (and pack_inspect.Node). */
class Node {
    constructor(readonly value: JsonValue | undefined, readonly path: string) {}

    get(name: string): Node {
        const v = isJsonObject(this.value) && Object.prototype.hasOwnProperty.call(this.value, name) ? this.value[name] : undefined;
        return new Node(v, this.path ? `${this.path}.${name}` : name);
    }

    /** Missing and null are the same, as for pack_inspect (dict.get). */
    get absent(): boolean {
        return this.value === undefined || this.value === null;
    }

    describe(): string {
        const v = this.value;
        if (typeof v === 'string') return 'a string';
        if (typeof v === 'boolean') return 'a boolean';
        if (typeof v === 'number') return 'a number with a fraction';
        if (typeof v === 'bigint') return 'a number';
        if (Array.isArray(v)) return 'an array';
        if (isJsonObject(v)) return 'an object';
        return 'a value';
    }

    missingOr(expected: string): never {
        if (this.absent) {
            invalid(this.path, 'is missing');
        }
        return invalid(this.path, `is ${this.describe()}, expected ${expected}`);
    }

    obj(): Node {
        if (!isJsonObject(this.value)) {
            this.missingOr('an object');
        }
        return this;
    }

    optObj(): Node | null {
        return this.absent ? null : this.obj();
    }

    array(): Node[] {
        if (!Array.isArray(this.value)) {
            this.missingOr('an array');
        }
        return (this.value as JsonValue[]).map((v, i) => new Node(v, `${this.path}[${i}]`));
    }

    str(): string {
        if (typeof this.value !== 'string') {
            this.missingOr('a string');
        }
        return this.value as string;
    }

    optStr(): string | null {
        return this.absent ? null : this.str();
    }

    bool(): boolean {
        if (typeof this.value !== 'boolean') {
            this.missingOr('a boolean');
        }
        return this.value as boolean;
    }

    optBool(): boolean | null {
        return this.absent ? null : this.bool();
    }

    long(minimum: number): number {
        const v = this.value;
        if (typeof v !== 'bigint' || v < LONG_MIN || v > LONG_MAX) {
            this.missingOr('an integer');
        }
        const n = v as bigint;
        if (n < BigInt(minimum)) {
            invalid(this.path, `is ${n}, less than ${minimum}`);
        }
        return Number(n);
    }

    optLong(minimum: number): number | null {
        return this.absent ? null : this.long(minimum);
    }

    int(minimum: number): number {
        const v = this.value;
        if (typeof v === 'bigint' && (v < INT_MIN || v > INT_MAX)) {
            invalid(this.path, `is ${v}, out of range`);
        }
        return this.long(minimum);
    }

    optInt(minimum: number): number | null {
        return this.absent ? null : this.int(minimum);
    }

    size(limit: number): number {
        const v = this.long(0);
        if (v > limit) {
            throw new PackProblem('TOO_LARGE', `pack.json: ${this.path} is ${v}, more than ${limit}`);
        }
        return v;
    }

    packageName(): string {
        const v = this.str();
        if (!isPackageName(v)) {
            invalid(this.path, 'is not a package name');
        }
        return v;
    }

    digest(): string {
        const v = this.str();
        if (!SHA_256.test(v)) {
            invalid(this.path, 'is not a SHA-256 of 64 lower-case hex digits');
        }
        return v;
    }

    abis(): string[] {
        return this.array().map(node => {
            const v = node.str();
            if (v.length > 64 || !ABI.test(v)) {
                invalid(node.path, 'is not an ABI');
            }
            return v;
        });
    }

    optAbis(): string[] {
        return this.absent ? [] : this.abis();
    }

    optDigests(): string[] {
        return this.absent ? [] : this.array().map(node => node.digest());
    }

    optBlob(accepts: (file: string) => boolean): Blob | null {
        const b = this.optObj();
        if (b === null) {
            return null;
        }
        const file = b.get('file').str();
        if (!accepts(file)) {
            invalid(b.get('file').path, 'is not a package entry of this shape (section 2.2)');
        }
        return { file, sha256: b.get('sha256').digest(), sizeBytes: b.get('sizeBytes').size(MAX_PACK_BYTES) };
    }

    checkUnique(values: string[], key: (v: string) => string = v => v): void {
        const seen = new Set<string>();
        for (const v of values) {
            const k = key(v);
            if (seen.has(k)) {
                invalid(this.path, `lists "${v}" more than once`);
            }
            seen.add(k);
        }
    }
}

/** The text of pack.json as UTF-8, or a problem (INVALID_MANIFEST). */
export function decodeManifestBytes(data: Uint8Array): PackManifest {
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
        throw new PackProblem('INVALID_MANIFEST', 'pack.json is not UTF-8');
    }
    return decodeManifest(text);
}

/**
 * The manifest of the text of pack.json (CompanionPackManifest.fromText), or throws a [PackProblem]
 * (INVALID_MANIFEST or TOO_LARGE). Checks and their order follow pack_inspect.decode_manifest.
 */
export function decodeManifest(text: string): PackManifest {
    if (text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
    }
    let doc: JsonValue;
    try {
        doc = parseJson(text, { duplicateKeys: 'reject' });
    } catch (error) {
        if (error instanceof JsonDuplicateKeyError || error instanceof JsonSyntaxError) {
            throw new PackProblem('INVALID_MANIFEST', `pack.json: ${error.message}`);
        }
        throw error;
    }
    const root = new Node(doc, '').obj();
    const fmt = root.get('format').str();
    if (fmt !== FORMAT) {
        invalid('format', `is "${fmt}", not "${FORMAT}"`);
    }
    const formatVersion = root.get('formatVersion').int(1);
    const createdAt = root.get('createdAt').str();
    if (!TIME.test(createdAt)) {
        invalid('createdAt', 'is not a time like 2026-11-14T21:00:00+08:00');
    }
    const name = root.get('name').optStr() || '';
    const h = root.get('host').obj();
    const host: HostInfo = {
        packageName: h.get('packageName').packageName(),
        versionCode: h.get('versionCode').long(1),
        versionName: h.get('versionName').str(),
        abis: h.get('abis').optAbis(),
        signerSha256: h.get('signerSha256').optDigests(),
        apk: h.get('apk').optBlob(f => kindOf(f) === 'HOST_APK'),
    };
    const d = root.get('device').obj();
    const device: DeviceInfo = { model: d.get('model').str(), sdk: d.get('sdk').int(1), abis: d.get('abis').abis() };
    const plugins: PluginInfo[] = root.get('plugins').array().map(node => {
        const p = node.obj();
        const packageName = p.get('packageName').packageName();
        return {
            packageName,
            title: p.get('title').str(),
            versionCode: p.get('versionCode').long(1),
            versionName: p.get('versionName').str(),
            abis: p.get('abis').optAbis(),
            minSdk: p.get('minSdk').optInt(1),
            requiresHostVersion: p.get('requiresHostVersion').optLong(0),
            signerSha256: p.get('signerSha256').optDigests(),
            apk: p.get('apk').optBlob(f => pluginOf(f) === packageName),
        };
    });
    let settings: SettingsInfo | null = null;
    const s = root.get('settings').optObj();
    if (s !== null) {
        const file = s.get('file').str();
        if (file !== SETTINGS) {
            invalid(s.get('file').path, `is "${file}", not "${SETTINGS}"`);
        }
        settings = {
            file,
            sha256: s.get('sha256').digest(),
            sizeBytes: s.get('sizeBytes').size(MAX_SETTINGS_BYTES),
            categories: s.get('categories').int(0),
            plugins: s.get('plugins').int(0),
            sealed: s.get('sealed').bool(),
            passwordSlot: s.get('passwordSlot').bool(),
        };
    }
    let permissions: PermissionsInfo | null = null;
    const pm = root.get('permissions').optObj();
    if (pm !== null) {
        const entries = pm.get('entries').array().map(node => {
            const v = node.str();
            if (v.length > 64 || !PERMISSION_ID.test(v)) {
                invalid(node.path, 'is not a permission id');
            }
            return v;
        });
        pm.get('entries').checkUnique(entries);
        permissions = { entries, accessibilityService: pm.get('accessibilityService').optBool() || false };
    }
    let files: FilesInfo | null = null;
    const f = root.get('files').optObj();
    if (f !== null) {
        const entries: FileEntry[] = f.get('entries').array().map(node => {
            const e = node.obj();
            const path = e.get('path').str();
            if (!isFilePath(path)) {
                invalid(e.get('path').path, 'is not a relative path (section 2.3)');
            }
            return { path, sizeBytes: e.get('sizeBytes').size(MAX_PACK_BYTES), sha256: e.get('sha256').digest() };
        });
        const paths = entries.map(e => e.path);
        f.get('entries').checkUnique(paths, v => v.toLowerCase());
        const keys = new Set(paths.map(v => v.toLowerCase()));
        for (const path of paths) {
            const parts = path.split('/');
            for (let i = 1; i < parts.length; i++) {
                const parent = parts.slice(0, i).join('/');
                if (keys.has(parent.toLowerCase())) {
                    invalid(f.get('entries').path, `lists "${parent}" both as a file and as a directory of "${path}"`);
                }
            }
        }
        const hint = f.get('policyHint').optStr();
        files = { policyHint: hint === 'overwrite' ? 'overwrite' : 'skip', entries };
    }
    root.get('plugins').checkUnique(plugins.map(p => p.packageName));
    const manifest: PackManifest = { formatVersion, createdAt, name, host, device, plugins, settings, permissions, files };
    let total = 0;
    for (const entry of listedEntries(manifest).values()) {
        total += entry.sizeBytes;
    }
    if (total > MAX_PACK_BYTES) {
        throw new PackProblem('TOO_LARGE', `pack.json: the entries add up to ${total} bytes, more than ${MAX_PACK_BYTES}`);
    }
    return manifest;
}

/** The entries pack.json lists besides itself, in the order of T1. */
export function listedEntries(m: PackManifest): Map<string, ListedEntry> {
    const listed = new Map<string, ListedEntry>();
    if (m.settings) {
        listed.set(m.settings.file, { kind: 'SETTINGS', sizeBytes: m.settings.sizeBytes, sha256: m.settings.sha256 });
    }
    if (m.host.apk) {
        listed.set(m.host.apk.file, { kind: 'HOST_APK', sizeBytes: m.host.apk.sizeBytes, sha256: m.host.apk.sha256 });
    }
    for (const p of m.plugins) {
        if (p.apk) {
            listed.set(p.apk.file, { kind: 'PLUGIN_APK', sizeBytes: p.apk.sizeBytes, sha256: p.apk.sha256 });
        }
    }
    for (const e of m.files?.entries ?? []) {
        listed.set(`files/${e.path}`, { kind: 'FILE', sizeBytes: e.sizeBytes, sha256: e.sha256 });
    }
    return listed;
}

/**
 * The text of pack.json for [m] as the app writes it (CompanionPackManifest.toText through SettingsJson): every field,
 * null included, two-space indentation, `": "`, LF, no newline at the end, `{}` / `[]` for empty values.
 * For packs the command line writes (the slim pack of deploy, T16; build, P9.1).
 */
export function encodeManifest(m: PackManifest): string {
    const blob = (b: Blob | null): JsonValue => (b === null ? null : { file: b.file, sha256: b.sha256, sizeBytes: BigInt(b.sizeBytes) });
    const int = (n: number | null): JsonValue => (n === null ? null : BigInt(n));
    const doc: JsonObject = {
        format: FORMAT,
        formatVersion: BigInt(m.formatVersion),
        createdAt: m.createdAt,
        name: m.name,
        host: {
            packageName: m.host.packageName,
            versionCode: BigInt(m.host.versionCode),
            versionName: m.host.versionName,
            abis: m.host.abis,
            signerSha256: m.host.signerSha256,
            apk: blob(m.host.apk),
        },
        device: { model: m.device.model, sdk: BigInt(m.device.sdk), abis: m.device.abis },
        plugins: m.plugins.map(p => ({
            packageName: p.packageName,
            title: p.title,
            versionCode: BigInt(p.versionCode),
            versionName: p.versionName,
            abis: p.abis,
            minSdk: int(p.minSdk),
            requiresHostVersion: int(p.requiresHostVersion),
            signerSha256: p.signerSha256,
            apk: blob(p.apk),
        })),
        settings: m.settings && {
            file: m.settings.file,
            sha256: m.settings.sha256,
            sizeBytes: BigInt(m.settings.sizeBytes),
            categories: BigInt(m.settings.categories),
            plugins: BigInt(m.settings.plugins),
            sealed: m.settings.sealed,
            passwordSlot: m.settings.passwordSlot,
        },
        permissions: m.permissions && { entries: m.permissions.entries, accessibilityService: m.permissions.accessibilityService },
        files: m.files && {
            policyHint: m.files.policyHint,
            entries: m.files.entries.map(e => ({ path: e.path, sizeBytes: BigInt(e.sizeBytes), sha256: e.sha256 })),
        },
    };
    return stringify(doc, '');
}

function stringify(value: JsonValue, indent: string): string {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number') return JSON.stringify(value);
    if (typeof value === 'string') return quoteJson(value);
    const inner = indent + '  ';
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        return `[\n${value.map(v => inner + stringify(v, inner)).join(',\n')}\n${indent}]`;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    return `{\n${keys.map(k => `${inner}${quoteJson(k)}: ${stringify(value[k], inner)}`).join(',\n')}\n${indent}}`;
}
