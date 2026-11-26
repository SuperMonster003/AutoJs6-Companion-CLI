import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { failureKind, type DownloadTarget, type FetchLike } from './index-client.js';

/**
 * Downloads of packages into the package store of the cache (P7.6), with the rules of PluginPackageFetcher of the
 * app (plugin-center P1):
 *  - a package whose SHA-256 is wanted is kept as `packages/<sha256>.apk` and reused after its SHA-256 is computed
 *    again; it is never trusted by name alone;
 *  - a download writes `<sha256>.apk.part` and continues it with `Range: bytes=N-` and `If-Range`. Release assets of
 *    GitHub ignore If-Range, so a 206 is appended only when its Content-Range starts at N with the expected total and
 *    its ETag (or Last-Modified) is the one stored with the part; otherwise it starts over. A 200 starts over, a 416
 *    drops the part. A part without a validator is not continued;
 *  - a resumed package of the wrong size or SHA-256 is deleted and downloaded whole once, and only once;
 *  - network failures, HTTP 408 / 429 and 5xx are retried after 2 s and 5 s, each retry continuing the part.
 */

export class DownloadError extends Error {
    constructor(message: string, readonly url: string, readonly retryable: boolean, readonly status?: number) {
        super(message);
        this.name = 'DownloadError';
    }
}

/** The downloaded file has another size or SHA-256 than the index says (exit status 21). */
export class IntegrityError extends DownloadError {
    constructor(message: string, url: string) {
        super(message, url, false);
        this.name = 'IntegrityError';
    }
}

export interface DownloadOptions {
    fetch?: FetchLike;
    userAgent?: string;
    /** Waits before each automatic retry (default 2 s, 5 s). */
    retryDelaysMs?: readonly number[];
    onProgress?: (downloaded: number, total: number) => void;
    /** Before each retry. */
    onRetry?: (retry: number, delayMs: number, error: DownloadError) => void;
    signal?: AbortSignal;
}

export interface DownloadResult {
    path: string;
    /** The package was in the store already (and its SHA-256 checked again). */
    reused: boolean;
    /** The download continued a part left by an earlier attempt. */
    resumed: boolean;
}

interface PartMeta {
    url: string;
    total: number;
    etag: string | null;
    lastModified: string | null;
}

export function storePath(cacheDir: string, sha256: string): string {
    return path.join(cacheDir, 'packages', `${sha256}.apk`);
}

async function fileSha256(file: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
        hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
}

async function sizeOf(file: string): Promise<number | null> {
    try {
        return (await stat(file)).size;
    } catch {
        return null;
    }
}

function parseContentRange(value: string | null): { first: number; last: number; total: number | null } | null {
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((value ?? '').trim());
    return m ? { first: Number(m[1]), last: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) } : null;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
        });
    });

/**
 * Removes what a stopped download of [sha256] left in the package store (the part and its metadata; downloadPackage
 * keeps them to continue later). deploy and build call it when the caller cancelled (P11.3, since 1.2.0): a
 * cancelled download leaves no file behind.
 */
export async function removePartial(cacheDir: string, sha256: string): Promise<void> {
    const part = `${storePath(cacheDir, sha256)}.part`;
    await rm(part, { force: true });
    await rm(`${part}.json`, { force: true });
}

/** Downloads [target] into the package store of [cacheDir] (or reuses it there). */
export async function downloadPackage(cacheDir: string, target: Pick<DownloadTarget, 'url' | 'sha256' | 'sizeBytes'>, options: DownloadOptions = {}): Promise<DownloadResult> {
    const final = storePath(cacheDir, target.sha256);
    const part = `${final}.part`;
    const metaFile = `${part}.json`;
    await mkdir(path.dirname(final), { recursive: true });
    if ((await sizeOf(final)) !== null) {
        if ((await sizeOf(final)) === target.sizeBytes && (await fileSha256(final)) === target.sha256) {
            return { path: final, reused: true, resumed: false };
        }
        await rm(final, { force: true });
    }
    const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
    const delays = options.retryDelaysMs ?? [2000, 5000];
    let wholeAgain = false;
    let resumedAny = false;
    for (let retry = 0; ; retry++) {
        try {
            const resumed = await attempt();
            resumedAny ||= resumed;
            const size = await sizeOf(part);
            const sha = size === target.sizeBytes ? await fileSha256(part) : null;
            if (sha === target.sha256) {
                await rename(part, final);
                await rm(metaFile, { force: true });
                return { path: final, reused: false, resumed: resumedAny };
            }
            await rm(part, { force: true });
            await rm(metaFile, { force: true });
            const what = size !== target.sizeBytes ? `${size} bytes instead of ${target.sizeBytes}` : 'another SHA-256';
            if (resumed && !wholeAgain) {
                // A resumed package that does not check out is downloaded whole once (PluginPackageFetcher).
                wholeAgain = true;
                retry--;
                continue;
            }
            throw new IntegrityError(`${target.url} gave ${what} than the index lists`, target.url);
        } catch (error) {
            const failure =
                error instanceof DownloadError
                    ? error
                    : (error as { name?: string }).name === 'AbortError' && options.signal?.aborted
                      ? null
                      : new DownloadError(`${failureKind(error)}: ${(error as Error).message}`, target.url, true);
            if (failure === null || !failure.retryable || retry >= delays.length) {
                throw failure ?? error;
            }
            options.onRetry?.(retry + 1, delays[retry], failure);
            await sleep(delays[retry], options.signal);
        }
    }

    /** One attempt; returns whether it continued an existing part. */
    async function attempt(): Promise<boolean> {
        let meta: PartMeta | null;
        try {
            meta = JSON.parse(await readFile(metaFile, 'utf8')) as PartMeta;
        } catch {
            meta = null;
        }
        let offset = (await sizeOf(part)) ?? 0;
        const validator = meta?.etag ?? meta?.lastModified ?? null;
        if (!meta || meta.url !== target.url || meta.total !== target.sizeBytes || validator === null || offset >= target.sizeBytes) {
            offset = 0;
        }
        for (let exchange = 0; exchange < 2; exchange++) {
            const headers: Record<string, string> = { 'User-Agent': options.userAgent ?? 'autojs6-companion', Accept: 'application/octet-stream' };
            if (offset > 0) {
                headers.Range = `bytes=${offset}-`;
                headers['If-Range'] = validator!;
            }
            const response = await fetchImpl(target.url, { headers, redirect: 'follow', signal: options.signal });
            const etag = response.headers.get('ETag');
            const lastModified = response.headers.get('Last-Modified');
            if (response.status === 416) {
                await response.body?.cancel().catch(() => undefined);
                await rm(part, { force: true });
                if (offset === 0 || exchange > 0) {
                    throw new DownloadError(`HTTP 416 from ${target.url}`, target.url, false, 416);
                }
                offset = 0;
                continue;
            }
            let append = false;
            if (response.status === 206 && offset > 0) {
                const range = parseContentRange(response.headers.get('Content-Range'));
                const sameValidator = meta?.etag ? etag === meta.etag : lastModified === meta?.lastModified;
                if (range && range.first === offset && range.total === target.sizeBytes && range.last === target.sizeBytes - 1 && sameValidator) {
                    append = true;
                } else {
                    // GitHub ignores If-Range: a part of another file must not be continued.
                    await response.body?.cancel().catch(() => undefined);
                    offset = 0;
                    continue;
                }
            } else if (response.status !== 200) {
                await response.body?.cancel().catch(() => undefined);
                const status = response.status;
                throw new DownloadError(`HTTP ${status} from ${target.url}`, target.url, status === 408 || status === 429 || status >= 500, status);
            }
            if (!append) {
                await writeFile(metaFile, JSON.stringify({ url: target.url, total: target.sizeBytes, etag, lastModified } satisfies PartMeta), 'utf8');
            }
            const handle = await open(part, append ? 'a' : 'w');
            let written = append ? offset : 0;
            try {
                if (!response.body) {
                    throw new DownloadError(`no body from ${target.url}`, target.url, true);
                }
                for await (const chunk of response.body) {
                    const b = chunk as Uint8Array;
                    written += b.length;
                    if (written > target.sizeBytes) {
                        throw new IntegrityError(`${target.url} sends more than the ${target.sizeBytes} bytes the index lists`, target.url);
                    }
                    await handle.write(b);
                    options.onProgress?.(written, target.sizeBytes);
                }
            } catch (error) {
                if (error instanceof IntegrityError) {
                    await handle.close();
                    await rm(part, { force: true });
                    await rm(metaFile, { force: true });
                    throw error;
                }
                if (options.signal?.aborted) {
                    // Cancelled: the part stays for a later call to continue.
                    throw error;
                }
                throw error instanceof DownloadError ? error : new DownloadError(`${failureKind(error)}: ${(error as Error).message}`, target.url, true);
            } finally {
                await handle.close().catch(() => undefined);
            }
            return append;
        }
        throw new DownloadError(`${target.url} could not be continued or restarted`, target.url, true);
    }
}
