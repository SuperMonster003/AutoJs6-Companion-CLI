import { isJsonObject, JsonDuplicateKeyError, JsonSyntaxError, parseJson, type JsonObject, type JsonValue } from '../util/json.js';
import { BufferSource } from '../util/source.js';
import { PackProblem } from './format.js';
import { readDirectory, readEntryBytes, type ZipEntry } from './zip.js';

/**
 * The checks of tools/settings/archive_inspect.py of the AutoJs6 repository (its Inspector), ported for the embedded
 * settings archive of a pack (pack-format-v1.md 4.2: INVALID_SETTINGS). The same checks in the same order, with the
 * leniency of Python's json module where that tool relies on it (a repeated key keeps the last value, NaN and Infinity
 * are numbers, `True == 1`). Values are never printed or returned (R4): only problems and two numbers.
 */

const MAX_BYTES = 16 * 1024 * 1024;
const FORMAT = 'autojs6-settings';
const TAGS = new Set(['bool', 'int', 'long', 'float', 'string', 'stringSet', 'json']);
const FINGERPRINT = /^[0-9a-f]{16}$/;
const DATA_FILES: Record<string, string> = { data_shortcuts: 'data/shortcuts.zip', data_color_library: 'data/color-library.json' };
const SHORTCUT_ICON = /^icons\/[0-9]+\.png$/;
const SHORTCUT_TARGETS = new Set(['script', 'settings', 'docs', 'log', 'plugins']);
const SHORTCUT_STATUSES = new Set(['PENDING', 'PINNED', 'MISSING', 'SAVED', 'REMOVED']);
const SHORTCUT_LIMITS = { entries: 1000, icon: 1024 * 1024, manifest: 4 * 1024 * 1024, total: 64 * 1024 * 1024 };
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COLOR = /^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;
const COLOR_LIBRARY_LIMITS = { bytes: 2 * 1024 * 1024, libraries: 256, items: 4096 };
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const INT_RANGE = [-(2n ** 31n), 2n ** 31n - 1n] as const;
const LONG_RANGE = [-(2n ** 63n), 2n ** 63n - 1n] as const;

export interface SettingsArchiveResult {
    /** The archive's manifest.json could be read: the numbers of its categories and plugin directories. */
    categories: number | null;
    plugins: number | null;
    problems: string[];
}

// ------------------------------------------------------------------------------------------- Python value semantics

function isPyInt(v: JsonValue | undefined): boolean {
    return typeof v === 'bigint' || typeof v === 'boolean';
}

function isStrictInt(v: JsonValue | undefined): v is bigint {
    return typeof v === 'bigint';
}

function pyNumber(v: JsonValue | undefined): number | undefined {
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return undefined;
}

function pyEquals(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
    const x = pyNumber(a);
    const y = pyNumber(b);
    if (x !== undefined && y !== undefined) return x === y;
    if ((a === undefined || a === null) && (b === undefined || b === null)) return true;
    return a === b;
}

function pyStr(v: JsonValue | undefined): string {
    if (v === undefined || v === null) return 'None';
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (typeof v === 'string') return v;
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'number') return Number.isInteger(v) ? v.toFixed(1) : String(v);
    return JSON.stringify(v, (_, x: unknown) => (typeof x === 'bigint' ? Number(x) : x));
}

function pyRepr(v: JsonValue | undefined): string {
    return typeof v === 'string' ? `'${v}'` : pyStr(v);
}

function pyTruthy(v: JsonValue | undefined): boolean {
    if (v === undefined || v === null || v === false || v === '' || v === 0 || v === 0n) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (isJsonObject(v)) return Object.keys(v).length > 0;
    return true;
}

function pyLen(v: JsonValue | undefined): number {
    if (Array.isArray(v)) return v.length;
    if (isJsonObject(v)) return Object.keys(v).length;
    if (typeof v === 'string') return [...v].length;
    return 0;
}

/** What `for x in value` iterates in Python (lists, the keys of objects, the characters of strings). */
function pyIter(v: JsonValue | undefined): JsonValue[] {
    if (Array.isArray(v)) return v;
    if (isJsonObject(v)) return Object.keys(v);
    if (typeof v === 'string') return [...v];
    return [];
}

function get(obj: JsonValue | undefined, key: string): JsonValue | undefined {
    return isJsonObject(obj) && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function valueMatches(tag: string, value: JsonValue | undefined): boolean {
    if (tag === 'bool') return typeof value === 'boolean';
    if (tag === 'int' || tag === 'long') {
        const [low, high] = tag === 'int' ? INT_RANGE : LONG_RANGE;
        return typeof value === 'bigint' && value >= low && value <= high;
    }
    if (tag === 'float') return typeof value === 'bigint' || typeof value === 'number';
    if (tag === 'string') return typeof value === 'string';
    if (tag === 'stringSet') return Array.isArray(value) && value.every(item => typeof item === 'string');
    return tag === 'json';
}

/** The bytes of a standard Base64 string (Python's b64decode with validate=True), or null. */
function b64(value: JsonValue | undefined, size?: number, atLeast?: number): Buffer | null {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
        return null;
    }
    const data = Buffer.from(value, 'base64');
    if ((size !== undefined && data.length !== size) || (atLeast !== undefined && data.length < atLeast)) {
        return null;
    }
    return data;
}

function parseLenient(text: string): JsonValue {
    return parseJson(text, { duplicateKeys: 'last', nonFinite: true });
}

// ------------------------------------------------------------------------------------------------------ inspector

interface Zip {
    source: BufferSource;
    entries: ZipEntry[];
    names: string[];
    byName: Map<string, ZipEntry>;
}

async function openZip(data: Buffer, maxSize: number): Promise<Zip> {
    const source = new BufferSource(data);
    const directory = await readDirectory(source, maxSize);
    const names = directory.entries.map(e => e.name ?? e.rawName.toString('latin1'));
    const byName = new Map<string, ZipEntry>();
    directory.entries.forEach((e, i) => byName.set(names[i], e));
    return { source, entries: directory.entries, names, byName };
}

export class SettingsArchiveInspector {
    readonly problems: string[] = [];

    private fail(message: string): void {
        this.problems.push(message);
    }

    /** Checks the archive in [data]; the numbers are null when its manifest.json cannot be read. */
    async inspect(data: Buffer): Promise<SettingsArchiveResult> {
        const result = await this.run(data);
        return { categories: result ? pyLen(get(result, 'categories')) : null, plugins: result ? pyLen(get(result, 'plugins')) : null, problems: this.problems };
    }

    private async run(data: Buffer): Promise<JsonObject | null> {
        if (data.length > MAX_BYTES) {
            this.fail(`the archive has ${data.length} bytes, more than ${MAX_BYTES}`);
        }
        let zip: Zip;
        try {
            zip = await openZip(data, MAX_BYTES * 2);
        } catch (error) {
            if (error instanceof PackProblem) {
                this.fail(`not a zip archive: ${error.message}`);
                return null;
            }
            throw error;
        }
        const { names } = zip;
        if (names.length === 0) {
            this.fail('the zip holds no file');
            return null;
        }
        if (names[0] !== 'manifest.json') {
            this.fail(`the first entry is ${names[0]}, not manifest.json`);
        }
        zip.entries.forEach((entry, i) => {
            if (entry.size > MAX_BYTES) {
                this.fail(`${names[i]} inflates to ${entry.size} bytes, more than ${MAX_BYTES}`);
            }
        });
        if (!zip.byName.has('manifest.json')) {
            this.fail('manifest.json is missing');
            return null;
        }
        const manifest = await this.readJson(zip, 'manifest.json');
        if (!isJsonObject(manifest)) {
            this.fail('manifest.json is not a JSON object');
            return null;
        }
        await this.checkManifest(zip, manifest);
        return manifest;
    }

    private async read(zip: Zip, name: string, limit = MAX_BYTES): Promise<Buffer | null> {
        try {
            return await readEntryBytes(zip.source, zip.byName.get(name)!, limit);
        } catch (error) {
            this.fail(`${name} cannot be read: ${(error as Error).message}`);
            return null;
        }
    }

    private async readJson(zip: Zip, name: string): Promise<JsonValue | undefined> {
        const raw = await this.read(zip, name);
        if (raw === null) {
            return undefined;
        }
        try {
            return parseLenient(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        } catch (error) {
            if (error instanceof JsonSyntaxError || error instanceof JsonDuplicateKeyError || error instanceof TypeError) {
                this.fail(`${name} is not valid JSON: ${error.message}`);
                return undefined;
            }
            throw error;
        }
    }

    private async checkManifest(zip: Zip, manifest: JsonObject): Promise<void> {
        const { names } = zip;
        if (get(manifest, 'format') !== FORMAT) {
            this.fail(`format is ${pyRepr(get(manifest, 'format'))}, not '${FORMAT}'`);
        }
        const version = get(manifest, 'formatVersion');
        if (!isStrictInt(version) || version < 1n) {
            this.fail(`formatVersion ${pyRepr(version)} is not an integer >= 1`);
        }
        if (typeof get(manifest, 'exportedAt') !== 'string') {
            this.fail('exportedAt is missing');
        }
        const host = get(manifest, 'host');
        if (!(isJsonObject(host) && typeof get(host, 'packageName') === 'string' && isPyInt(get(host, 'versionCode')) && typeof get(host, 'versionName') === 'string')) {
            this.fail('host lacks packageName / versionCode / versionName');
        }
        const device = get(manifest, 'device');
        if (!(isJsonObject(device) && typeof get(device, 'model') === 'string' && isPyInt(get(device, 'sdk')))) {
            this.fail('device lacks model / sdk');
        }
        let categories = get(manifest, 'categories');
        if (!Array.isArray(categories)) {
            this.fail('categories is not an array');
            categories = [];
        }
        const expectedFiles = new Set<string>(['manifest.json']);
        const seen = new Set<string>();
        for (const entry of categories) {
            const cid = get(entry, 'id');
            if (!isJsonObject(entry) || typeof cid !== 'string') {
                this.fail(`a category entry is malformed: ${pyStr(entry)}`);
                continue;
            }
            if (seen.has(cid)) {
                this.fail(`${cid} is listed twice`);
            }
            seen.add(cid);
            const sensitive = get(entry, 'sensitive');
            if (typeof sensitive !== 'boolean') {
                this.fail(`${cid}: no sensitive flag`);
            } else if (sensitive !== (cid === 'credentials')) {
                this.fail(`${cid}: sensitive is ${pyStr(sensitive)}`);
            }
            const listed = get(entry, 'entries');
            const file = `categories/${cid}.json`;
            expectedFiles.add(file);
            const held = await this.checkCategory(zip, file, cid);
            if (held === 'sealed') {
                if (!pyTruthy(sensitive)) {
                    this.fail(`${cid}: the file is sealed but the category is not sensitive`);
                }
                continue;
            }
            if (pyTruthy(sensitive) && held !== null) {
                this.fail(`${cid}: a sensitive category is written in plain text, not sealed (D23)`);
            }
            if (!pyEquals(listed, held)) {
                this.fail(`${cid}: the manifest lists ${pyStr(listed)} entries, the file holds ${pyStr(held)}`);
            }
        }
        const data = get(manifest, 'data');
        for (const entry of pyTruthy(data) ? pyIter(data) : []) {
            const file = get(entry, 'file');
            if (!(typeof file === 'string' && file.startsWith('data/'))) {
                this.fail(`a data entry is malformed: ${pyStr(entry)}`);
                continue;
            }
            const did = get(entry, 'id');
            expectedFiles.add(file);
            if (!names.includes(file)) {
                this.fail(`${pyStr(did)}: ${file} is missing`);
            } else if (typeof did === 'string' && did in DATA_FILES) {
                await this.checkData(zip, did, file, get(entry, 'entries'));
            }
        }
        await this.checkPlugins(zip, Object.prototype.hasOwnProperty.call(manifest, 'plugins') ? manifest.plugins : [], expectedFiles);
        const extra = names.filter(n => !expectedFiles.has(n) && !(n.startsWith('plugins/') && n.endsWith('/')));
        if (extra.length > 0) {
            this.fail(`unexpected files: [${extra.map(n => `'${n}'`).join(', ')}]`);
        }
    }

    /** The plugin directories of P13.1 (D3): plugins/<packageName>/settings.json per listed plugin. */
    private async checkPlugins(zip: Zip, plugins: JsonValue, expectedFiles: Set<string>): Promise<void> {
        if (!Array.isArray(plugins)) {
            this.fail('plugins is not an array');
            return;
        }
        const seen = new Set<string>();
        for (const entry of plugins) {
            const pid = get(entry, 'id');
            const listed = get(entry, 'entries');
            if (!(typeof pid === 'string' && PACKAGE_NAME.test(pid)) || typeof listed !== 'bigint' || listed < 0n) {
                this.fail(`a plugin entry is malformed: ${pyStr(entry)}`);
                continue;
            }
            if (seen.has(pid)) {
                this.fail(`plugin ${pid} is listed twice`);
            }
            seen.add(pid);
            let sensitive = get(entry, 'sensitive');
            if (sensitive === undefined || sensitive === null) {
                sensitive = false;
            } else if (typeof sensitive !== 'boolean') {
                this.fail(`plugin ${pid}: sensitive is ${pyStr(sensitive)}, not a boolean`);
                sensitive = false;
            }
            const file = `plugins/${pid}/settings.json`;
            expectedFiles.add(file);
            if (!zip.names.includes(file)) {
                this.fail(`plugin ${pid}: ${file} is missing`);
                continue;
            }
            const doc = await this.readJson(zip, file);
            if (doc !== undefined && !isJsonObject(doc)) {
                this.fail(`${file}: not a JSON object`);
            }
            if (isJsonObject(doc) && get(doc, 'sealed') !== undefined && get(doc, 'sealed') !== null) {
                this.checkSealed(file, pid, doc);
                if (!sensitive) {
                    this.fail(`plugin ${pid}: the file is sealed but the plugin is not sensitive`);
                }
            } else if (sensitive && doc !== undefined) {
                this.fail(`plugin ${pid}: a sensitive plugin is written in plain text, not sealed (D25)`);
            }
        }
    }

    private async checkData(zip: Zip, did: string, file: string, listed: JsonValue | undefined): Promise<void> {
        if (file !== DATA_FILES[did]) {
            this.fail(`${did}: the file is ${file}, not ${DATA_FILES[did]}`);
        }
        const raw = await this.read(zip, file, Number.MAX_SAFE_INTEGER);
        if (raw === null) {
            return;
        }
        const held = did === 'data_shortcuts' ? await this.checkShortcuts(file, raw) : this.checkColorLibrary(file, raw);
        if (held !== null && !pyEquals(listed, held)) {
            this.fail(`${did}: the manifest lists ${pyStr(listed)} entries, the file holds ${held}`);
        }
    }

    /** data/shortcuts.zip as ShortcutBackupArchive.read reads it; labels, paths and ids are never printed. */
    private async checkShortcuts(file: string, raw: Buffer): Promise<number | null> {
        let inner: Zip;
        try {
            inner = await openZip(raw, Number.MAX_SAFE_INTEGER);
        } catch (error) {
            if (error instanceof PackProblem) {
                this.fail(`${file}: not a zip archive: ${error.message}`);
                return null;
            }
            throw error;
        }
        const names = inner.names;
        const unexpected = names.filter(n => n !== 'manifest.json' && !SHORTCUT_ICON.test(n));
        if (unexpected.length > 0 || new Set(names).size !== names.length) {
            const list = [...new Set(unexpected)].sort();
            this.fail(`${file}: unexpected or duplicate entries: ${list.length > 0 ? `[${list.map(n => `'${n}'`).join(', ')}]` : 'duplicates'}`);
        }
        inner.entries.forEach((info, i) => {
            const limit = names[i] === 'manifest.json' ? SHORTCUT_LIMITS.manifest : SHORTCUT_LIMITS.icon;
            if (info.size > limit) {
                this.fail(`${file}: ${names[i]} inflates to ${info.size} bytes, more than ${limit}`);
            }
        });
        if (inner.entries.reduce((sum, e) => sum + e.size, 0) > SHORTCUT_LIMITS.total) {
            this.fail(`${file}: the shortcut backup inflates to more than ${SHORTCUT_LIMITS.total} bytes`);
        }
        if (!inner.byName.has('manifest.json')) {
            this.fail(`${file}: manifest.json is missing`);
            return null;
        }
        let root: JsonValue;
        try {
            const bytes = await readEntryBytes(inner.source, inner.byName.get('manifest.json')!, Number.MAX_SAFE_INTEGER);
            root = parseLenient(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch (error) {
            this.fail(`${file}: manifest.json is not valid JSON: ${(error as Error).message}`);
            return null;
        }
        const version = get(root, 'version');
        if (!isJsonObject(root) || get(root, 'format') !== 'autojs6-shortcuts' || typeof version === 'boolean' || !['1', '2'].includes(pyStr(version))) {
            this.fail(`${file}: not a shortcut backup of format autojs6-shortcuts v1 / v2`);
            return null;
        }
        const shortcuts = get(root, 'shortcuts');
        if (!Array.isArray(shortcuts) || shortcuts.length > SHORTCUT_LIMITS.entries) {
            this.fail(`${file}: shortcuts is not an array of at most ${SHORTCUT_LIMITS.entries} items`);
            return null;
        }
        const ids: string[] = [];
        const icons: string[] = [];
        for (const [index, item] of shortcuts.entries()) {
            const fields = ['id', 'shortLabel', 'longLabel', 'target', 'status'];
            if (!isJsonObject(item) || !fields.every(k => typeof get(item, k) === 'string' && (get(item, k) as string).trim() !== '')) {
                this.fail(`${file}: shortcut ${index} lacks id / shortLabel / longLabel / target / status`);
                continue;
            }
            ids.push(item.id as string);
            if (!SHORTCUT_TARGETS.has(item.target as string) || !SHORTCUT_STATUSES.has(item.status as string)) {
                this.fail(`${file}: shortcut ${index} has an unknown target or status`);
            }
            const path = get(item, 'path');
            if (item.target === 'script' && !(pyTruthy(path) ? pyStr(path) : '').startsWith('/')) {
                this.fail(`${file}: shortcut ${index} is a script without an absolute path`);
            }
            if (!Object.prototype.hasOwnProperty.call(item, 'icon') || (pyStr(version) === '1' && item.icon === null)) {
                this.fail(`${file}: shortcut ${index} declares no icon`);
            } else if (item.icon !== null) {
                const icon = item.icon;
                if (typeof icon !== 'string' || !names.includes(icon)) {
                    this.fail(`${file}: the icon of shortcut ${index} is missing`);
                } else {
                    icons.push(icon);
                    const bytes = await readEntryBytes(inner.source, inner.byName.get(icon)!, Number.MAX_SAFE_INTEGER).catch(() => Buffer.alloc(0));
                    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
                        this.fail(`${file}: the icon of shortcut ${index} is not a PNG`);
                    }
                }
            }
        }
        if (new Set(ids).size !== ids.length) {
            this.fail(`${file}: shortcut ids are not unique`);
        }
        const declared = new Set(names.filter(n => n !== 'manifest.json'));
        const iconSet = new Set(icons);
        if (iconSet.size !== icons.length || iconSet.size !== declared.size || [...iconSet].some(i => !declared.has(i))) {
            this.fail(`${file}: icons are shared or not declared by any shortcut`);
        }
        return shortcuts.length;
    }

    /** data/color-library.json as ColorLibraryJson.decode reads it; library and color names are never printed. */
    private checkColorLibrary(file: string, raw: Buffer): number | null {
        if (raw.length > COLOR_LIBRARY_LIMITS.bytes) {
            this.fail(`${file}: ${raw.length} bytes, more than ${COLOR_LIBRARY_LIMITS.bytes}`);
        }
        let doc: JsonValue;
        try {
            let text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
            if (text.charCodeAt(0) === 0xfeff) {
                text = text.slice(1);
            }
            doc = parseLenient(text);
        } catch (error) {
            this.fail(`${file}: not valid JSON: ${(error as Error).message}`);
            return null;
        }
        const version = get(doc, 'schemaVersion');
        if (!isJsonObject(doc) || get(doc, 'format') !== 'autojs6.color-library') {
            this.fail(`${file}: not a color library document (format autojs6.color-library)`);
            return null;
        }
        if (typeof version === 'boolean' || pyNumber(version) !== 1) {
            this.fail(`${file}: schemaVersion ${pyRepr(version)} is not 1`);
            return null;
        }
        const libraries = get(doc, 'libraries');
        if (!Array.isArray(libraries) || libraries.length === 0 || libraries.length > COLOR_LIBRARY_LIMITS.libraries) {
            this.fail(`${file}: libraries is not an array of 1 to ${COLOR_LIBRARY_LIMITS.libraries} libraries`);
            return null;
        }
        libraries.forEach((library, index) => {
            const kind = get(library, 'type');
            const items = kind === 'plain' || kind === 'intelligent' ? get(library, kind === 'plain' ? 'colors' : 'groups') : undefined;
            if (!Array.isArray(items)) {
                this.fail(`${file}: library ${index} is not a plain library with colors or an intelligent one with groups`);
                return;
            }
            if (items.length > COLOR_LIBRARY_LIMITS.items) {
                this.fail(`${file}: library ${index} holds ${items.length} items, more than ${COLOR_LIBRARY_LIMITS.items}`);
            }
            if (kind === 'plain' && !items.every(c => isJsonObject(c) && COLOR.test(pyStr(get(c, 'color'))))) {
                this.fail(`${file}: library ${index} holds a color that is not #RRGGBB`);
            }
        });
        return libraries.length;
    }

    private checkSealed(file: string, cid: string, doc: JsonObject): void {
        const keys = Object.keys(doc);
        if (keys.length !== 2 || !keys.includes('id') || !keys.includes('sealed') || get(doc, 'id') !== cid) {
            this.fail(`${file}: a sealed file holds exactly the id ${cid} and the sealed object`);
        }
        const sealed = get(doc, 'sealed');
        if (!isJsonObject(sealed)) {
            this.fail(`${file}: sealed is not an object`);
            return;
        }
        if (!pyEquals(get(sealed, 'version'), 1n) || get(sealed, 'cipher') !== 'AES-256-GCM') {
            this.fail(`${file}: sealing version ${pyRepr(get(sealed, 'version'))} / cipher ${pyRepr(get(sealed, 'cipher'))} is not 1 / AES-256-GCM`);
        }
        if (b64(get(sealed, 'nonce'), 12) === null) {
            this.fail(`${file}: the nonce is not 12 bytes of Base64`);
        }
        if (b64(get(sealed, 'data'), undefined, 16) === null) {
            this.fail(`${file}: the data is not Base64 of at least the 16-byte tag`);
        }
        const slots = get(sealed, 'slots');
        if (!Array.isArray(slots) || slots.length === 0) {
            this.fail(`${file}: no slots`);
            return;
        }
        const devices = slots.filter(slot => isJsonObject(slot) && get(slot, 'kind') === 'device');
        if (devices.length === 0) {
            this.fail(`${file}: no device slot`);
        }
        for (const slot of devices) {
            if (get(slot, 'kdf') !== 'HKDF-SHA256' || !FINGERPRINT.test(pyStr(get(slot, 'fingerprint')))) {
                this.fail(`${file}: a device slot lacks the kdf HKDF-SHA256 or a 16-digit hex fingerprint`);
            }
            if (b64(get(slot, 'nonce'), 12) === null || b64(get(slot, 'key'), 48) === null) {
                this.fail(`${file}: a device slot lacks a 12-byte nonce or a wrapped 32-byte key`);
            }
        }
        for (const slot of slots.filter(s => isJsonObject(s) && get(s, 'kind') === 'password')) {
            const iterations = get(slot, 'iterations');
            if (get(slot, 'kdf') !== 'PBKDF2-HMAC-SHA256' || typeof iterations !== 'bigint' || iterations < 1000n || iterations > 10_000_000n) {
                this.fail(`${file}: a password slot lacks the kdf PBKDF2-HMAC-SHA256 or 1000 to 10000000 iterations`);
            }
            const salt = b64(get(slot, 'salt'), undefined, 16);
            if (salt === null || salt.length > 64 || b64(get(slot, 'nonce'), 12) === null || b64(get(slot, 'key'), 48) === null) {
                this.fail(`${file}: a password slot lacks a 16- to 64-byte salt, a 12-byte nonce or a wrapped 32-byte key`);
            }
        }
    }

    /** Returns "sealed", the number of entries the file holds, or null when it is missing or malformed. */
    private async checkCategory(zip: Zip, file: string, cid: string): Promise<number | 'sealed' | null> {
        if (!zip.names.includes(file)) {
            this.fail(`${cid}: ${file} is missing`);
            return null;
        }
        const doc = await this.readJson(zip, file);
        if (isJsonObject(doc) && Object.prototype.hasOwnProperty.call(doc, 'sealed')) {
            this.checkSealed(file, cid, doc);
            return 'sealed';
        }
        const stores = get(doc, 'stores');
        if (!isJsonObject(doc) || get(doc, 'id') !== cid || !isJsonObject(stores)) {
            this.fail(`${file}: not a category file of ${cid}`);
            return null;
        }
        let held = 0;
        for (const [store, entries] of Object.entries(stores)) {
            if (!isJsonObject(entries)) {
                this.fail(`${file}: store ${store} is not an object`);
                continue;
            }
            for (const [name, value] of Object.entries(entries)) {
                held++;
                const keys = isJsonObject(value) ? Object.keys(value) : [];
                if (!(isJsonObject(value) && keys.length === 2 && keys.includes('t') && keys.includes('v') && typeof value.t === 'string' && TAGS.has(value.t))) {
                    this.fail(`${file}: ${store}/${name} is not a typed value`);
                } else if (!valueMatches(value.t as string, value.v)) {
                    this.fail(`${file}: ${store}/${name} does not hold a ${value.t as string}`);
                }
            }
        }
        return held;
    }
}

/**
 * What pack.json says about an embedded settings archive (pack-format-v1.md 3.2) and what build (P9.1) shows of it:
 * counts, whether files are sealed and carry a password slot, who exported it, and the package names of its plugin
 * directories. Never a setting value (R4).
 */
export interface SettingsArchiveFacts {
    /** Problems of the checks of archive_inspect.py; a pack must not carry an archive with problems. */
    problems: string[];
    categories: number;
    /** The plugin directories (manifest.json `plugins`), by package name. */
    pluginIds: string[];
    /** A category or plugin file is sealed (manifest `sensitive`, as the export wizard of the app decides). */
    sealed: boolean;
    /** A sealed file has a password slot (needed to import it on another device). */
    passwordSlot: boolean;
    host: { packageName: string; versionCode: number; versionName: string } | null;
    device: { model: string; sdk: number } | null;
}

/** The facts of the settings archive in [data] (an archive the settings export of AutoJs6 wrote). */
export async function readSettingsArchiveFacts(data: Buffer): Promise<SettingsArchiveFacts> {
    const checked = await new SettingsArchiveInspector().inspect(data);
    const facts: SettingsArchiveFacts = { problems: checked.problems, categories: checked.categories ?? 0, pluginIds: [], sealed: false, passwordSlot: false, host: null, device: null };
    let zip: Zip;
    try {
        zip = await openZip(data, MAX_BYTES * 2);
    } catch {
        return facts;
    }
    const readJson = async (name: string): Promise<JsonValue | undefined> => {
        const entry = zip.byName.get(name);
        if (!entry) return undefined;
        try {
            return parseLenient(new TextDecoder('utf-8', { fatal: true }).decode(await readEntryBytes(zip.source, entry, MAX_BYTES)));
        } catch {
            return undefined;
        }
    };
    const manifest = await readJson('manifest.json');
    if (!isJsonObject(manifest)) return facts;
    const host = get(manifest, 'host');
    const hostVersion = get(host, 'versionCode');
    if (typeof get(host, 'packageName') === 'string' && typeof hostVersion === 'bigint' && typeof get(host, 'versionName') === 'string') {
        facts.host = { packageName: get(host, 'packageName') as string, versionCode: Number(hostVersion), versionName: get(host, 'versionName') as string };
    }
    const device = get(manifest, 'device');
    const sdk = get(device, 'sdk');
    if (typeof get(device, 'model') === 'string' && typeof sdk === 'bigint') {
        facts.device = { model: get(device, 'model') as string, sdk: Number(sdk) };
    }
    const sealedFiles: string[] = [];
    for (const entry of pyIter(get(manifest, 'categories'))) {
        const cid = get(entry, 'id');
        if (typeof cid === 'string' && get(entry, 'sensitive') === true) sealedFiles.push(`categories/${cid}.json`);
    }
    for (const entry of pyIter(get(manifest, 'plugins'))) {
        const pid = get(entry, 'id');
        if (typeof pid !== 'string' || facts.pluginIds.includes(pid)) continue;
        facts.pluginIds.push(pid);
        if (get(entry, 'sensitive') === true) sealedFiles.push(`plugins/${pid}/settings.json`);
    }
    facts.sealed = sealedFiles.length > 0;
    for (const file of sealedFiles) {
        const slots = get(get(await readJson(file), 'sealed'), 'slots');
        if (Array.isArray(slots) && slots.some(slot => get(slot, 'kind') === 'password')) {
            facts.passwordSlot = true;
            break;
        }
    }
    return facts;
}
