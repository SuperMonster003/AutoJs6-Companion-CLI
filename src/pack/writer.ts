import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { crc32 } from '../util/crc32.js';
import { KINDS, MANIFEST, MAX_PACK_BYTES, MAY_COMPRESS, PackProblem, kindOf } from './format.js';
import { encodeManifest, listedEntries, type PackManifest } from './manifest.js';

/**
 * Writes a pack by the rules of pack-format-v1.md section 5: pack.json first and DEFLATED, the settings archive and
 * packages STORED with their sizes and CRC-32 in the local header (no data descriptor), files DEFLATED, in the order
 * of T1, every name flagged UTF-8, no zip64. The sizes and SHA-256 of [contents] must be those [manifest] lists
 * (checked before anything is written). For the slim pack of deploy (T16) and for tests; build (P9.1) extends it.
 */

export type EntryContent = Buffer | { file: string };

interface Prepared {
    name: string;
    method: number;
    crc: number;
    size: number;
    compressed: Buffer | null;
    file: string | null;
    compressedSize: number;
}

async function contentInfo(content: EntryContent): Promise<{ size: number; crc: number; sha256: string }> {
    const hash = createHash('sha256');
    let crc = 0;
    let size = 0;
    if (Buffer.isBuffer(content)) {
        return { size: content.length, crc: crc32(content), sha256: hash.update(content).digest('hex') };
    }
    for await (const chunk of createReadStream(content.file, { highWaterMark: 1024 * 1024 })) {
        const b = chunk as Buffer;
        hash.update(b);
        crc = crc32(b, crc);
        size += b.length;
    }
    return { size, crc, sha256: hash.digest('hex') };
}

async function bytesOf(content: EntryContent): Promise<Buffer> {
    if (Buffer.isBuffer(content)) {
        return content;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(content.file)) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
}

/** Writes [manifest] and [contents] (entry name -> content) to [target]; deletes the file when writing fails. */
export async function writePack(target: string, manifest: PackManifest, contents: ReadonlyMap<string, EntryContent>): Promise<void> {
    const listed = listedEntries(manifest);
    for (const name of contents.keys()) {
        if (!listed.has(name)) {
            throw new PackProblem('UNLISTED_ENTRY', `pack.json does not list ${name}`);
        }
    }
    const manifestBytes = Buffer.from(encodeManifest(manifest), 'utf8');
    const order = [...listed.keys()].sort((a, b) => KINDS.indexOf(kindOf(a)!) - KINDS.indexOf(kindOf(b)!));
    const prepared: Prepared[] = [deflated(MANIFEST, manifestBytes)];
    let total = manifestBytes.length;
    for (const name of order) {
        const content = contents.get(name);
        const expected = listed.get(name)!;
        if (content === undefined) {
            throw new PackProblem('MISSING_ENTRY', `${name} is listed but missing`);
        }
        const info = await contentInfo(content);
        if (info.size !== expected.sizeBytes) {
            throw new PackProblem('SIZE_MISMATCH', `${name} has ${info.size} bytes, pack.json lists ${expected.sizeBytes}`);
        }
        if (info.sha256 !== expected.sha256) {
            throw new PackProblem('HASH_MISMATCH', `${name} has another SHA-256 than pack.json lists`);
        }
        total += info.size;
        if (MAY_COMPRESS[kindOf(name)!]) {
            prepared.push(deflated(name, await bytesOf(content)));
        } else {
            const file = Buffer.isBuffer(content) ? null : content.file;
            prepared.push({ name, method: 0, crc: info.crc, size: info.size, compressed: Buffer.isBuffer(content) ? content : null, file, compressedSize: info.size });
        }
    }
    if (total > MAX_PACK_BYTES) {
        throw new PackProblem('TOO_LARGE', `the pack would have more than ${MAX_PACK_BYTES} bytes`);
    }
    const handle = await open(target, 'w');
    try {
        const central: Buffer[] = [];
        let offset = 0;
        const write = async (b: Buffer): Promise<void> => {
            await handle.write(b);
            offset += b.length;
        };
        for (const entry of prepared) {
            const name = Buffer.from(entry.name, 'utf8');
            const headerOffset = offset;
            const local = Buffer.alloc(30);
            local.writeUInt32LE(0x04034b50, 0);
            local.writeUInt16LE(20, 4);
            local.writeUInt16LE(0x0800, 6);
            local.writeUInt16LE(entry.method, 8);
            local.writeUInt32LE(0x00210000, 10); // 1980-01-01 00:00, a fixed time: readers do not use it
            local.writeUInt32LE(entry.crc, 14);
            local.writeUInt32LE(entry.compressedSize, 18);
            local.writeUInt32LE(entry.size, 22);
            local.writeUInt16LE(name.length, 26);
            local.writeUInt16LE(0, 28);
            await write(local);
            await write(name);
            if (entry.compressed !== null) {
                await write(entry.compressed);
            } else {
                for await (const chunk of createReadStream(entry.file!, { highWaterMark: 1024 * 1024 })) {
                    await write(chunk as Buffer);
                }
            }
            const cd = Buffer.alloc(46);
            cd.writeUInt32LE(0x02014b50, 0);
            cd.writeUInt16LE(20, 4);
            cd.writeUInt16LE(20, 6);
            local.copy(cd, 8, 6, 30); // flags, method, time, CRC-32, sizes, name length, extra length
            cd.writeUInt16LE(0, 32);
            cd.writeUInt32LE(headerOffset, 42);
            central.push(cd, name);
        }
        const cdOffset = offset;
        const cdBytes = Buffer.concat(central);
        await write(cdBytes);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(prepared.length, 8);
        eocd.writeUInt16LE(prepared.length, 10);
        eocd.writeUInt32LE(cdBytes.length, 12);
        eocd.writeUInt32LE(cdOffset, 16);
        await write(eocd);
        await handle.close();
    } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(target, { force: true });
        throw error;
    }
    if ((await stat(target)).size > MAX_PACK_BYTES) {
        await rm(target, { force: true });
        throw new PackProblem('TOO_LARGE', `the pack has more than ${MAX_PACK_BYTES} bytes`);
    }
}

function deflated(name: string, data: Buffer): Prepared {
    const compressed = zlib.deflateRawSync(data);
    return { name, method: 8, crc: crc32(data), size: data.length, compressed, file: null, compressedSize: compressed.length };
}
