import { spawn } from 'node:child_process';
import { AdbCommandError, AdbNotFoundError } from './errors.js';

export interface AdbRunResult {
    /** The exit status, or null when adb was killed (timeout). */
    code: number | null;
    stdout: Buffer;
    stderr: Buffer;
    timedOut: boolean;
}

export interface AdbRunOptions {
    timeoutMs?: number;
}

/** An adb process whose standard input stays open until [end] (`adb exec-in`, deploy P7.5). */
export interface AdbInputProcess {
    /** Writes bytes to the standard input of adb (resolves when they were handed to the pipe). */
    write(chunk: Uint8Array): Promise<void>;
    /** Closes the standard input; adb then ends the connection. */
    end(): void;
    kill(): void;
    /** The exit status and output, once adb ended. */
    readonly result: Promise<AdbRunResult>;
}

/** Runs adb with arguments. The process runner in production, a recording player in tests. */
export interface AdbRunner {
    run(args: readonly string[], options?: AdbRunOptions): Promise<AdbRunResult>;
    /** Starts adb with a writable standard input (`exec-in`); runners without it cannot write to devices that way. */
    start?(args: readonly string[]): AdbInputProcess;
}

export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Runs the adb executable. Each adb runs in its own process group (detached; still awaited), so that the Ctrl+C of
 * the terminal reaches only autojs6-companion: a cancelled deploy lets the adb step under way finish (P11.3, T51).
 */
export class ProcessRunner implements AdbRunner {
    constructor(readonly executable: string) {}

    run(args: readonly string[], options: AdbRunOptions = {}): Promise<AdbRunResult> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            const child = spawn(this.executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true });
            const stdout: Buffer[] = [];
            const stderr: Buffer[] = [];
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                child.kill();
            }, timeoutMs);
            child.stdout.on('data', (b: Buffer) => stdout.push(b));
            child.stderr.on('data', (b: Buffer) => stderr.push(b));
            child.once('error', (error: NodeJS.ErrnoException) => {
                clearTimeout(timer);
                if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOEXEC') {
                    reject(new AdbNotFoundError([this.executable], this.executable));
                } else {
                    reject(new AdbCommandError(`adb could not be started: ${error.message}`));
                }
            });
            child.once('close', code => {
                clearTimeout(timer);
                resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), timedOut });
            });
        });
    }

    start(args: readonly string[]): AdbInputProcess {
        const child = spawn(this.executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: true });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', (b: Buffer) => stdout.push(b));
        child.stderr.on('data', (b: Buffer) => stderr.push(b));
        // A write after adb ended fails with EPIPE; the result tells what happened.
        child.stdin.on('error', () => undefined);
        const result = new Promise<AdbRunResult>((resolve, reject) => {
            child.once('error', (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOEXEC') {
                    reject(new AdbNotFoundError([this.executable], this.executable));
                } else {
                    reject(new AdbCommandError(`adb could not be started: ${error.message}`));
                }
            });
            child.once('close', code => resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), timedOut: false }));
        });
        return {
            write: chunk =>
                new Promise<void>((resolve, reject) => {
                    if (child.stdin.destroyed || child.exitCode !== null) {
                        reject(new AdbCommandError('adb ended before all bytes were written'));
                        return;
                    }
                    child.stdin.write(chunk, error => (error ? reject(new AdbCommandError(`writing to adb failed: ${error.message}`)) : resolve()));
                }),
            end: () => {
                if (!child.stdin.destroyed) child.stdin.end();
            },
            kill: () => {
                child.kill();
            },
            result,
        };
    }
}
