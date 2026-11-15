import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { crc32 } from '../util/crc32.js';
import type { RandomAccessSource } from '../util/source.js';
import { MAX_PACK_BYTES, PackProblem } from './format.js';

/**
 * A zip reader for companion packs (and the settings archive inside them) that only accepts what the streaming reader
 * of the app accepts (pack-format-v1.md, sections 2.1 and 4.2; T24):
 *  - the end of central directory record must be at the very end of the file (its comment included). Packages are
 *    zips themselves, so a reader that searches backwards for the record signature (Python's zipfile, the common Node
 *    zip libraries) takes the record of the last package for that of a truncated pack;
 *  - the local entries follow each other from the first byte to the central directory and match it entry by entry;
 *  - no zip64, no encryption, no other disk, only STORED and DEFLATED;
 *  - entry names are decoded from their raw bytes as strict UTF-8 (Python's zipfile on Windows turns a backslash
 *    into `/`; here the name is what the bytes say).
 */

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DESCRIPTOR_SIGNATURE = 0x08074b50;
const EOCD_SIZE = 22;
const TAIL_SIZE = EOCD_SIZE + 0xffff;

export const STORED = 0;
export const DEFLATED = 8;

export interface ZipEntry {
    index: number;
    /** The name decoded as UTF-8, or null when the raw bytes are not UTF-8. */
    name: string | null;
    rawName: Buffer;
    flags: number;
    method: number;
    crc: number;
    compressedSize: number;
    size: number;
    localHeaderOffset: number;
    /** The first byte of the entry's data in the zip (for a STORED entry, its content starts here). */
    dataOffset: number;
}

export interface ZipDirectory {
    size: number;
    entries: ZipEntry[];
    centralDirectoryOffset: number;
    comment: Buffer;
}

function u16(b: Buffer, at: number): number {
    return b.readUInt16LE(at);
}

function u32(b: Buffer, at: number): number {
    return b.readUInt32LE(at);
}

const corrupt = (message: string): PackProblem => new PackProblem('CORRUPT', message);

/** The raw name as strict UTF-8, or null. */
export function decodeName(raw: Buffer): string | null {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
        return null;
    }
}

/**
 * The offset of the end of central directory record that ends the file, or throws TRUNCATED / CORRUPT / NOT_A_ZIP
 * (pack_inspect.check_end_record).
 */
export async function findEndRecord(source: RandomAccessSource): Promise<number> {
    const size = source.size;
    const head = await source.read(0, 4);
    const tailStart = Math.max(size - TAIL_SIZE, 0);
    const tail = await source.read(tailStart, size - tailStart);
    for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
        if (u32(tail, i) === EOCD_SIGNATURE && i + EOCD_SIZE + u16(tail, i + 20) === tail.length) {
            return tailStart + i;
        }
    }
    for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
        if (u32(tail, i) === EOCD_SIGNATURE) {
            const cenSize = u32(tail, i + 12);
            const cenOffset = u32(tail, i + 16);
            // An end record of this zip (its central directory right before it): data was appended.
            if (cenOffset + cenSize === tailStart + i) {
                throw corrupt('data follows the end of central directory record');
            }
        }
    }
    if (head.length === 4 && u32(head, 0) === LOCAL_SIGNATURE) {
        throw new PackProblem('TRUNCATED', 'the pack ends before its end of central directory record');
    }
    throw new PackProblem('NOT_A_ZIP', 'not a zip');
}

/**
 * Reads the central directory and checks it against the local entries. Throws TRUNCATED / CORRUPT / NOT_A_ZIP.
 * [maxSize] is the limit of the whole zip (packs: less than 4 GiB).
 */
export async function readDirectory(source: RandomAccessSource, maxSize = MAX_PACK_BYTES): Promise<ZipDirectory> {
    const eocdOffset = await findEndRecord(source);
    const eocd = await source.read(eocdOffset, EOCD_SIZE);
    const disk = u16(eocd, 4);
    const cdDisk = u16(eocd, 6);
    const diskEntries = u16(eocd, 8);
    const total = u16(eocd, 10);
    const cdSize = u32(eocd, 12);
    const cdOffset = u32(eocd, 16);
    const comment = await source.read(eocdOffset + EOCD_SIZE, u16(eocd, 20));
    if (eocdOffset >= 20) {
        const locator = await source.read(eocdOffset - 20, 4);
        if (u32(locator, 0) === ZIP64_LOCATOR_SIGNATURE) {
            throw corrupt('the pack is a zip64 archive or reaches 4 GiB (section 2.1)');
        }
    }
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || source.size > maxSize) {
        throw corrupt('the pack is a zip64 archive or reaches 4 GiB (section 2.1)');
    }
    if (disk !== 0 || cdDisk !== 0 || diskEntries !== total) {
        throw corrupt('the central directory cannot be read (a zip of several disks)');
    }
    if (cdOffset + cdSize !== eocdOffset) {
        throw corrupt('the central directory cannot be read (it is not right before its end record)');
    }
    const cd = await source.read(cdOffset, cdSize);
    const entries: ZipEntry[] = [];
    let at = 0;
    while (at < cd.length) {
        if (at + 46 > cd.length || u32(cd, at) !== CENTRAL_SIGNATURE) {
            throw corrupt('the central directory cannot be read (bad magic number for central directory)');
        }
        const nameLength = u16(cd, at + 28);
        const extraLength = u16(cd, at + 30);
        const commentLength = u16(cd, at + 32);
        const end = at + 46 + nameLength + extraLength + commentLength;
        if (end > cd.length) {
            throw corrupt('the central directory cannot be read (truncated central directory)');
        }
        const rawName = Buffer.from(cd.subarray(at + 46, at + 46 + nameLength));
        const entry: ZipEntry = {
            index: entries.length,
            name: decodeName(rawName),
            rawName,
            flags: u16(cd, at + 8),
            method: u16(cd, at + 10),
            crc: u32(cd, at + 16),
            compressedSize: u32(cd, at + 20),
            size: u32(cd, at + 24),
            localHeaderOffset: u32(cd, at + 42),
            dataOffset: -1,
        };
        if (entry.compressedSize === 0xffffffff || entry.size === 0xffffffff || entry.localHeaderOffset === 0xffffffff) {
            throw corrupt('the pack is a zip64 archive or reaches 4 GiB (section 2.1)');
        }
        entries.push(entry);
        at = end;
    }
    if (entries.length !== total) {
        throw corrupt(`the end record counts ${total} entries, the central directory has ${entries.length}`);
    }
    // The local entries must follow each other from the first byte to the central directory, as the streaming reader
    // of the app sees them (section 4.2: the counted entries and the position of the central directory match).
    let expected = 0;
    for (const entry of entries) {
        if (entry.localHeaderOffset !== expected) {
            throw corrupt(`the local entry ${describe(entry)} is not where the central directory says (${entry.localHeaderOffset}, expected ${expected})`);
        }
        const local = await source.read(entry.localHeaderOffset, 30);
        if (local.length < 30 || u32(local, 0) !== LOCAL_SIGNATURE) {
            throw corrupt(`bad magic number for the file header of ${describe(entry)}`);
        }
        const nameLength = u16(local, 26);
        const extraLength = u16(local, 28);
        const localName = await source.read(entry.localHeaderOffset + 30, nameLength);
        if (!localName.equals(entry.rawName)) {
            throw corrupt(`file name in directory ${describe(entry)} and header differ`);
        }
        if (entry.flags & 0x0001) {
            throw corrupt(`${describe(entry)} is encrypted`);
        }
        if (entry.method !== STORED && entry.method !== DEFLATED) {
            throw corrupt(`${describe(entry)} uses the unsupported compression method ${entry.method}`);
        }
        if (u16(local, 8) !== entry.method) {
            throw corrupt(`${describe(entry)} has another compression method in its local header`);
        }
        entry.dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
        let next = entry.dataOffset + entry.compressedSize;
        if (entry.flags & 0x0008) {
            // A data descriptor follows the data, with or without its signature.
            const descriptor = await source.read(next, 4);
            next += descriptor.length === 4 && u32(descriptor, 0) === DESCRIPTOR_SIGNATURE ? 16 : 12;
        }
        if (next > cdOffset) {
            throw corrupt(`${describe(entry)} extends into the central directory`);
        }
        expected = next;
    }
    if (expected !== cdOffset) {
        throw corrupt(`${cdOffset - expected} bytes between the last entry and the central directory`);
    }
    return { size: source.size, entries, centralDirectoryOffset: cdOffset, comment };
}

export function describe(entry: ZipEntry): string {
    return entry.name ?? JSON.stringify(entry.rawName.toString('latin1'));
}

/** Thrown by [readEntry] when an entry inflates to more than its limit; the caller picks the error code. */
export class EntryLimitExceeded extends Error {
    constructor(readonly limit: number) {
        super(`more than ${limit} bytes`);
        this.name = 'EntryLimitExceeded';
    }
}

/**
 * Streams the content of [entry] to [onChunk], checking its CRC-32 and size against the central directory.
 * Throws [EntryLimitExceeded] when more than [limit] bytes come out, CORRUPT for damaged data (CRC, deflate data, size)
 * and TRUNCATED when the deflate data ends early.
 */
export async function readEntry(
    source: RandomAccessSource,
    entry: ZipEntry,
    onChunk: (chunk: Buffer) => void | Promise<void>,
    limit = Number.MAX_SAFE_INTEGER,
): Promise<void> {
    let produced = 0;
    let crc = 0;
    const take = async (chunk: Buffer): Promise<void> => {
        produced += chunk.length;
        if (produced > limit) {
            throw new EntryLimitExceeded(limit);
        }
        crc = crc32(chunk, crc);
        await onChunk(chunk);
    };
    async function* compressed(): AsyncGenerator<Buffer> {
        let done = 0;
        while (done < entry.compressedSize) {
            const chunk = await source.read(entry.dataOffset + done, Math.min(1024 * 1024, entry.compressedSize - done));
            if (chunk.length === 0) {
                throw new PackProblem('TRUNCATED', `the pack ends early in ${describe(entry)}`);
            }
            done += chunk.length;
            yield chunk;
        }
    }
    if (entry.method === STORED) {
        if (entry.compressedSize !== entry.size) {
            throw corrupt(`${describe(entry)} is stored with ${entry.compressedSize} bytes but declares ${entry.size}`);
        }
        for await (const chunk of compressed()) {
            await take(chunk);
        }
    } else {
        try {
            await pipeline(Readable.from(compressed()), zlib.createInflateRaw(), async function (inflated: AsyncIterable<Buffer>) {
                for await (const chunk of inflated) {
                    await take(chunk);
                }
            });
        } catch (error) {
            if (error instanceof EntryLimitExceeded || error instanceof PackProblem) {
                throw error;
            }
            const code = (error as { code?: string }).code;
            if (code === 'Z_BUF_ERROR') {
                throw new PackProblem('TRUNCATED', `the pack ends early in ${describe(entry)}: ${(error as Error).message}`);
            }
            if (typeof code === 'string' && code.startsWith('Z_')) {
                throw corrupt(`damaged zip data in ${describe(entry)}: ${(error as Error).message}`);
            }
            throw error;
        }
    }
    if (produced !== entry.size) {
        throw corrupt(`damaged zip data in ${describe(entry)}: ${produced} bytes instead of ${entry.size}`);
    }
    if (crc !== entry.crc) {
        throw corrupt(`damaged zip data in ${describe(entry)}: Bad CRC-32`);
    }
}

/** The content of [entry] in memory (for small entries: pack.json, the settings archive). */
export async function readEntryBytes(source: RandomAccessSource, entry: ZipEntry, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    await readEntry(
        source,
        entry,
        chunk => {
            chunks.push(Buffer.from(chunk));
        },
        limit,
    );
    return Buffer.concat(chunks);
}
