// Builds zips byte by byte for the tests: entries with any name, method, flags, data descriptor or bytes between
// them, and APKs with an APK Signing Block before the central directory.
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { crc32 } from '../../dist/index.js';

/**
 * entries: [{ name (string or Buffer), data (Buffer), method (0 | 8, default 0), descriptor (bool), flags }]
 * options: { beforeCentral (Buffer inserted after the last entry, e.g. an APK Signing Block), comment (Buffer),
 *            appended (Buffer after the end record), centralOffsetDelta }
 */
export function buildZip(entries, options = {}) {
    const parts = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8');
        const method = e.method ?? 0;
        const data = Buffer.from(e.data ?? Buffer.alloc(0));
        const stored = method === 8 ? zlib.deflateRawSync(data) : data;
        const crc = e.crc ?? crc32(data);
        const size = e.size ?? data.length;
        const flags = (e.flags ?? 0x0800) | (e.descriptor ? 0x0008 : 0);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(0x00210000, 10);
        local.writeUInt32LE(e.descriptor ? 0 : crc, 14);
        local.writeUInt32LE(e.descriptor ? 0 : stored.length, 18);
        local.writeUInt32LE(e.descriptor ? 0 : size, 22);
        local.writeUInt16LE(name.length, 26);
        const headerOffset = offset;
        parts.push(local, name, stored);
        offset += 30 + name.length + stored.length;
        if (e.descriptor) {
            const d = Buffer.alloc(16);
            d.writeUInt32LE(0x08074b50, 0);
            d.writeUInt32LE(crc, 4);
            d.writeUInt32LE(stored.length, 8);
            d.writeUInt32LE(size, 12);
            parts.push(d);
            offset += 16;
        }
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(flags, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE(0x00210000, 12);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(stored.length, 20);
        cd.writeUInt32LE(size, 24);
        cd.writeUInt16LE(name.length, 28);
        cd.writeUInt32LE(headerOffset, 42);
        central.push(cd, name);
    }
    if (options.beforeCentral) {
        parts.push(options.beforeCentral);
        offset += options.beforeCentral.length;
    }
    const cdBytes = Buffer.concat(central);
    const comment = options.comment ?? Buffer.alloc(0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBytes.length, 12);
    eocd.writeUInt32LE(offset + (options.centralOffsetDelta ?? 0), 16);
    eocd.writeUInt16LE(comment.length, 20);
    return Buffer.concat([...parts, cdBytes, eocd, comment, options.appended ?? Buffer.alloc(0)]);
}

function u32(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n, 0);
    return b;
}

function prefixed(...parts) {
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(body.length), body]);
}

/** A v2 (or v3 with sdk) signer block value with the given certificate DER bytes (signatures are dummies). */
export function signerSequence(signers, v3 = false) {
    const encoded = signers.map(certs => {
        const digests = prefixed(prefixed(u32(0x0103), prefixed(Buffer.alloc(32, 7))));
        const certificates = prefixed(...certs.map(c => prefixed(c)));
        const attributes = prefixed();
        const signedData = v3 ? prefixed(digests, certificates, u32(24), u32(0x7fffffff), attributes) : prefixed(digests, certificates, attributes);
        const signatures = prefixed(prefixed(u32(0x0103), prefixed(Buffer.alloc(64, 9))));
        const publicKey = prefixed(Buffer.alloc(91, 5));
        return prefixed(signedData, ...(v3 ? [u32(24), u32(0x7fffffff)] : []), signatures, publicKey);
    });
    return prefixed(...encoded);
}

/** An APK Signing Block with the given (id, value) pairs. */
export function signingBlock(pairs) {
    const body = Buffer.concat(
        pairs.map(([id, value]) => {
            const length = Buffer.alloc(8);
            length.writeBigUInt64LE(BigInt(value.length + 4), 0);
            return Buffer.concat([length, u32(id), value]);
        }),
    );
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(body.length + 8 + 16), 0);
    return Buffer.concat([size, body, size, Buffer.from('APK Sig Block 42', 'ascii')]);
}

/** A small APK: AndroidManifest.xml and classes.dex, with an optional signing block. */
export function buildApk(block) {
    return buildZip(
        [
            { name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>'), flags: 0 },
            { name: 'classes.dex', data: Buffer.from('dex\n035\0'), method: 8, flags: 0 },
        ],
        { beforeCentral: block },
    );
}

export function sha256(data) {
    return createHash('sha256').update(data).digest('hex');
}
