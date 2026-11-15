// The adb layer (ROADMAP P7.3) with recorded adb output (test/fixtures/adb/README.md): devices and their states, the
// choice of devices (R10), facts, packages, install / push / content call results, locating adb, and the exit status
// of each failure.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    Adb,
    AdbError,
    AdbNotFoundError,
    contentCallArgs,
    deviceFacts,
    EXIT,
    exitCodeOf,
    locateAdb,
    parseContentCall,
    parseDevices,
    parseDumpsysPackage,
    parseGetprop,
    parseInstallOutput,
    parsePackageList,
    parsePmPath,
    parsePushOutput,
    ProcessRunner,
    selectDevices,
    V2_BLOCK_ID,
} from '../dist/index.js';
import { buildApk, sha256, signerSequence, signingBlock } from './helpers/zip.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'adb');
const fixture = name => readFileSync(path.join(dir, name), 'utf8');

/** Plays recorded output: a map from the joined arguments to { code, stdout, stderr } (or a function of the args). */
class FakeRunner {
    constructor(responses) {
        this.responses = responses;
        this.calls = [];
    }

    async run(args) {
        this.calls.push(args.join(' '));
        const key = args.join(' ');
        const match = this.responses[key] ?? Object.entries(this.responses).find(([k]) => k.endsWith('*') && key.startsWith(k.slice(0, -1)))?.[1];
        if (match === undefined) throw new Error(`no recording for: adb ${key}`);
        const r = typeof match === 'function' ? match(args) : match;
        return { code: r.code ?? 0, stdout: Buffer.from(r.stdout ?? ''), stderr: Buffer.from(r.stderr ?? ''), timedOut: r.timedOut ?? false };
    }
}

function exitOf(fn) {
    try {
        fn();
    } catch (error) {
        assert.ok(error instanceof AdbError, String(error));
        return [exitCodeOf(error), error];
    }
    assert.fail('no error');
}

test('adb devices -l: six recorded devices, and the states adb prints', () => {
    const devices = parseDevices(fixture('devices-recorded.txt'));
    assert.deepEqual(
        devices.map(d => [d.serial, d.state, d.model]),
        [
            ['63751f63', 'device', 'OPD2413'],
            ['968e9f18', 'device', '23046RP50C'],
            ['BH900ASK9E', 'device', 'G8441'],
            ['QV710AF65F', 'device', 'XQ_AT72'],
            ['bek749scrwv4wo8h', 'device', '22120RN86C'],
            ['emulator-5612', 'device', 'sdk_gphone64_x86_64'],
        ],
    );
    const mixed = parseDevices(fixture('devices-mixed.txt'));
    assert.deepEqual(
        mixed.map(d => d.state),
        ['offline', 'no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]', 'device'],
    );
    assert.equal(mixed[1].transportId, '10');
    assert.deepEqual(parseDevices(fixture('devices-none.txt')), []);
    assert.equal(parseDevices(fixture('devices-unauthorized.txt'))[0].state, 'unauthorized');
});

test('device selection (R10): exit statuses 11 no device, 12 unauthorized, 13 not ready, 14 a choice is needed', () => {
    const recorded = parseDevices(fixture('devices-recorded.txt'));
    const [several, error] = exitOf(() => selectDevices(recorded));
    assert.equal(several, EXIT.DEVICE_SELECTION);
    assert.match(error.message, /6 devices are connected/);
    assert.match(error.hint, /--serial <serial>.*--all/);
    assert.deepEqual(selectDevices(recorded, { serials: ['QV710AF65F', '63751f63'] }).map(d => d.serial), ['QV710AF65F', '63751f63']);
    assert.equal(selectDevices(recorded, { all: true }).length, 6);
    assert.equal(exitOf(() => selectDevices(recorded, { serials: ['nope'] }))[0], EXIT.DEVICE_SELECTION);
    assert.equal(exitOf(() => selectDevices([]))[0], EXIT.NO_DEVICE);
    const [unauthorized, u] = exitOf(() => selectDevices(parseDevices(fixture('devices-unauthorized.txt'))));
    assert.equal(unauthorized, EXIT.DEVICE_UNAUTHORIZED);
    assert.match(u.hint, /allow USB debugging/);
    const mixed = parseDevices(fixture('devices-mixed.txt'));
    assert.equal(exitOf(() => selectDevices(mixed, { serials: ['emulator-5554'] }))[0], EXIT.DEVICE_NOT_READY);
    const [noPermissions, n] = exitOf(() => selectDevices(mixed, { serials: ['0123456789ABCDEF'] }));
    assert.equal(noPermissions, EXIT.DEVICE_NOT_READY);
    assert.match(n.hint, /udev/);
    assert.deepEqual(selectDevices(mixed, { all: true }).map(d => d.serial), ['63751f63']);
});

test('adb errors of a command on a device: unauthorized, offline, gone', async () => {
    const adb = new Adb(
        new FakeRunner({
            '-s A shell getprop': { code: 1, stderr: fixture('error-unauthorized.txt') },
            '-s B shell getprop': { code: 1, stderr: fixture('error-offline.txt') },
            '-s QV710AF65F shell getprop': { code: 1, stderr: fixture('error-device-not-found.txt') },
        }),
    );
    await assert.rejects(adb.facts('A'), e => exitCodeOf(e) === EXIT.DEVICE_UNAUTHORIZED);
    await assert.rejects(adb.facts('B'), e => exitCodeOf(e) === EXIT.DEVICE_NOT_READY);
    await assert.rejects(adb.facts('QV710AF65F'), e => exitCodeOf(e) === EXIT.DEVICE_SELECTION);
});

test('facts of the recorded devices: ABIs in order, API level, the system family', () => {
    const facts = serial => deviceFacts(serial, parseGetprop(fixture(`getprop-${serial}.txt`)));
    assert.deepEqual(facts('bek749scrwv4wo8h'), {
        serial: 'bek749scrwv4wo8h',
        manufacturer: 'Xiaomi',
        brand: 'Redmi',
        model: '22120RN86C',
        sdk: 33,
        release: '13',
        abis: ['arm64-v8a', 'armeabi-v7a', 'armeabi'],
        rom: { family: 'miui', version: 'V140' },
    });
    assert.deepEqual(facts('968e9f18').rom, { family: 'hyperos', version: 'OS2.0' });
    assert.deepEqual(facts('63751f63').rom, { family: 'coloros', version: 'V15.0.1' });
    assert.deepEqual(facts('63751f63').abis, ['arm64-v8a']);
    assert.deepEqual(facts('QV710AF65F').rom, { family: 'other' });
    assert.equal(facts('BH900ASK9E').sdk, 28);
    assert.deepEqual(deviceFacts('old', new Map([['ro.product.cpu.abi', 'armeabi-v7a'], ['ro.product.cpu.abi2', 'armeabi']])).abis, ['armeabi-v7a', 'armeabi']);
});

test('installed packages: pm list with versions, dumpsys where pm gives none (API 27 and older)', async () => {
    const list = parsePackageList(fixture('pm-list-63751f63.txt'));
    assert.equal(list.get('io.github.supermonster003.autojs6.plugin.ace.editor').versionCode, 274);
    assert.equal(list.get('com.android.shell').versionCode, 35);
    assert.deepEqual(parseDumpsysPackage('io.github.supermonster003.autojs6.plugin.pinyin4j', fixture('dumpsys-package-pinyin4j-63751f63.txt')), {
        packageName: 'io.github.supermonster003.autojs6.plugin.pinyin4j',
        versionCode: 9,
        versionName: '1.0.0',
    });
    assert.equal(parseDumpsysPackage('io.github.not.installed.pkg', fixture('dumpsys-package-missing-63751f63.txt')), null);
    const pinyin = 'io.github.supermonster003.autojs6.plugin.pinyin4j';
    const legacy = new Adb(
        new FakeRunner({
            '-s old shell pm list packages --show-versioncode': { stdout: `package:${pinyin}\npackage:com.android.shell\n` },
            [`-s old shell dumpsys package ${pinyin}`]: { stdout: fixture('dumpsys-package-pinyin4j-63751f63.txt') },
        }),
    );
    const installed = await legacy.installedPackages('old', [pinyin]);
    assert.deepEqual([...installed.values()], [{ packageName: pinyin, versionCode: 9, versionName: '1.0.0' }]);
    assert.deepEqual(parsePmPath(fixture('pm-path-pinyin4j-63751f63.txt')).length, 1);
    assert.match(parsePmPath(fixture('pm-path-pinyin4j-63751f63.txt'))[0], /\/base\.apk$/);
});

test('install results: success, the failures of the device with hints (MIUI / HyperOS USB installation), adb errors', () => {
    assert.deepEqual(parseInstallOutput(fixture('install-success.txt'), 0), { ok: true });
    const restricted = parseInstallOutput(fixture('install-user-restricted.txt'), 1);
    assert.equal(restricted.code, 'INSTALL_FAILED_USER_RESTRICTED');
    assert.equal(restricted.message, 'Install canceled by user');
    assert.match(restricted.hint, /Install via USB/);
    assert.match(parseInstallOutput(fixture('install-update-incompatible.txt'), 1).hint, /never replaced or uninstalled/);
    assert.equal(parseInstallOutput(fixture('install-aborted.txt'), 1).code, 'INSTALL_FAILED_ABORTED');
    const legacy = parseInstallOutput(fixture('install-older-sdk-legacy.txt'), 0);
    assert.deepEqual([legacy.ok, legacy.code], [false, 'INSTALL_FAILED_OLDER_SDK']);
    assert.deepEqual(parseInstallOutput(fixture('install-no-file.txt'), 1), { ok: false, code: 'ADB_ERROR', message: 'failed to stat base.apk: No such file or directory' });
});

test('install waits for the device and reports a timeout with a hint', async () => {
    const adb = new Adb(new FakeRunner({ '-s X install -r --user current a.apk': { timedOut: true, code: null } }));
    const result = await adb.install('X', 'a.apk', 1000);
    assert.equal(result.code, 'TIMEOUT');
    assert.match(result.hint, /confirmation/);
});

test('push results', () => {
    assert.deepEqual(parsePushOutput(fixture('push-success.txt'), 0), { ok: true, bytes: 786779 });
    const denied = parsePushOutput(fixture('push-permission-denied.txt'), 1);
    assert.equal(denied.ok, false);
    assert.match(denied.message, /Permission denied/);
});

test('content call: recorded Bundle and missing provider, JSON values, null, exceptions; arguments for the device shell', () => {
    assert.deepEqual(parseContentCall(fixture('content-call-settings-get-QV710AF65F.txt')), { ok: true, bundle: { value: '120000' } });
    assert.deepEqual(parseContentCall(fixture('content-call-unknown-authority-QV710AF65F.txt')), {
        ok: false,
        exception: 'java.lang.IllegalStateException',
        message: 'Could not find provider: org.autojs.no.such.provider',
    });
    const json = parseContentCall(fixture('content-call-bundle-json.txt'));
    assert.deepEqual(Object.keys(json.bundle), ['contract', 'json', 'taskId']);
    assert.deepEqual(JSON.parse(json.bundle.json), { state: 'running', items: [{ a: 1 }, { b: 'x, y=z' }] });
    assert.equal(json.bundle.taskId, '7f3a');
    assert.deepEqual(parseContentCall(fixture('content-call-null.txt')), { ok: true, bundle: null });
    assert.equal(parseContentCall(fixture('content-call-security-exception.txt')).exception, 'java.lang.SecurityException');
    assert.deepEqual(
        contentCallArgs('org.autojs.autojs6.companion', 'apply', 'my pack.aj6pack', [
            { key: 'filePolicy', type: 'string', value: 'skip' },
            { key: 'sections', type: 'string', value: 'settings,files' },
        ]),
        ['content', 'call', '--uri', 'content://org.autojs.autojs6.companion', '--method', 'apply', '--arg', "'my pack.aj6pack'", '--extra', 'filePolicy:s:skip', '--extra', 'sections:s:settings,files'],
    );
    assert.throws(() => contentCallArgs('a.b', 'm', undefined, [{ key: 'k', type: 'string', value: 'a:b' }]), /holds ':'/);
});

test('installed signers are read on the device in ranges (tail | head), without pulling the package', async () => {
    const cert = Buffer.from('3082 an official certificate', 'latin1');
    const apk = buildApk(signingBlock([[V2_BLOCK_ID, signerSequence([[cert]])]]));
    const base = '/data/app/~~x==/a.b-y==/base.apk';
    const runner = new FakeRunner({
        '-s S shell pm path a.b': { stdout: `package:${base}\n` },
        [`-s S shell stat -c %s '${base}'`]:{ stdout: `${apk.length}\n` },
        '-s S exec-out *': args => {
            const m = /^tail -c \+(\d+) (\S+) \| head -c (\d+)$/.exec(args[3]);
            assert.ok(m, args[3]);
            const start = Number(m[1]) - 1;
            return { stdout: apk.subarray(start, start + Number(m[3])) };
        },
        '-s S shell pm path c.d': { code: 1, stdout: '' },
    });
    const adb = new Adb(runner);
    const signers = await adb.installedSigners('S', 'a.b');
    assert.deepEqual(signers.signerSha256, [sha256(cert)]);
    assert.ok(runner.calls.filter(c => c.startsWith('-s S exec-out')).length <= 3, 'a few ranges, not the whole file');
    assert.equal(await adb.installedSigners('S', 'c.d'), null);
});

test('locating adb: --adb wins and is not replaced by a fallback; then AUTOJS6_COMPANION_ADB, ANDROID_HOME, PATH, defaults', () => {
    const files = new Set(['C:\\sdk\\platform-tools\\adb.exe', 'D:\\bin\\adb.exe', 'C:\\Users\\u\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe']);
    const options = { platform: 'win32', home: 'C:\\Users\\u', isFile: p => files.has(p), isDirectory: p => p === 'C:\\sdk\\platform-tools' };
    assert.deepEqual(locateAdb({ ...options, env: { ANDROID_HOME: 'C:\\sdk', PATH: 'D:\\bin' } }), { path: 'C:\\sdk\\platform-tools\\adb.exe', source: 'sdk' });
    assert.deepEqual(locateAdb({ ...options, env: { PATH: 'X:\\none;D:\\bin' } }), { path: 'D:\\bin\\adb.exe', source: 'path' });
    assert.deepEqual(locateAdb({ ...options, env: { AUTOJS6_COMPANION_ADB: 'C:\\sdk\\platform-tools', PATH: 'D:\\bin' } }), { path: 'C:\\sdk\\platform-tools\\adb.exe', source: 'env' });
    assert.deepEqual(locateAdb({ ...options, env: {}, explicit: 'C:\\sdk\\platform-tools' }), { path: 'C:\\sdk\\platform-tools\\adb.exe', source: 'option' });
    assert.equal(locateAdb({ ...options, env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } }).source, 'default');
    const [missing, error] = exitOf(() => locateAdb({ ...options, env: { PATH: 'D:\\bin' }, explicit: 'E:\\nothing\\adb.exe' }));
    assert.equal(missing, EXIT.ADB_NOT_FOUND);
    assert.match(error.message, /adb not found at E:\\nothing\\adb\.exe/);
    assert.equal(exitOf(() => locateAdb({ ...options, isFile: () => false, env: {} }))[0], EXIT.ADB_NOT_FOUND);
    const posix = locateAdb({ platform: 'linux', home: '/home/u', env: { PATH: '/opt/x:/usr/bin' }, isFile: p => p === '/usr/bin/adb', isDirectory: () => false });
    assert.deepEqual(posix, { path: '/usr/bin/adb', source: 'path' });
});

test('an adb executable that cannot be started is ADB_NOT_FOUND (exit 10)', async () => {
    const runner = new ProcessRunner(path.join(dir, 'no-such-adb.exe'));
    await assert.rejects(runner.run(['version']), e => e instanceof AdbNotFoundError && exitCodeOf(e) === EXIT.ADB_NOT_FOUND);
    const adb = new Adb(new FakeRunner({ version: { stdout: fixture('adb-version.txt') } }));
    assert.equal(await adb.version(), '1.0.41');
});
