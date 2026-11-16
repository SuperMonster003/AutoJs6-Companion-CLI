import { readApkSigners, type ApkSigners } from '../apk/signing.js';
import type { RandomAccessSource } from '../util/source.js';
import { AdbCommandError, type AdbError } from './errors.js';
import { locateAdb, type LocateOptions } from './locate.js';
import {
    adbDeviceError,
    contentCallArgs,
    deviceFacts,
    parseContentCall,
    parseDevices,
    parseDumpsysPackage,
    parseGetprop,
    parseInstallOutput,
    parsePackageList,
    parsePmPath,
    parsePushOutput,
    quoteShell,
    selectDevices,
    type AdbDevice,
    type ContentCallExtra,
    type ContentCallResult,
    type DeviceFacts,
    type InstallResult,
    type InstalledPackage,
    type PushResult,
} from './parse.js';
import { ProcessRunner, type AdbInputProcess, type AdbRunner, type AdbRunResult } from './runner.js';

/** Time limits: installing waits for confirmations some systems show (MIUI / HyperOS "Install via USB", ColorOS). */
export const INSTALL_TIMEOUT_MS = 5 * 60_000;
export const PUSH_TIMEOUT_MS = 10 * 60_000;

/**
 * The adb layer of the command line (P7.3): devices, facts of a device, installed packages and their signers,
 * install, push and `content call`. It runs only what it is asked to run on the devices it is given (R10); choosing
 * the devices is [Adb.select].
 */
export class Adb {
    constructor(readonly runner: AdbRunner) {}

    /** Locates adb (--adb, AUTOJS6_COMPANION_ADB, ANDROID_HOME, PATH, default SDK locations). */
    static locate(options: LocateOptions = {}): Adb {
        return new Adb(new ProcessRunner(locateAdb(options).path));
    }

    private async run(args: string[], timeoutMs?: number): Promise<AdbRunResult> {
        return this.runner.run(args, { timeoutMs });
    }

    private static text(result: AdbRunResult): string {
        return result.stdout.toString('utf8') + result.stderr.toString('utf8');
    }

    /** Runs a command on a device, throwing adb's own device errors (unauthorized, offline, gone). */
    private async onDevice(serial: string, args: string[], timeoutMs?: number): Promise<AdbRunResult> {
        const result = await this.run(['-s', serial, ...args], timeoutMs);
        if (result.timedOut) {
            throw new AdbCommandError(`adb ${args[0]} on ${serial} did not finish in time`, Adb.text(result));
        }
        if (result.code !== 0) {
            const error: AdbError | undefined = adbDeviceError(serial, result.stderr.toString('utf8')) ?? adbDeviceError(serial, result.stdout.toString('utf8'));
            if (error) throw error;
        }
        return result;
    }

    /** `adb shell <args>` (arguments are quoted for the device's shell); throws when it fails. */
    async shell(serial: string, args: string[], timeoutMs?: number): Promise<string> {
        const result = await this.onDevice(serial, ['shell', ...args.map(quoteShell)], timeoutMs);
        if (result.code !== 0 && result.code !== null) {
            throw new AdbCommandError(`adb shell ${args[0]} on ${serial} exited with ${result.code}`, Adb.text(result));
        }
        return result.stdout.toString('utf8');
    }

    /**
     * `adb shell <command line>` given as one string for the device's shell (redirections, pipes), with its exit status
     * and output (stdout and stderr) instead of throwing on a non-zero status. adb's own device errors still throw.
     */
    async shellLine(serial: string, commandLine: string, timeoutMs?: number): Promise<{ code: number | null; output: string }> {
        const result = await this.onDevice(serial, ['shell', commandLine], timeoutMs);
        if (result.timedOut) {
            throw new AdbCommandError(`adb shell on ${serial} did not finish in time`, Adb.text(result));
        }
        return { code: result.code, output: Adb.text(result).replace(/\r\n/g, '\n') };
    }

    /** `adb shell <args>` (quoted) with its exit status and output, not throwing on a non-zero status. */
    async shellStatus(serial: string, args: string[], timeoutMs?: number): Promise<{ code: number | null; output: string }> {
        return this.shellLine(serial, args.map(quoteShell).join(' '), timeoutMs);
    }

    /**
     * `adb -s <serial> exec-in <command line>`: the command reads what is written to the standard input of the
     * returned process. adb ends the connection when that input is closed, and adbd then ends the command, so callers
     * keep it open until the device confirms the bytes arrived (contract section 4).
     */
    execIn(serial: string, commandLine: string): AdbInputProcess {
        if (!this.runner.start) {
            throw new AdbCommandError('this adb runner cannot write to a device (exec-in)');
        }
        return this.runner.start(['-s', serial, 'exec-in', commandLine]);
    }

    /** Whether the content tool of the device has the write command (its usage text names `content write`). */
    async contentHasWrite(serial: string): Promise<boolean> {
        const { output } = await this.shellLine(serial, 'content 2>&1');
        return /\bcontent write\b/.test(output);
    }

    async version(): Promise<string> {
        const result = await this.run(['version']);
        const m = /Android Debug Bridge version (\S+)/.exec(Adb.text(result));
        if (result.code !== 0 || !m) {
            throw new AdbCommandError('adb version failed', Adb.text(result));
        }
        return m[1];
    }

    async devices(): Promise<AdbDevice[]> {
        const result = await this.run(['devices', '-l']);
        if (result.code !== 0) {
            throw adbDeviceError('', Adb.text(result)) ?? new AdbCommandError('adb devices failed', Adb.text(result));
        }
        return parseDevices(result.stdout.toString('utf8'));
    }

    /** The devices to work on: [serials], every ready device with [all], or the only device (R10). */
    async select(options: { serials?: string[]; all?: boolean } = {}): Promise<AdbDevice[]> {
        return selectDevices(await this.devices(), options);
    }

    async facts(serial: string): Promise<DeviceFacts> {
        return deviceFacts(serial, parseGetprop(await this.shell(serial, ['getprop'])));
    }

    /**
     * Installed packages and versions: all of them, or those of [names]. Uses `pm list packages --show-versioncode`
     * and, where it gives no version (API 27 and older), `dumpsys package <name>`.
     */
    async installedPackages(serial: string, names?: readonly string[]): Promise<Map<string, InstalledPackage>> {
        const listed = parsePackageList(await this.shell(serial, ['pm', 'list', 'packages', '--show-versioncode']).catch(() => ''));
        const all = listed.size > 0 ? listed : parsePackageList(await this.shell(serial, ['pm', 'list', 'packages']));
        const result = new Map<string, InstalledPackage>();
        for (const [name, info] of all) {
            if (names && !names.includes(name)) continue;
            if (info.versionCode === null) {
                const dumped = parseDumpsysPackage(name, await this.shell(serial, ['dumpsys', 'package', name]));
                result.set(name, dumped ?? info);
            } else {
                result.set(name, info);
            }
        }
        return result;
    }

    /**
     * Whether the installed [packageName] declares a provider of [authority], read with `dumpsys package` (the
     * authorities are listed as `[authority]:` on API 24 - 35, P8.1); null when dumpsys tells nothing of the package.
     */
    async declaresProvider(serial: string, packageName: string, authority: string): Promise<boolean | null> {
        const out = await this.shell(serial, ['dumpsys', 'package', packageName]).catch(() => '');
        if (!out.includes(`Package [${packageName}]`)) return null;
        return out.includes(`[${authority}]`);
    }

    /** The APK paths of an installed package (base.apk first), empty when it is not installed. */
    async packagePaths(serial: string, packageName: string): Promise<string[]> {
        const result = await this.onDevice(serial, ['shell', 'pm', 'path', quoteShell(packageName)]);
        return parsePmPath(result.stdout.toString('utf8'));
    }

    /** A file on the device read in ranges (`tail -c +N | head -c M`, toybox since Android 6), for APK signatures. */
    async remoteFile(serial: string, path: string): Promise<RandomAccessSource> {
        const size = Number.parseInt((await this.shell(serial, ['stat', '-c', '%s', path])).trim(), 10);
        if (!Number.isFinite(size)) {
            throw new AdbCommandError(`cannot read the size of ${path} on ${serial}`);
        }
        const read = async (position: number, length: number): Promise<Buffer> => {
            const wanted = Math.max(0, Math.min(length, size - position));
            if (wanted === 0) return Buffer.alloc(0);
            const command = `tail -c +${position + 1} ${quoteShell(path)} | head -c ${wanted}`;
            const result = await this.onDevice(serial, ['exec-out', command]);
            return result.stdout.subarray(0, wanted);
        };
        return { size, read, close: async () => undefined };
    }

    /** The signers of an installed package (from its base.apk on the device), or null when it is not installed. */
    async installedSigners(serial: string, packageName: string): Promise<ApkSigners | null> {
        const [base] = await this.packagePaths(serial, packageName);
        if (!base) return null;
        return readApkSigners(await this.remoteFile(serial, base));
    }

    /** `adb install -r <apk>` for the current user; never -d (no downgrade, R7). */
    async install(serial: string, apk: string, timeoutMs = INSTALL_TIMEOUT_MS): Promise<InstallResult> {
        const result = await this.onDevice(serial, ['install', '-r', '--user', 'current', apk], timeoutMs).catch(error => {
            if (error instanceof AdbCommandError && /did not finish in time/.test(error.message)) {
                return null;
            }
            throw error;
        });
        if (result === null) {
            return {
                ok: false,
                code: 'TIMEOUT',
                message: `no answer from the device in ${Math.round(timeoutMs / 1000)} s`,
                hint: 'The device may be waiting for a confirmation (MIUI / HyperOS "Install via USB", ColorOS): confirm it and run again.',
            };
        }
        return parseInstallOutput(Adb.text(result), result.code);
    }

    async push(serial: string, local: string, remote: string, timeoutMs = PUSH_TIMEOUT_MS): Promise<PushResult> {
        const result = await this.onDevice(serial, ['push', local, remote], timeoutMs);
        return parsePushOutput(Adb.text(result), result.code);
    }

    /** `adb shell content call --uri content://<authority> --method <method> [--arg] [--extra]` (T13, appendix G). */
    async contentCall(serial: string, authority: string, method: string, arg?: string, extras: ContentCallExtra[] = []): Promise<ContentCallResult> {
        const result = await this.onDevice(serial, ['shell', ...contentCallArgs(authority, method, arg, extras)]);
        return parseContentCall(Adb.text(result));
    }
}
