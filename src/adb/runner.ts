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

/** Runs adb with arguments. The process runner in production, a recording player in tests. */
export interface AdbRunner {
    run(args: readonly string[], options?: AdbRunOptions): Promise<AdbRunResult>;
}

export const DEFAULT_TIMEOUT_MS = 60_000;

export class ProcessRunner implements AdbRunner {
    constructor(readonly executable: string) {}

    run(args: readonly string[], options: AdbRunOptions = {}): Promise<AdbRunResult> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            const child = spawn(this.executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
}
