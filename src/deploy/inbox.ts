import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Adb } from '../adb/adb.js';
import { AdbCommandError } from '../adb/errors.js';
import { quoteShell } from '../adb/parse.js';
import type { EntryClient, InfoAnswer } from './entry.js';

/**
 * Files into the inbox of AutoJs6 (contract section 4, T13, Q26 A): where the content tool of the device has `write`
 * (Android 11 and later), through the provider into the private inbox; else into the inbox in shared storage, which
 * `info` creates first, with `adb push` (Android 10 and older; Android 11 refuses adb there). `adb exec-in` ends the
 * connection once the bytes left the computer and adbd then ends the command, so the command reads exactly the size
 * with `head -c` and the connection stays open until `info` lists the whole file (the host lists a file only once it
 * is complete).
 */

export type InboxRoute = 'write' | 'push';

/** Inbox file names: 1 - 128 characters, letters, digits, `.`, `_`, `-`, the first a letter or digit (contract 4). */
export const INBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface InboxWriteOptions {
    /** How long to wait for the file to be listed: 30 s plus 1 s per MB by default. */
    timeoutMs?: number;
    pollMs?: number;
    delay?: (ms: number) => Promise<void>;
    now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function inboxRoute(adb: Adb, serial: string): Promise<InboxRoute> {
    return (await adb.contentHasWrite(serial)) ? 'write' : 'push';
}

/**
 * Writes [data] (a local file, or bytes in memory such as the password) as [name] into the inbox by [route] and
 * returns when `info` lists it whole. On the write route bytes in memory go straight to the device; on the push route
 * (Android 10 and older, where `adb exec-in` delivers no input: found on API 24 in P7.7) they go through a file of a
 * private temporary directory that is overwritten and deleted right after `adb push` (D9).
 */
export async function writeInbox(
    adb: Adb,
    entry: EntryClient,
    route: InboxRoute,
    info: InfoAnswer,
    name: string,
    data: { file: string; size: number } | Buffer,
    options: InboxWriteOptions = {},
): Promise<void> {
    if (!INBOX_NAME.test(name) || name.includes('..')) throw new Error(`not an inbox file name: ${name}`);
    const serial = entry.serial;
    const size = Buffer.isBuffer(data) ? data.length : data.size;
    const delay = options.delay ?? sleep;
    const now = options.now ?? Date.now;
    const deadline = (): number => now() + (options.timeoutMs ?? 30_000 + Math.ceil(size / 1_000_000) * 1000);
    if (route === 'push') {
        if (!info.inbox) {
            throw new AdbCommandError(`AutoJs6 on ${serial} has no inbox in shared storage and the device cannot write through the provider`);
        }
        let temp: string | null = null;
        let file: string;
        if (Buffer.isBuffer(data)) {
            temp = await mkdtemp(path.join(tmpdir(), 'autojs6-companion-in-'));
            file = path.join(temp, name);
            await writeFile(file, data, { mode: 0o600 });
        } else {
            file = data.file;
        }
        try {
            const pushed = await adb.push(serial, file, `${info.inbox}/${name}`);
            if (!pushed.ok) throw new AdbCommandError(`adb push to the inbox of ${serial} failed: ${pushed.message}`);
        } finally {
            if (temp) {
                await writeFile(file, Buffer.alloc(size)).catch(() => undefined);
                await rm(temp, { recursive: true, force: true });
            }
        }
        await waitListed(entry, name, route, size, deadline(), options.pollMs ?? 300, delay, now, () => null);
        return;
    }
    const process = adb.execIn(serial, `head -c ${size} | content write --uri ${quoteShell(`${info.inboxUri}${name}`)}`);
    let ended: { code: number | null } | null = null;
    void process.result.then(
        r => (ended = { code: r.code }),
        () => (ended = { code: -1 }),
    );
    try {
        if (Buffer.isBuffer(data)) {
            await process.write(data);
        } else {
            for await (const chunk of createReadStream(data.file, { highWaterMark: 1024 * 1024 })) {
                await process.write(chunk as Buffer);
            }
        }
        await waitListed(entry, name, route, size, deadline(), options.pollMs ?? 300, delay, now, () => ended);
    } finally {
        process.end();
        let timer: NodeJS.Timeout | undefined;
        const finished = await Promise.race([
            process.result.then(
                () => true,
                () => true,
            ),
            new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), 30_000);
            }),
        ]);
        clearTimeout(timer);
        if (!finished) process.kill();
    }
}

async function waitListed(
    entry: EntryClient,
    name: string,
    route: InboxRoute,
    size: number,
    deadline: number,
    pollMs: number,
    delay: (ms: number) => Promise<void>,
    now: () => number,
    ended: () => { code: number | null } | null,
): Promise<void> {
    while (true) {
        const info = await entry.info();
        const file = info.inboxFiles?.find(f => f.name === name && f.route === route);
        const listedSize = file ? file.size : null;
        if (listedSize === size) return;
        const end = ended();
        if (end && end.code !== 0) {
            throw new AdbCommandError(`writing ${name} into the inbox of ${entry.serial} failed (adb exited with ${end.code})`);
        }
        if (now() >= deadline) {
            throw new AdbCommandError(
                `${name} did not arrive whole in the inbox of ${entry.serial} (${listedSize === null ? 'not listed' : `${listedSize} of ${size} bytes`})`,
                '',
                'Keep the device connected and unlocked, and run deploy again.',
            );
        }
        await delay(pollMs);
    }
}
