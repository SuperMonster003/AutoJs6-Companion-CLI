import {
    AdbCommandError,
    DeviceNotReadyError,
    DeviceSelectionError,
    DeviceUnauthorizedError,
    NoDeviceError,
    type AdbError,
} from './errors.js';

/** Pure parsers of adb output, tested with recorded output (test/fixtures/adb/). */

export interface AdbDevice {
    serial: string;
    /** device, unauthorized, offline, no permissions (...), recovery, sideload, bootloader, authorizing, connecting ... */
    state: string;
    model?: string;
    product?: string;
    device?: string;
    transportId?: string;
}

/** `adb devices -l`. Lines of the daemon ("* daemon started successfully") are skipped. */
export function parseDevices(output: string): AdbDevice[] {
    const devices: AdbDevice[] = [];
    for (const raw of output.split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (!line || line.startsWith('*') || line.startsWith('List of devices')) {
            continue;
        }
        const m = /^(\S+)\s+(.*)$/.exec(line);
        if (!m) {
            continue;
        }
        const serial = m[1];
        let rest = m[2].trim();
        let state: string;
        const noPermissions = /^no permissions(?: \([^)]*\))?(?:; see \[[^\]]*\])?/.exec(rest);
        if (noPermissions) {
            state = noPermissions[0];
            rest = rest.slice(state.length).trim();
        } else {
            const space = rest.search(/\s/);
            state = space < 0 ? rest : rest.slice(0, space);
            rest = space < 0 ? '' : rest.slice(space).trim();
        }
        const device: AdbDevice = { serial, state };
        for (const token of rest.split(/\s+/)) {
            const colon = token.indexOf(':');
            if (colon <= 0) continue;
            const key = token.slice(0, colon);
            const value = token.slice(colon + 1);
            if (key === 'model') device.model = value;
            else if (key === 'product') device.product = value;
            else if (key === 'device') device.device = value;
            else if (key === 'transport_id') device.transportId = value;
        }
        devices.push(device);
    }
    return devices;
}

/** The error of a device that is not in the state "device", else undefined. */
export function stateError(device: AdbDevice): AdbError | undefined {
    if (device.state === 'device') return undefined;
    if (device.state === 'unauthorized' || device.state === 'authorizing') return new DeviceUnauthorizedError(device.serial);
    return new DeviceNotReadyError(device.serial, device.state);
}

/**
 * The devices to work on (R10): the given serials, all ready devices with [all], or the only device. Several devices
 * without a choice is an error, never all of them. Unauthorized or offline chosen devices are errors.
 */
export function selectDevices(devices: AdbDevice[], options: { serials?: string[]; all?: boolean } = {}): AdbDevice[] {
    const serials = options.serials ?? [];
    if (serials.length > 0) {
        return serials.map(serial => {
            const device = devices.find(d => d.serial === serial);
            if (!device) {
                throw new DeviceSelectionError(
                    `device ${serial} is not connected`,
                    devices.length > 0 ? `Connected: ${devices.map(d => d.serial).join(', ')}.` : 'No device is connected.',
                    devices.map(d => d.serial),
                );
            }
            const error = stateError(device);
            if (error) throw error;
            return device;
        });
    }
    if (devices.length === 0) {
        throw new NoDeviceError();
    }
    if (options.all) {
        const ready = devices.filter(d => d.state === 'device');
        if (ready.length === 0) {
            throw stateError(devices[0])!;
        }
        return ready;
    }
    if (devices.length > 1) {
        throw new DeviceSelectionError(
            `${devices.length} devices are connected`,
            `Choose with --serial <serial> (it can be given more than once) or pass --all: ${devices.map(d => `${d.serial} (${d.state})`).join(', ')}.`,
            devices.map(d => d.serial),
        );
    }
    const error = stateError(devices[0]);
    if (error) throw error;
    return devices;
}

/**
 * The error adb itself prints for a command run on a device (`adb -s X ...`), or undefined when the output is not one.
 * Texts of adb 1.0.41 (platform-tools 30 to 37); older ones begin with "error:" instead of "adb:".
 */
export function adbDeviceError(serial: string, output: string): AdbError | undefined {
    const text = output.trim();
    if (/^(?:adb|error): device unauthorized/m.test(text)) return new DeviceUnauthorizedError(serial);
    if (/^(?:adb|error): device offline/m.test(text)) return new DeviceNotReadyError(serial, 'offline');
    if (/^(?:adb|error): device (?:'[^']*' )?not found/m.test(text)) {
        return new DeviceSelectionError(`device ${serial} is not connected`, 'Reconnect it, or check the serial with adb devices.');
    }
    if (/^(?:adb|error): (?:no devices\/emulators found|no devices found)/m.test(text)) return new NoDeviceError();
    if (/^(?:adb|error): insufficient permissions for device/m.test(text)) return new DeviceNotReadyError(serial, 'no permissions');
    if (/cannot connect to daemon|failed to start daemon|could not install \*smartsocket\* listener/.test(text)) {
        return new AdbCommandError('the adb server could not be started', text, 'Run adb kill-server, then try again; check that no other adb version holds port 5037.');
    }
    return undefined;
}

/** `adb shell getprop`: `[key]: [value]` lines (a value spanning lines keeps its first line). */
export function parseGetprop(output: string): Map<string, string> {
    const props = new Map<string, string>();
    for (const line of output.split(/\r?\n/)) {
        const m = /^\[([^\]]+)\]: \[(.*)\]\s*$/.exec(line) ?? /^\[([^\]]+)\]: \[(.*)$/.exec(line);
        if (m) props.set(m[1], m[2]);
    }
    return props;
}

export type RomFamily = 'hyperos' | 'miui' | 'coloros' | 'oxygenos' | 'originos' | 'funtouchos' | 'oneui' | 'emui' | 'magicos' | 'other';

export interface DeviceFacts {
    serial: string;
    manufacturer: string;
    brand: string;
    model: string;
    /** API level (ro.build.version.sdk). */
    sdk: number;
    release: string;
    /** Supported ABIs in order of preference (ro.product.cpu.abilist, or abi / abi2 on old systems). */
    abis: string[];
    rom: { family: RomFamily; version?: string };
}

/** The facts the plan needs (T23 `Device`) from getprop. */
export function deviceFacts(serial: string, props: Map<string, string>): DeviceFacts {
    const sdk = Number.parseInt(props.get('ro.build.version.sdk') ?? '', 10);
    const list = (props.get('ro.product.cpu.abilist') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const abis = list.length > 0 ? list : [props.get('ro.product.cpu.abi'), props.get('ro.product.cpu.abi2')].filter((s): s is string => !!s);
    return {
        serial,
        manufacturer: props.get('ro.product.manufacturer') ?? '',
        brand: props.get('ro.product.brand') ?? '',
        model: props.get('ro.product.model') ?? '',
        sdk: Number.isFinite(sdk) ? sdk : 0,
        release: props.get('ro.build.version.release') ?? '',
        abis,
        rom: romOf(props),
    };
}

function romOf(props: Map<string, string>): DeviceFacts['rom'] {
    const first = (...keys: string[]): string | undefined => keys.map(k => props.get(k)).find(v => v !== undefined && v !== '');
    const hyperos = first('ro.mi.os.version.name');
    if (hyperos) return { family: 'hyperos', version: hyperos };
    const miui = first('ro.miui.ui.version.name');
    if (miui) return { family: 'miui', version: miui };
    const oplus = first('ro.build.version.oplusrom', 'ro.build.version.opporom', 'ro.build.version.oplusrom.display');
    if (oplus) {
        const oxygen = (props.get('ro.oxygen.version') ?? '') !== '' || /oxygen/i.test(props.get('ro.build.display.id') ?? '');
        return { family: oxygen ? 'oxygenos' : 'coloros', version: oplus };
    }
    const vivo = first('ro.vivo.os.build.display.id', 'ro.vivo.os.version');
    if (vivo) return { family: /origin/i.test(vivo) ? 'originos' : 'funtouchos', version: vivo };
    const oneui = first('ro.build.version.oneui');
    if (oneui) return { family: 'oneui', version: oneui };
    const magic = first('ro.build.version.magic');
    if (magic) return { family: 'magicos', version: magic };
    const emui = first('ro.build.version.emui');
    if (emui) return { family: 'emui', version: emui };
    return { family: 'other' };
}

export interface InstalledPackage {
    packageName: string;
    versionCode: number | null;
    versionName?: string;
}

/**
 * `pm list packages --show-versioncode` (API 28 and later): `package:<name> versionCode:<n>`. Lines without a
 * version (older systems ignore or refuse the option) give a null versionCode.
 */
export function parsePackageList(output: string): Map<string, InstalledPackage> {
    const packages = new Map<string, InstalledPackage>();
    for (const line of output.split(/\r?\n/)) {
        const m = /^package:(\S+?)(?:\s+versionCode:(\d+))?\s*$/.exec(line.trim());
        if (m) {
            packages.set(m[1], { packageName: m[1], versionCode: m[2] === undefined ? null : Number(m[2]) });
        }
    }
    return packages;
}

/** `dumpsys package <name>`: the first versionCode / versionName of the package's own section, or null. */
export function parseDumpsysPackage(packageName: string, output: string): InstalledPackage | null {
    const start = output.indexOf(`Package [${packageName}]`);
    if (start < 0) {
        return null;
    }
    const section = output.slice(start);
    const code = /\bversionCode=(\d+)/.exec(section);
    const name = /\bversionName=([^\r\n]*)/.exec(section);
    return { packageName, versionCode: code ? Number(code[1]) : null, versionName: name ? name[1].trim() : undefined };
}

/** `pm path <name>`: the paths of the package's APKs, base.apk first. */
export function parsePmPath(output: string): string[] {
    return output
        .split(/\r?\n/)
        .map(l => /^package:(.+)$/.exec(l.trim())?.[1])
        .filter((p): p is string => !!p)
        .sort((a, b) => Number(!a.endsWith('/base.apk')) - Number(!b.endsWith('/base.apk')));
}

// ---------------------------------------------------------------------------------------------------- install

export interface InstallFailureInfo {
    /** What the device answered, e.g. INSTALL_FAILED_USER_RESTRICTED, or ADB_ERROR when adb itself failed. */
    code: string;
    message: string;
    /** What the user can do about it. */
    hint?: string;
}

export type InstallResult = { ok: true } | ({ ok: false } & InstallFailureInfo);

const XIAOMI_USB_HINT =
    'MIUI / HyperOS: turn on Developer options > "Install via USB" (it needs a signed-in Mi account) and "USB debugging (Security settings)", ' +
    'then confirm the installation prompt on the device.';

/** Hints by failure code (research-03; MIUI / HyperOS / ColorOS confirmations are recorded by P8.1). */
export const INSTALL_HINTS: Readonly<Record<string, string>> = {
    INSTALL_FAILED_USER_RESTRICTED: `The device does not allow installing over USB. ${XIAOMI_USB_HINT} Other systems: confirm the prompt on the device.`,
    INSTALL_FAILED_ABORTED: 'The installation was cancelled on the device: a confirmation prompt was declined or timed out (e.g. ColorOS, vivo). Confirm it on the device and run again.',
    INSTALL_FAILED_VERIFICATION_FAILURE:
        'The package verifier of the device refused the package (Play Protect or the installation check of the system). ' +
        'Turn off "Verify apps over USB" in Developer options, or allow it on the device.',
    INSTALL_FAILED_VERIFICATION_TIMEOUT: 'The package verifier of the device did not answer in time. Keep the device unlocked and run again.',
    INSTALL_FAILED_UPDATE_INCOMPATIBLE: 'A package of the same name and another signature is installed; it is never replaced or uninstalled by this tool (R7).',
    INSTALL_FAILED_VERSION_DOWNGRADE: 'A newer version is installed; this tool never downgrades (R7).',
    INSTALL_FAILED_NO_MATCHING_ABIS: 'The package has no native code for the ABIs of the device; choose a package of another ABI.',
    INSTALL_FAILED_OLDER_SDK: 'The Android version of the device is older than the package requires.',
    INSTALL_FAILED_DEPRECATED_SDK_VERSION: 'The package targets an SDK this Android version no longer installs.',
    INSTALL_FAILED_INSUFFICIENT_STORAGE: 'The device does not have enough free storage.',
    INSTALL_FAILED_INVALID_APK: 'The device could not read the package; it may be damaged.',
    INSTALL_PARSE_FAILED_NOT_APK: 'The file is not an APK.',
    INSTALL_PARSE_FAILED_NO_CERTIFICATES: 'The package is not signed, or its signature is damaged.',
    INSTALL_PARSE_FAILED_INCONSISTENT_CERTIFICATES: 'The package is signed inconsistently.',
    INSTALL_FAILED_DUPLICATE_PERMISSION: 'Another installed app defines a permission of the package.',
    INSTALL_FAILED_CONFLICTING_PROVIDER: 'Another installed app already uses a content provider authority of the package.',
    INSTALL_FAILED_TEST_ONLY: 'The package is a test-only build.',
    INSTALL_FAILED_INTERNAL_ERROR: 'The package manager of the device failed; restart the device and run again.',
};

/**
 * The result of `adb install`: "Success", or the failure the device answers ("Failure [CODE: message]",
 * "adb: failed to install x.apk: Failure [CODE]"), or adb's own error.
 */
export function parseInstallOutput(output: string, exitCode: number | null): InstallResult {
    const text = output.replace(/\r/g, '');
    const failure = /Failure \[([A-Z0-9_]+)(?::\s*([^\]]*))?\]/.exec(text);
    if (failure) {
        const code = failure[1];
        return { ok: false, code, message: (failure[2] ?? '').trim() || code, hint: INSTALL_HINTS[code] };
    }
    if (/^Success\s*$/m.test(text) && (exitCode === 0 || exitCode === null)) {
        return { ok: true };
    }
    const adbError = /^adb: (.+)$/m.exec(text) ?? /^error: (.+)$/m.exec(text);
    const exception = /^Exception occurred while executing[^\n]*\n([^\n]+)/m.exec(text);
    const message = (exception?.[1] ?? adbError?.[1] ?? text.trim()) || `adb install exited with ${exitCode}`;
    return { ok: false, code: 'ADB_ERROR', message };
}

// ---------------------------------------------------------------------------------------------------- push

export type PushResult = { ok: true; bytes: number | null } | { ok: false; message: string };

/** The result of `adb push`: "1 file pushed, 0 skipped. ... (N bytes in T)" or "adb: error: ...". */
export function parsePushOutput(output: string, exitCode: number | null): PushResult {
    const text = output.replace(/\r/g, '');
    const error = /^adb: error: (.+)$/m.exec(text) ?? /^error: (.+)$/m.exec(text);
    if (error || (exitCode !== 0 && exitCode !== null)) {
        return { ok: false, message: error?.[1] ?? (text.trim() || `adb push exited with ${exitCode}`) };
    }
    if (!/\b[1-9]\d* files? pushed\b/.test(text)) {
        return { ok: false, message: text.trim() || 'adb push did not push the file' };
    }
    const bytes = /\((\d+) bytes in/.exec(text);
    return { ok: true, bytes: bytes ? Number(bytes[1]) : null };
}

// ---------------------------------------------------------------------------------------------------- content call

export type ContentCallResult =
    | { ok: true; bundle: Record<string, string> | null }
    | { ok: false; exception: string; message: string };

/** Quotes one argument for the device's shell (`adb shell` joins its arguments into one command line). */
export function quoteShell(arg: string): string {
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface ContentCallExtra {
    key: string;
    type: 'string' | 'int' | 'long' | 'float' | 'double' | 'boolean';
    value: string | number | boolean;
}

/** The arguments of `adb -s <serial> shell content call ...` (appendix G of the roadmap). */
export function contentCallArgs(authority: string, method: string, arg?: string, extras: ContentCallExtra[] = []): string[] {
    const types: Record<ContentCallExtra['type'], string> = { string: 's', int: 'i', long: 'l', float: 'f', double: 'd', boolean: 'b' };
    const args = ['content', 'call', '--uri', `content://${authority}`, '--method', method];
    if (arg !== undefined) {
        args.push('--arg', arg);
    }
    for (const extra of extras) {
        if (!/^[A-Za-z0-9_.]+$/.test(extra.key)) {
            throw new Error(`content call: the extra key ${extra.key} has characters the content tool cannot pass`);
        }
        const value = String(extra.value);
        if (value.includes(':')) {
            // The content tool splits --extra at ':' (key:type:value); whether a value keeps further colons differs
            // between Android versions, so they are not passed (the contract's values are names and enum words).
            throw new Error(`content call: the value of the extra ${extra.key} holds ':'`);
        }
        args.push('--extra', `${extra.key}:${types[extra.type]}:${value}`);
    }
    return args.map(quoteShell);
}

/**
 * The output of `content call`: "Result: Bundle[{key=value, ...}]", "Result: null", or an exception the content tool
 * prints ("Error while accessing provider:...", "java.lang.SecurityException: ..."). Values may be JSON text: a comma
 * splits two pairs only outside brackets and quotes, before a "key=".
 */
export function parseContentCall(output: string): ContentCallResult {
    const text = output.replace(/\r/g, '');
    const exception = /^((?:[a-z][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error))(?::\s*(.*))?$/m.exec(text);
    const result = /^Result: (.*)$/ms.exec(text);
    if (!result) {
        if (exception) return { ok: false, exception: exception[1], message: (exception[2] ?? '').trim() };
        const access = /Error while accessing provider:?\s*(.*)/.exec(text);
        if (access) return { ok: false, exception: 'Error', message: access[0].trim() };
        return { ok: false, exception: 'UnknownOutput', message: text.trim() || 'content call printed nothing' };
    }
    const value = result[1].trimEnd();
    if (value === 'null') {
        return { ok: true, bundle: null };
    }
    const m = /^Bundle\[(.*)\]$/s.exec(value);
    if (!m) {
        return { ok: false, exception: 'UnknownOutput', message: value };
    }
    const body = m[1];
    if (body === 'EMPTY_PARCEL' || body === '{}') {
        return { ok: true, bundle: {} };
    }
    if (!body.startsWith('{') || !body.endsWith('}')) {
        return { ok: false, exception: 'UnknownOutput', message: value };
    }
    return { ok: true, bundle: splitBundle(body.slice(1, -1)) };
}

function splitBundle(body: string): Record<string, string> {
    const pairs: Record<string, string> = {};
    let i = 0;
    while (i < body.length) {
        const key = /^([A-Za-z_][\w.$-]*)=/.exec(body.slice(i));
        if (!key) {
            break;
        }
        i += key[0].length;
        const start = i;
        let depth = 0;
        let quoted = false;
        for (; i < body.length; i++) {
            const c = body[i];
            if (quoted) {
                if (c === '\\') i++;
                else if (c === '"') quoted = false;
                continue;
            }
            if (c === '"') quoted = true;
            else if (c === '{' || c === '[') depth++;
            else if (c === '}' || c === ']') depth--;
            else if (c === ',' && depth <= 0 && /^, [A-Za-z_][\w.$-]*=/.test(body.slice(i))) break;
        }
        pairs[key[1]] = body.slice(start, i);
        if (i < body.length) i += 2;
    }
    return pairs;
}
