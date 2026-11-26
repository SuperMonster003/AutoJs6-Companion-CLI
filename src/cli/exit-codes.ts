import { AdbError } from '../adb/errors.js';
import { BuildRefusedError } from '../build/build.js';
import { CancelledError } from '../cancel.js';
import { PackageRefusedError, PackRejectedError } from '../deploy/deploy.js';
import { DownloadError } from '../index-client/download.js';
import { IndexContentError, IndexUnavailableError } from '../index-client/index-client.js';
import { PackProblem } from '../pack/format.js';

/**
 * Exit statuses of autojs6-companion (T25). Stable: scripts and the VSCode extension rely on them.
 *
 * | Status | Meaning |
 * | --- | --- |
 * | 0 | Done; inspect: the structure check passed |
 * | 1 | A check failed: inspect found problems in the pack; deploy or build refused a pack, a package or an input |
 * | 2 | Usage: unknown command or option, missing argument |
 * | 3 | A local file cannot be read or written (the pack, a package) |
 * | 10 | adb not found |
 * | 11 | No device connected |
 * | 12 | The device has not authorized this computer for USB debugging |
 * | 13 | The device is not ready (offline, no USB permission, recovery, bootloader) |
 * | 14 | Device selection: several devices without --serial / --all, or an unknown serial |
 * | 15 | Another adb failure |
 * | 20 | The official index is unreachable or malformed |
 * | 21 | A download failed or does not match the index (size, SHA-256) |
 * | 30 | deploy: the deployment failed on at least one device (the others may be done; see the summary) |
 * | 31 | deploy: no device failed, but items were not done on at least one (a plugin, a permission, files) |
 * | 32 | deploy or build was cancelled (Ctrl+C, or `cancel` on the standard input with --events) and items were left out (since 1.2.0) |
 * | 70 | Internal error (a bug: please report it) |
 */
export const EXIT = {
    OK: 0,
    CHECK_FAILED: 1,
    USAGE: 2,
    FILE: 3,
    ADB_NOT_FOUND: 10,
    NO_DEVICE: 11,
    DEVICE_UNAUTHORIZED: 12,
    DEVICE_NOT_READY: 13,
    DEVICE_SELECTION: 14,
    ADB_FAILED: 15,
    INDEX_UNAVAILABLE: 20,
    DOWNLOAD_FAILED: 21,
    DEPLOY_FAILED: 30,
    DEPLOY_INCOMPLETE: 31,
    CANCELLED: 32,
    INTERNAL: 70,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class UsageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UsageError';
    }
}

/** The exit status for an error that ends a command. */
export function exitCodeOf(error: unknown): ExitCode {
    if (error instanceof UsageError) return EXIT.USAGE;
    if (error instanceof CancelledError) return EXIT.CANCELLED;
    if (error instanceof PackRejectedError || error instanceof PackageRefusedError || error instanceof BuildRefusedError || error instanceof PackProblem) return EXIT.CHECK_FAILED;
    if (error instanceof AdbError) {
        switch (error.code) {
            case 'ADB_NOT_FOUND':
                return EXIT.ADB_NOT_FOUND;
            case 'NO_DEVICE':
                return EXIT.NO_DEVICE;
            case 'DEVICE_UNAUTHORIZED':
                return EXIT.DEVICE_UNAUTHORIZED;
            case 'DEVICE_NOT_READY':
                return EXIT.DEVICE_NOT_READY;
            case 'DEVICE_SELECTION':
                return EXIT.DEVICE_SELECTION;
            default:
                return EXIT.ADB_FAILED;
        }
    }
    if (error instanceof IndexUnavailableError || error instanceof IndexContentError) return EXIT.INDEX_UNAVAILABLE;
    if (error instanceof DownloadError) return EXIT.DOWNLOAD_FAILED;
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return EXIT.FILE;
    return EXIT.INTERNAL;
}
