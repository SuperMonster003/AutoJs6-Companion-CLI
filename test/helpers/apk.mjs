// APKs for the deploy tests: a binary AndroidManifest.xml (AXML) with a package name, versionCode, versionName and
// minSdkVersion, and an APK Signing Block v2 whose certificate is the public certificate of the official AutoJs6
// releases (test/fixtures/official-certificate.der, taken from an official release; signatures are dummies, which
// the command line does not check: Android does, at installation, T6).
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { V2_BLOCK_ID } from '../../dist/index.js';
import { buildZip, signerSequence, signingBlock } from './zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OFFICIAL_CERTIFICATE = readFileSync(path.join(here, '..', 'fixtures', 'official-certificate.der'));
export const OTHER_CERTIFICATE = Buffer.from('a certificate of somebody else');

function u16(n) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n, 0);
    return b;
}

function u32(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0, 0);
    return b;
}

function chunk(type, headerSize, header, body) {
    const size = 8 + header.length + body.length;
    return Buffer.concat([u16(type), u16(headerSize), u32(size), header, body]);
}

function pad4(b) {
    return b.length % 4 === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]);
}

function stringPool(strings, utf8) {
    const encoded = strings.map(s => {
        if (utf8) {
            const bytes = Buffer.from(s, 'utf8');
            return Buffer.concat([Buffer.from([s.length, bytes.length]), bytes, Buffer.from([0])]);
        }
        return Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)]);
    });
    const offsets = [];
    let at = 0;
    for (const e of encoded) {
        offsets.push(at);
        at += e.length;
    }
    const data = pad4(Buffer.concat(encoded));
    const header = Buffer.concat([u32(strings.length), u32(0), u32(utf8 ? 0x100 : 0), u32(28 + 4 * strings.length), u32(0)]);
    return chunk(0x0001, 28, header, Buffer.concat([...offsets.map(u32), data]));
}

function startElement(name, attributes) {
    const header = Buffer.concat([u32(1), u32(0xffffffff)]);
    const ext = Buffer.concat([u32(0xffffffff), u32(name), u16(20), u16(20), u16(attributes.length), u16(0), u16(0), u16(0)]);
    const attrs = attributes.map(a => Buffer.concat([u32(a.ns), u32(a.name), u32(a.raw ?? 0xffffffff), u16(8), Buffer.from([0, a.type]), u32(a.data)]));
    return chunk(0x0102, 16, header, Buffer.concat([ext, ...attrs]));
}

/** A binary AndroidManifest.xml. */
export function binaryManifest({ packageName, versionCode, versionName = '1.0.0', minSdk = 24, utf8 = true }) {
    const strings = ['versionCode', 'versionName', 'minSdkVersion', 'package', 'manifest', 'uses-sdk', 'http://schemas.android.com/apk/res/android', packageName, versionName];
    const ns = 6;
    const pool = stringPool(strings, utf8);
    const map = chunk(0x0180, 8, Buffer.alloc(0), Buffer.concat([u32(0x0101021b), u32(0x0101021c), u32(0x0101020c)]));
    const manifest = startElement(4, [
        { ns, name: 0, type: 0x10, data: versionCode },
        { ns, name: 1, raw: 8, type: 0x03, data: 8 },
        { ns: 0xffffffff, name: 3, raw: 7, type: 0x03, data: 7 },
    ]);
    const usesSdk = startElement(5, [{ ns, name: 2, type: 0x10, data: minSdk }]);
    const body = Buffer.concat([pool, map, manifest, usesSdk]);
    return chunk(0x0003, 8, Buffer.alloc(0), body);
}

/** An APK with that manifest, signed (v2) with [certificate] (the official one by default); [abis] get a lib/<abi>/x.so. */
export function buildSignedApk({ packageName, versionCode, versionName, minSdk, certificate = OFFICIAL_CERTIFICATE, abis = [], utf8 = true }) {
    const entries = [
        { name: 'AndroidManifest.xml', data: binaryManifest({ packageName, versionCode, versionName, minSdk, utf8 }), method: 8, flags: 0 },
        { name: 'classes.dex', data: Buffer.from(`dex\n035\0${packageName}`), method: 8, flags: 0 },
        ...abis.map(abi => ({ name: `lib/${abi}/libx.so`, data: Buffer.from('ELF'), flags: 0 })),
    ];
    return buildZip(entries, { beforeCentral: signingBlock([[V2_BLOCK_ID, signerSequence([[certificate]])]]) });
}
