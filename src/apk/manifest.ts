import * as zlib from 'node:zlib';
import type { RandomAccessSource } from '../util/source.js';
import { ApkFormatError } from './signing.js';

/**
 * The package name, version and minimum API level of an APK, read from its binary AndroidManifest.xml (deploy, P7.5:
 * the AutoJs6 package of --host-apk has no pack.json entry to say its version, and every package is checked against
 * the name and version it is installed for before adb sees it, R3).
 *
 * The zip of an APK is read leniently (unlike packs, T24): the end record is searched from the end, and the entries
 * need not follow each other (the APK Signing Block sits before the central directory).
 */

export interface ApkInfo {
    packageName: string;
    versionCode: number;
    versionName: string | null;
    minSdk: number | null;
    /** ABIs with native code (directories of lib/), in the order of the zip. */
    nativeAbis: string[];
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MANIFEST_NAME = 'AndroidManifest.xml';
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const UTF8_FLAG = 1 << 8;

const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;
const ATTR_MIN_SDK_VERSION = 0x0101020c;

const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;

interface CentralEntry {
    name: string;
    method: number;
    compressedSize: number;
    size: number;
    localHeaderOffset: number;
}

async function centralDirectory(source: RandomAccessSource): Promise<CentralEntry[]> {
    const tailStart = Math.max(0, source.size - (22 + 0xffff));
    const tail = await source.read(tailStart, source.size - tailStart);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new ApkFormatError('not a zip (no end of central directory record)');
    const total = tail.readUInt16LE(eocd + 10);
    const size = tail.readUInt32LE(eocd + 12);
    const offset = tail.readUInt32LE(eocd + 16);
    if (offset + size > source.size) throw new ApkFormatError('the central directory lies outside the file');
    const cd = await source.read(offset, size);
    const entries: CentralEntry[] = [];
    let at = 0;
    for (let n = 0; n < total; n++) {
        if (at + 46 > cd.length || cd.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw new ApkFormatError('the central directory cannot be read');
        const nameLength = cd.readUInt16LE(at + 28);
        const extraLength = cd.readUInt16LE(at + 30);
        const commentLength = cd.readUInt16LE(at + 32);
        entries.push({
            name: cd.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
            method: cd.readUInt16LE(at + 10),
            compressedSize: cd.readUInt32LE(at + 20),
            size: cd.readUInt32LE(at + 24),
            localHeaderOffset: cd.readUInt32LE(at + 42),
        });
        at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

async function entryBytes(source: RandomAccessSource, entry: CentralEntry): Promise<Buffer> {
    if (entry.size > MAX_MANIFEST_BYTES || entry.compressedSize > MAX_MANIFEST_BYTES) throw new ApkFormatError(`${entry.name} is too large`);
    const local = await source.read(entry.localHeaderOffset, 30);
    if (local.length < 30 || local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new ApkFormatError(`the local header of ${entry.name} cannot be read`);
    const start = entry.localHeaderOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const raw = await source.read(start, entry.compressedSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) {
        try {
            return zlib.inflateRawSync(raw, { maxOutputLength: MAX_MANIFEST_BYTES });
        } catch (error) {
            throw new ApkFormatError(`${entry.name} cannot be inflated: ${(error as Error).message}`);
        }
    }
    throw new ApkFormatError(`${entry.name} uses compression method ${entry.method}`);
}

/** The strings of a string pool chunk starting at [at]. */
function stringPool(data: Buffer, at: number): string[] {
    const headerSize = data.readUInt16LE(at + 2);
    const count = data.readUInt32LE(at + 8);
    const flags = data.readUInt32LE(at + 16);
    const stringsStart = at + data.readUInt32LE(at + 20);
    const utf8 = (flags & UTF8_FLAG) !== 0;
    const strings: string[] = [];
    for (let i = 0; i < count; i++) {
        let p = stringsStart + data.readUInt32LE(at + headerSize + i * 4);
        if (utf8) {
            // Length in characters, then in bytes; each one or two bytes (high bit: two).
            p += data[p] & 0x80 ? 2 : 1;
            let bytes = data[p];
            if (bytes & 0x80) {
                bytes = ((bytes & 0x7f) << 8) | data[p + 1];
                p += 2;
            } else {
                p += 1;
            }
            strings.push(data.subarray(p, p + bytes).toString('utf8'));
        } else {
            let chars = data.readUInt16LE(p);
            if (chars & 0x8000) {
                chars = ((chars & 0x7fff) << 16) | data.readUInt16LE(p + 2);
                p += 4;
            } else {
                p += 2;
            }
            strings.push(data.subarray(p, p + chars * 2).toString('utf16le'));
        }
    }
    return strings;
}

interface Attribute {
    name: string;
    resourceId: number | null;
    type: number;
    data: number;
    raw: string | null;
}

/** Parses a binary XML (AXML) document and returns the attributes of the elements [wanted], first occurrence each. */
export function parseBinaryXml(data: Buffer, wanted: readonly string[]): Map<string, Attribute[]> {
    if (data.length < 8 || data.readUInt16LE(0) !== RES_XML_TYPE) throw new ApkFormatError('AndroidManifest.xml is not binary XML');
    const found = new Map<string, Attribute[]>();
    let strings: string[] = [];
    let resourceIds: number[] = [];
    let at = data.readUInt16LE(2);
    const end = Math.min(data.length, data.readUInt32LE(4));
    while (at + 8 <= end) {
        const type = data.readUInt16LE(at);
        const headerSize = data.readUInt16LE(at + 2);
        const size = data.readUInt32LE(at + 4);
        if (size < 8 || at + size > end) throw new ApkFormatError('AndroidManifest.xml has a broken chunk');
        if (type === RES_STRING_POOL_TYPE) {
            strings = stringPool(data, at);
        } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
            resourceIds = [];
            for (let p = at + headerSize; p + 4 <= at + size; p += 4) resourceIds.push(data.readUInt32LE(p));
        } else if (type === RES_XML_START_ELEMENT_TYPE) {
            const ext = at + headerSize;
            const name = strings[data.readUInt32LE(ext + 4)] ?? '';
            if (wanted.includes(name) && !found.has(name)) {
                const attributeStart = data.readUInt16LE(ext + 8);
                const attributeSize = data.readUInt16LE(ext + 10);
                const count = data.readUInt16LE(ext + 12);
                const attributes: Attribute[] = [];
                for (let i = 0; i < count; i++) {
                    const a = ext + attributeStart + i * attributeSize;
                    const nameIndex = data.readUInt32LE(a + 4);
                    const rawIndex = data.readUInt32LE(a + 8);
                    attributes.push({
                        name: strings[nameIndex] ?? '',
                        resourceId: nameIndex < resourceIds.length ? resourceIds[nameIndex] : null,
                        type: data[a + 15],
                        data: data.readUInt32LE(a + 16),
                        raw: rawIndex === 0xffffffff ? null : (strings[rawIndex] ?? null),
                    });
                }
                found.set(name, attributes);
            }
        }
        at += size;
    }
    return found;
}

function attribute(attributes: Attribute[] | undefined, name: string, resourceId: number | null): Attribute | undefined {
    return attributes?.find(a => (resourceId !== null && a.resourceId === resourceId) || a.name === name);
}

function intValue(a: Attribute | undefined, strings: boolean): number | null {
    if (!a) return null;
    if (a.type === TYPE_INT_DEC || a.type === TYPE_INT_HEX) return a.data;
    if (strings && a.type === TYPE_STRING && a.raw !== null && /^\d+$/.test(a.raw)) return Number(a.raw);
    return null;
}

/** Reads the package name, versionCode, versionName, minSdkVersion and native ABIs of an APK. */
export async function readApkInfo(source: RandomAccessSource): Promise<ApkInfo> {
    const entries = await centralDirectory(source);
    const manifest = entries.find(e => e.name === MANIFEST_NAME);
    if (!manifest) throw new ApkFormatError('the package has no AndroidManifest.xml');
    const elements = parseBinaryXml(await entryBytes(source, manifest), ['manifest', 'uses-sdk']);
    const root = elements.get('manifest');
    const packageName = attribute(root, 'package', null)?.raw ?? null;
    const versionCode = intValue(attribute(root, 'versionCode', ATTR_VERSION_CODE), true);
    if (!packageName || versionCode === null) throw new ApkFormatError('AndroidManifest.xml has no package name or versionCode');
    const versionName = attribute(root, 'versionName', ATTR_VERSION_NAME);
    const nativeAbis: string[] = [];
    for (const e of entries) {
        const m = /^lib\/([^/]+)\/[^/]+\.so$/.exec(e.name);
        if (m && !nativeAbis.includes(m[1])) nativeAbis.push(m[1]);
    }
    return {
        packageName,
        versionCode,
        versionName: versionName?.raw ?? null,
        minSdk: intValue(attribute(elements.get('uses-sdk'), 'minSdkVersion', ATTR_MIN_SDK_VERSION), true),
        nativeAbis,
    };
}
