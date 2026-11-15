import { createHash } from 'node:crypto';
import { OFFICIAL_SIGNERS } from '../pack/format.js';
import type { RandomAccessSource } from '../util/source.js';

/**
 * The signer certificates of an APK from its APK Signing Block (APK Signature Scheme v2 / v3), for the admission rule
 * T6: a package is official when a signer certificate's SHA-256 is an official one (PluginTrustManager of the app,
 * which compares `signingInfo.apkContentsSigners`, i.e. the v3 signer when there is one). The signatures themselves
 * are not verified here: Android verifies them when it installs the package. An APK without a v2 / v3 block (v1 only,
 * or unsigned) cannot be checked on the PC and is refused (T6).
 */

export const V2_BLOCK_ID = 0x7109871a;
export const V3_BLOCK_ID = 0xf05368c0;
export const V31_BLOCK_ID = 0x1b93ad61;
const MAGIC = Buffer.from('APK Sig Block 42', 'ascii');
const EOCD_SIGNATURE = 0x06054b50;
const EOCD_SIZE = 22;
const MAX_BLOCK_BYTES = 64 * 1024 * 1024;

export class ApkFormatError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ApkFormatError';
    }
}

export interface ApkSigner {
    /** SHA-256 of each certificate of the signer, the signer's own certificate first. */
    certificates: string[];
    /** The SDK range of a v3 signer. */
    minSdk?: number;
    maxSdk?: number;
}

export interface ApkSigners {
    /** The scheme Android takes the signers from: v3 when the APK has a v3 block, else v2, else none. */
    scheme: 'v3' | 'v2' | null;
    v2: ApkSigner[] | null;
    v3: ApkSigner[] | null;
    /** The certificate (SHA-256) of each signer of [scheme]. */
    signerSha256: string[];
}

export type SignatureStatus = 'official' | 'unofficial' | 'unverifiable';

export interface SignatureVerdict {
    status: SignatureStatus;
    scheme: 'v3' | 'v2' | null;
    signerSha256: string[];
    /** Why the package cannot be checked (status unverifiable). */
    reason?: string;
}

class Reader {
    constructor(private readonly buffer: Buffer, private pos: number, private readonly end: number) {}

    get remaining(): number {
        return this.end - this.pos;
    }

    u32(): number {
        if (this.remaining < 4) throw new ApkFormatError('a length runs past its block');
        const v = this.buffer.readUInt32LE(this.pos);
        this.pos += 4;
        return v;
    }

    /** A uint32 length-prefixed part as a reader of its own. */
    prefixed(): Reader {
        const length = this.u32();
        if (length > this.remaining) throw new ApkFormatError('a length-prefixed part runs past its block');
        const part = new Reader(this.buffer, this.pos, this.pos + length);
        this.pos += length;
        return part;
    }

    bytes(): Buffer {
        return this.buffer.subarray(this.pos, this.end);
    }
}

function sha256(data: Buffer): string {
    return createHash('sha256').update(data).digest('hex');
}

function parseSigners(value: Buffer, v3: boolean): ApkSigner[] {
    const sequence = new Reader(value, 0, value.length).prefixed();
    const signers: ApkSigner[] = [];
    while (sequence.remaining > 0) {
        const signer = sequence.prefixed();
        const signedData = signer.prefixed();
        signedData.prefixed(); // digests
        const certificates = signedData.prefixed();
        const certs: string[] = [];
        while (certificates.remaining > 0) {
            certs.push(sha256(certificates.prefixed().bytes()));
        }
        if (certs.length === 0) {
            throw new ApkFormatError('a signer without certificates');
        }
        const result: ApkSigner = { certificates: certs };
        if (v3) {
            signedData.u32(); // minSdk of the signed data
            signedData.u32(); // maxSdk of the signed data
            result.minSdk = signer.u32();
            result.maxSdk = signer.u32();
        }
        signers.push(result);
    }
    if (signers.length === 0) {
        throw new ApkFormatError('a signature scheme block without signers');
    }
    return signers;
}

/** The offset of the central directory of an APK whose end record ends the file (as apksigner requires). */
async function centralDirectoryOffset(source: RandomAccessSource): Promise<number> {
    const tailStart = Math.max(0, source.size - (EOCD_SIZE + 0xffff));
    const tail = await source.read(tailStart, source.size - tailStart);
    for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
        if (tail.readUInt32LE(i) === EOCD_SIGNATURE && i + EOCD_SIZE + tail.readUInt16LE(i + 20) === tail.length) {
            const cdSize = tail.readUInt32LE(i + 12);
            const cdOffset = tail.readUInt32LE(i + 16);
            if (cdOffset + cdSize !== tailStart + i) {
                throw new ApkFormatError('the central directory of the APK is not right before its end record');
            }
            return cdOffset;
        }
    }
    throw new ApkFormatError('not a zip: no end of central directory record at the end of the APK');
}

/** Reads the signers of an APK. Throws [ApkFormatError] when the APK or its signing block is malformed. */
export async function readApkSigners(source: RandomAccessSource): Promise<ApkSigners> {
    const cdOffset = await centralDirectoryOffset(source);
    const none: ApkSigners = { scheme: null, v2: null, v3: null, signerSha256: [] };
    if (cdOffset < 32) {
        return none;
    }
    const footer = await source.read(cdOffset - 24, 24);
    if (!footer.subarray(8, 24).equals(MAGIC)) {
        return none;
    }
    const sizeInFooter = footer.readBigUInt64LE(0);
    if (sizeInFooter < 24n || sizeInFooter > BigInt(MAX_BLOCK_BYTES) || sizeInFooter + 8n > BigInt(cdOffset)) {
        throw new ApkFormatError(`the APK Signing Block has an impossible size (${sizeInFooter})`);
    }
    const start = cdOffset - Number(sizeInFooter) - 8;
    const block = await source.read(start, cdOffset - start);
    if (block.readBigUInt64LE(0) !== sizeInFooter) {
        throw new ApkFormatError('the two sizes of the APK Signing Block differ');
    }
    let v2: ApkSigner[] | null = null;
    let v3: ApkSigner[] | null = null;
    let pos = 8;
    const end = block.length - 24;
    while (pos < end) {
        if (end - pos < 8) throw new ApkFormatError('a pair of the APK Signing Block is cut');
        const length = block.readBigUInt64LE(pos);
        pos += 8;
        if (length < 4n || length > BigInt(end - pos)) throw new ApkFormatError('a pair of the APK Signing Block runs past it');
        const id = block.readUInt32LE(pos);
        const value = block.subarray(pos + 4, pos + Number(length));
        pos += Number(length);
        if (id === V2_BLOCK_ID) {
            v2 = parseSigners(value, false);
        } else if (id === V3_BLOCK_ID) {
            v3 = parseSigners(value, true);
        }
    }
    const counted = v3 ?? v2;
    return {
        scheme: v3 ? 'v3' : v2 ? 'v2' : null,
        v2,
        v3,
        signerSha256: counted ? [...new Set(counted.map(s => s.certificates[0]))] : [],
    };
}

/** T6: official when a signer certificate is official (as PluginTrustManager.isOfficial: any of them). */
export async function checkApkSignature(source: RandomAccessSource, official: ReadonlySet<string> = OFFICIAL_SIGNERS): Promise<SignatureVerdict> {
    let signers: ApkSigners;
    try {
        signers = await readApkSigners(source);
    } catch (error) {
        if (error instanceof ApkFormatError) {
            return { status: 'unverifiable', scheme: null, signerSha256: [], reason: error.message };
        }
        throw error;
    }
    if (signers.scheme === null) {
        return { status: 'unverifiable', scheme: null, signerSha256: [], reason: 'no APK Signature Scheme v2 / v3 block' };
    }
    return {
        status: signers.signerSha256.some(d => official.has(d)) ? 'official' : 'unofficial',
        scheme: signers.scheme,
        signerSha256: signers.signerSha256,
    };
}
