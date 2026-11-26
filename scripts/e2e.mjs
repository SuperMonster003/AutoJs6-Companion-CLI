// End-to-end test of deploy on emulators (ROADMAP P7.7): creates temporary AVDs (one per API level), starts them,
// deploys a pack to all of them at once with the built command line, checks the devices with adb, deploys again (every
// item must be skipped or unchanged), writes an evidence report, and removes the emulators and AVDs.
//
// Usage: npm run build && node scripts/e2e.mjs --pack <pack> --host-apk <AutoJs6 apk> [options]
//   --api 24,35            API levels, one emulator each (google_apis images; x86_64, else x86)
//   --port 5742            console port of the first emulator (then +2 ...); ports with a device are refused
//   --password-file <f>    password of the sealed settings (first line); passed through AUTOJS6_COMPANION_PASSWORD
//   --manifest-only <p,p>  make these plugins (short or full names) manifest-only in a copy of the pack, so that
//                          deploy downloads them from the official index (needs the network)
//   --plugin-settings <p,p> / --no-plugin-settings
//                          passed to deploy (Q38 B); the task must import exactly those plugin settings of the pack
//                          (none with --no-plugin-settings), the others left out, the unknown ones ignored
//   --serial <serial>      use emulators started beforehand instead of creating and starting them (repeat for each;
//                          for instance started by a wrapper that runs them on another machine); they must be fresh
//                          (wiped, without AutoJs6 and the plugins of the pack); the script does not stop them, and
//                          --api / --port / --keep do not apply
//   --events               the deploys print the progress stream (--events, T49) instead of --json; each stream is
//                          checked: one JSON object per line, start and result, per device the events started,
//                          install (exactly the packages installed), inbox, task and the end, in that order; the
//                          report of the result line is what the devices are checked against
//   --cancel               (implies --events) first a deploy cancelled with a line `cancel` on its standard input when
//                          the first plugin install begins on any device (T51): exit 32, every device cancelled, the
//                          packages installed complete, the others absent, no inbox file and no task; then the deploy
//                          that completes it (what was installed is skipped) and the one that skips everything
//   --evidence <dir>       where the report goes (default docs/evidence); --no-evidence writes none
//   --keep                 leave the emulators running and the AVDs in place
//   --self-check           only check this script's helpers (no SDK, no emulator; used by CI)
//
// Only the emulators it starts (or is given with --serial) are touched (adb -s emulator-<port>, deploy --serial); AVDs
// it creates are named aj6c_e2e_api<level> and replaced when they exist. Output: PASS / FAIL lines with key numbers; no
// password and no setting value is printed (R4). Exit status 1 when a check failed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lib = await import(pathToFileURL(path.join(root, 'dist', 'index.js')).href);
const HOST = 'org.autojs.autojs6';
const PREFIX = 'io.github.supermonster003.autojs6.plugin.';
const windows = process.platform === 'win32';

const { values } = parseArgs({
    options: {
        pack: { type: 'string' },
        'host-apk': { type: 'string' },
        api: { type: 'string', default: '24,35' },
        port: { type: 'string', default: '5742' },
        'password-file': { type: 'string' },
        'manifest-only': { type: 'string' },
        'plugin-settings': { type: 'string' },
        'no-plugin-settings': { type: 'boolean' },
        serial: { type: 'string', multiple: true },
        events: { type: 'boolean' },
        cancel: { type: 'boolean' },
        evidence: { type: 'string', default: path.join(root, 'docs', 'evidence') },
        'no-evidence': { type: 'boolean' },
        keep: { type: 'boolean' },
        'self-check': { type: 'boolean' },
    },
});

const results = [];
function report(ok, name, detail = '') {
    const line = `${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`;
    results.push(line);
    console.log(line);
    return ok;
}
function info(name, detail) {
    const line = `INFO ${name}: ${detail}`;
    results.push(line);
    console.log(line);
}

/** The full package name of a short plugin name. */
export function fullName(name) {
    return name.includes('.') && name.split('.').length > 3 ? name : PREFIX + name;
}

/** Whether the settings of a task imported exactly the requested plugin settings that the pack has (Q38 B). */
export function expectedPluginSettings(requested, s) {
    const got = s?.plugins ?? [];
    const selectable = new Set([...got, ...(s?.leftOutPlugins ?? [])]);
    const want = requested.filter(p => selectable.has(p));
    const ignored = requested.filter(p => !got.includes(p));
    return got.length === want.length && want.every(p => got.includes(p)) && (s?.ignoredPlugins ?? []).length === ignored.length && ignored.every(p => s.ignoredPlugins.includes(p));
}

const INSTALLED_OR_FAILED = ['INSTALLED', 'FAILED'];

/**
 * Checks a progress stream (deploy --events, T49) against its own result line: every line one JSON object, start first
 * with [serials], result last, no event of another device, one cancel line when [cancelled] (none otherwise); per
 * device the device events begin with started and end with the status of the report, install events come for exactly
 * the packages the report says were installed (or failed to install), one inbox event when the report has an inbox,
 * task events when it has a task, in the order started, installs, inbox, task, end. Returns the problems, the events
 * counted by device and type, the lines and the report.
 */
export function checkStream(text, serials, cancelled = false) {
    const problems = [];
    const counts = {};
    const lines = [];
    for (const raw of text.split('\n')) {
        if (raw.trim() === '') continue;
        try {
            lines.push(JSON.parse(raw));
        } catch {
            problems.push('a line is not JSON');
            return { problems, counts, lines, report: null };
        }
    }
    const first = lines[0];
    const last = lines.at(-1);
    if (first?.type !== 'start') problems.push(`the first line is ${first?.type ?? 'missing'}`);
    else if ([...first.serials].sort().join() !== [...serials].sort().join()) problems.push(`start lists ${first.serials.join(', ') || 'no device'}`);
    if (last?.type !== 'result') {
        problems.push(`the last line is ${last?.type ?? 'missing'}${last?.message ? ` (${last.message})` : ''}`);
        return { problems, counts, lines, report: null };
    }
    const report = last.report;
    const middle = lines.slice(1, -1);
    for (const e of middle) if (e.serial != null && !serials.includes(e.serial)) problems.push(`an event of ${e.serial}`);
    const cancels = middle.filter(e => e.type === 'cancel').length;
    if (cancels !== (cancelled ? 1 : 0)) problems.push(`${cancels} cancel lines`);
    for (const serial of serials) {
        const own = lines.map((e, i) => ({ e, i })).filter(x => x.e.serial === serial);
        counts[serial] = {};
        for (const { e } of own) counts[serial][e.type] = (counts[serial][e.type] ?? 0) + 1;
        const dev = report.devices.find(d => d.serial === serial);
        if (!dev) {
            problems.push(`${serial}: not in the report`);
            continue;
        }
        const states = own.filter(x => x.e.type === 'device');
        if (states[0]?.e.status !== 'started') problems.push(`${serial}: the first device event is ${states[0]?.e.status ?? 'missing'}`);
        if (states.at(-1)?.e.status !== dev.status) problems.push(`${serial}: the last device event is ${states.at(-1)?.e.status}, the report says ${dev.status}`);
        const want = [...(dev.host && INSTALLED_OR_FAILED.includes(dev.host.outcome) ? [HOST] : []), ...dev.plugins.filter(p => INSTALLED_OR_FAILED.includes(p.outcome)).map(p => p.packageName)].sort();
        const installs = own.filter(x => x.e.type === 'install');
        const got = installs.map(x => x.e.packageName).sort();
        if (got.join() !== want.join()) problems.push(`${serial}: install events for ${got.length} packages, the report installed ${want.length}`);
        const inbox = own.filter(x => x.e.type === 'inbox');
        if (inbox.length !== (dev.inbox ? 1 : 0)) problems.push(`${serial}: ${inbox.length} inbox events, the report ${dev.inbox ? 'has' : 'has no'} inbox`);
        const tasks = own.filter(x => x.e.type === 'task');
        if ((tasks.length > 0) !== (dev.task !== null)) problems.push(`${serial}: ${tasks.length} task events, the report ${dev.task ? 'has' : 'has no'} task`);
        const end = states.at(-1)?.i ?? -1;
        const order = [states[0]?.i ?? -1, ...installs.map(x => x.i), ...inbox.map(x => x.i), ...tasks.map(x => x.i), end];
        if (order.some((i, k) => k > 0 && i < order[k - 1]) || own.at(-1)?.i !== end) problems.push(`${serial}: the events are out of order`);
    }
    return { problems, counts, lines, report };
}

/** The events of a stream by device and type, e.g. "emulator-5554: device 2, install 3, inbox 1, task 5". */
export function streamCounts(counts) {
    return Object.entries(counts)
        .map(([serial, c]) => `${serial}: ${Object.entries(c).map(([type, n]) => `${type} ${n}`).join(', ')}`)
        .join('; ');
}

/** The system image of an API level: google_apis x86_64 when installed, else x86. */
export function systemImage(sdkRoot, api) {
    for (const abi of ['x86_64', 'x86']) {
        if (existsSync(path.join(sdkRoot, 'system-images', `android-${api}`, 'google_apis', abi))) return `system-images;android-${api};google_apis;${abi}`;
    }
    return null;
}

if (values['self-check']) {
    report(fullName('pinyin4j') === `${PREFIX}pinyin4j` && fullName(`${PREFIX}x.y`) === `${PREFIX}x.y`, 'full-name');
    report(systemImage(tmpdir(), 24) === null, 'system-image-missing');
    report(cmdQuote('system-images;android-24;google_apis;x86') === '"system-images;android-24;google_apis;x86"' && cmdQuote('C:/sdk/avdmanager.bat') === 'C:/sdk/avdmanager.bat', 'cmd-quote');
    report(typeof lib.deploy === 'function' && typeof lib.renderDeployText === 'function', 'library');
    report(
        expectedPluginSettings(['a.b.c.d'], { plugins: ['a.b.c.d'], leftOutPlugins: ['e.f.g.h'], ignoredPlugins: [] }) &&
            !expectedPluginSettings([], { plugins: ['a.b.c.d'], leftOutPlugins: [], ignoredPlugins: [] }) &&
            expectedPluginSettings(['x.y.z.w'], { plugins: [], leftOutPlugins: ['a.b.c.d'], ignoredPlugins: ['x.y.z.w'] }),
        'plugin-settings-check',
    );
    const dev = (serial, status, host, plugins, inbox) => ({ serial, status, host: { outcome: host }, plugins, inbox: inbox ? { route: 'write' } : null, task: inbox ? { code: 'OK' } : null });
    const stream = [
        { type: 'start', serials: ['b', 'a'] },
        { type: 'device', serial: 'a', status: 'started' },
        { type: 'device', serial: 'b', status: 'started' },
        { type: 'install', serial: 'a', packageName: HOST },
        { type: 'download', serial: 'a', packageName: `${PREFIX}x.y` },
        { type: 'install', serial: 'a', packageName: `${PREFIX}x.y` },
        { type: 'inbox', serial: 'a', route: 'write' },
        { type: 'task', serial: 'a', state: 'running' },
        { type: 'task', serial: 'a', state: 'done' },
        { type: 'device', serial: 'a', status: 'done' },
        { type: 'device', serial: 'b', status: 'done' },
        {
            type: 'result',
            exitCode: 0,
            report: { devices: [dev('a', 'done', 'INSTALLED', [{ packageName: `${PREFIX}x.y`, outcome: 'INSTALLED' }], true), dev('b', 'done', 'SKIPPED', [], false)] },
        },
    ];
    const text = lines => lines.map(l => JSON.stringify(l)).join('\n');
    const good = checkStream(text(stream), ['a', 'b']);
    const without = type => text(stream.filter(l => !(l.type === type && l.serial === 'a')));
    const swapped = text([...stream.slice(0, 5), stream[6], stream[5], ...stream.slice(7)]);
    report(
        good.problems.length === 0 &&
            streamCounts(good.counts) === 'a: device 2, install 2, download 1, inbox 1, task 2; b: device 2' &&
            checkStream(without('inbox'), ['a', 'b']).problems.length === 1 &&
            checkStream(without('install'), ['a', 'b']).problems.length === 1 &&
            checkStream(swapped, ['a', 'b']).problems.join() === 'a: the events are out of order' &&
            checkStream(text(stream), ['a', 'b'], true).problems.join() === '0 cancel lines' &&
            checkStream(`${text(stream.slice(0, -1))}\n{"type":"error","exitCode":11,"message":"no device"}`, ['a', 'b']).report === null &&
            checkStream('{"type":"start"\n', ['a']).problems.join() === 'a line is not JSON',
        'stream-check',
    );
    process.exit(results.some(l => l.startsWith('FAIL')) ? 1 : 0);
}

if (!values.pack || !values['host-apk']) {
    console.error('Usage: node scripts/e2e.mjs --pack <pack> --host-apk <apk> [--api 24,35] [--port 5742] [--serial s ...] [--events] [--cancel] [--password-file f] [--manifest-only p] [--keep]');
    process.exit(2);
}
const attached = (values.serial ?? []).length > 0;
const streaming = values.events === true || values.cancel === true;

const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
if (!sdkRoot) {
    console.error('Set ANDROID_HOME to the Android SDK.');
    process.exit(2);
}
const tools = {
    adb: path.join(sdkRoot, 'platform-tools', windows ? 'adb.exe' : 'adb'),
    emulator: path.join(sdkRoot, 'emulator', windows ? 'emulator.exe' : 'emulator'),
    avdmanager: path.join(sdkRoot, 'cmdline-tools', 'latest', 'bin', windows ? 'avdmanager.bat' : 'avdmanager'),
};
const avdHome = process.env.ANDROID_AVD_HOME ?? path.join(process.env.ANDROID_USER_HOME ?? path.join(process.env.HOME ?? process.env.USERPROFILE, '.android'), 'avd');
// With --serial the API levels are read from the devices once they are attached.
let apis = attached ? [] : values.api.split(',').map(Number);
const CORES = 4;
const work = mkdtempSync(path.join(tmpdir(), 'aj6c-e2e-'));
const started = Date.now();

// A .bat runs through cmd.exe, which needs one command line (Node warns about an argument array with shell: true).
function cmdQuote(a) {
    return /^[\w./:\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`;
}

function run(cmd, args, options = {}) {
    const common = { encoding: 'utf8', timeout: options.timeout ?? 120_000, input: options.input, env: options.env ?? process.env, maxBuffer: 64 * 1024 * 1024 };
    const r = cmd.endsWith('.bat') ? spawnSync([cmd, ...args].map(cmdQuote).join(' '), { ...common, shell: true }) : spawnSync(cmd, args, common);
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\r\n/g, '\n') };
}
const adb = (serial, ...args) => run(tools.adb, ['-s', serial, ...args], { timeout: 600_000 });
const shell = (serial, line) => adb(serial, 'shell', line).out;

function installedVersion(serial, pkg) {
    const m = new RegExp(`versionCode=(\\d+)`).exec(shell(serial, `dumpsys package ${pkg} | grep versionCode=`));
    return m ? Number(m[1]) : null;
}

/** Whether [pkg] is installed (pm path lists its APK). */
function isInstalled(serial, pkg) {
    return /^package:/m.test(shell(serial, `pm path ${pkg} 2>/dev/null`));
}

const devices = attached
    ? values.serial.map(serial => ({ api: null, port: null, avd: null, serial, process: null }))
    : apis.map((api, i) => ({ api, port: Number(values.port) + 2 * i, avd: `aj6c_e2e_api${api}`, serial: `emulator-${Number(values.port) + 2 * i}`, process: null }));

/** Waits until [d] has booted, then lets the system settle; [t] is when the device was started (or attached). */
function boot(d, t) {
    const booted = run(tools.adb, ['-s', d.serial, 'wait-for-device', 'shell', 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done; pm path android >/dev/null && echo ready'], { timeout: 900_000 });
    if (!booted.out.includes('ready')) throw new Error(`${d.serial} did not boot: ${booted.out.trim().split('\n').pop()}`);
    // Let the system settle after the first boot (package scans, jobs of Google apps, LMK on small images): at least
    // 20 s, then until the 1-minute load average is below the number of cores (at most 3 minutes).
    const settled = Date.now();
    run(tools.adb, ['-s', d.serial, 'shell', 'sleep 20']);
    let load;
    for (;;) {
        load = Number.parseFloat(shell(d.serial, 'cat /proc/loadavg'));
        if (!(load >= CORES) || Date.now() - settled > 180_000) break;
        run(tools.adb, ['-s', d.serial, 'shell', 'sleep 5']);
    }
    d.abis = shell(d.serial, 'getprop ro.product.cpu.abilist').trim();
    if (d.api === null) d.api = Number(shell(d.serial, 'getprop ro.build.version.sdk').trim());
    info('booted', `${d.serial} API ${d.api} (${d.abis}) ${attached ? 'attached' : `in ${Math.round((settled - t) / 1000)} s`}, settled in ${Math.round((Date.now() - settled) / 1000)} s (load ${load})`);
}

/** --serial: the devices must be connected emulators without AutoJs6 and the plugins of [pack]. */
function attach(pack) {
    const connected = run(tools.adb, ['devices']).out;
    for (const d of devices) {
        if (!d.serial.startsWith('emulator-')) throw new Error(`${d.serial} is not an emulator`);
        if (!connected.includes(`${d.serial}\tdevice`)) throw new Error(`${d.serial} is not connected (adb devices)`);
    }
    for (const d of devices) {
        boot(d, Date.now());
        const present = [HOST, ...pack.plugins.map(p => p.packageName)].filter(p => isInstalled(d.serial, p));
        if (present.length > 0) throw new Error(`${d.serial} is not fresh: ${present.map(shortName).join(', ')} installed`);
    }
    apis = devices.map(d => d.api);
}

async function setUp() {
    const connected = run(tools.adb, ['devices']).out;
    for (const d of devices) {
        if (connected.includes(`${d.serial}\t`)) throw new Error(`${d.serial} is connected already; choose another --port`);
        const image = systemImage(sdkRoot, d.api);
        if (!image) throw new Error(`no google_apis image of API ${d.api} in ${sdkRoot}`);
        const created = run(tools.avdmanager, ['create', 'avd', '-n', d.avd, '-k', image, '-d', 'pixel_6', '--force'], { input: 'no\n', timeout: 300_000 });
        const config = path.join(avdHome, `${d.avd}.avd`, 'config.ini');
        if (created.code !== 0 || !existsSync(config)) throw new Error(`avdmanager could not create ${d.avd}: ${created.out.trim().split('\n').pop()}`);
        // 4 GB and 4 cores: with the image defaults, an API 24 emulator can take minutes to install AutoJs6 after its first boot.
        const ini = readFileSync(config, 'utf8')
            .replace(/^hw\.ramSize=.*$/m, 'hw.ramSize=4096M')
            .split(/\r?\n/)
            .filter(line => line !== '' && !line.startsWith('hw.cpu.ncore='));
        writeFileSync(config, [...ini, `hw.cpu.ncore=${CORES}`, ''].join('\n'));
        const log = openSync(path.join(work, `${d.avd}.log`), 'w');
        d.started = Date.now();
        d.process = spawn(tools.emulator, ['-avd', d.avd, '-port', String(d.port), '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-wipe-data', '-gpu', 'swiftshader_indirect'], {
            stdio: ['ignore', log, log],
            detached: !windows,
            windowsHide: true,
        });
        info('emulator', `${d.serial} ${image}, AVD ${d.avd}`);
    }
    for (const d of devices) boot(d, d.started);
}

async function tearDown() {
    for (const d of devices) {
        if (values.keep || attached) continue;
        run(tools.adb, ['-s', d.serial, 'emu', 'kill'], { timeout: 30_000 });
        if (d.process && d.process.exitCode === null) {
            const deadline = Date.now() + 60_000;
            while (d.process.exitCode === null && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 1000));
            if (d.process.exitCode === null) d.process.kill();
        }
        run(tools.avdmanager, ['delete', 'avd', '-n', d.avd], { timeout: 120_000 });
        rmSync(path.join(avdHome, `${d.avd}.avd`), { recursive: true, force: true });
        rmSync(path.join(avdHome, `${d.avd}.ini`), { force: true });
    }
    rmSync(work, { recursive: true, force: true });
}

/** A copy of the pack in which [names] are manifest-only (their packages left out). */
async function manifestOnlyCopy(file, names) {
    const source = await lib.FileSource.open(file);
    try {
        const inspected = await lib.inspectSource(source);
        if (inspected.problems.length > 0) throw new Error(`the pack has problems: ${inspected.problems.map(p => p.code).join(', ')}`);
        const m = inspected.manifest;
        const wanted = new Set(names.map(fullName));
        const manifest = { ...m, plugins: m.plugins.map(p => (wanted.has(p.packageName) ? { ...p, apk: null } : p)) };
        const listed = lib.listedEntries(manifest);
        const contents = new Map();
        let i = 0;
        for (const name of listed.keys()) {
            const target = path.join(work, `entry-${i++}`);
            await lib.extractEntry(source, inspected.verified.get(name), listed.get(name), target);
            contents.set(name, { file: target });
        }
        const out = path.join(work, path.basename(file).replace(/\.aj6pack$/, '-manifest-only.aj6pack'));
        await lib.writePack(out, manifest, contents);
        return out;
    } finally {
        await source.close();
    }
}

function deployEnv(password) {
    const env = { ...process.env, AUTOJS6_COMPANION_CACHE: path.join(work, 'cache') };
    delete env.AUTOJS6_COMPANION_PASSWORD;
    if (password) env.AUTOJS6_COMPANION_PASSWORD = password;
    return env;
}

function deployArgs(pack) {
    const args = [path.join(root, 'dist', 'cli.js'), 'deploy', pack, ...devices.flatMap(d => ['--serial', d.serial]), '--host-apk', values['host-apk'], '--adb', tools.adb, streaming ? '--events' : '--json'];
    if (values['plugin-settings'] !== undefined) args.push('--plugin-settings', values['plugin-settings']);
    if (values['no-plugin-settings']) args.push('--no-plugin-settings');
    return args;
}

/** The result of a deploy run: the report from --json or from the result line of the stream (checked with checkStream). */
function finishRun(code, stdout, stderr, t, cancelled) {
    const out = (stdout ?? '').replace(/\r\n/g, '\n');
    const err = (stderr ?? '').replace(/\r\n/g, '\n');
    const result = { code, json: null, stream: null, stderr: err, raw: `${out}${err}`, seconds: Math.round((Date.now() - t) / 1000) };
    if (streaming) {
        result.stream = checkStream(out, devices.map(d => d.serial), cancelled);
        result.json = result.stream.report;
    } else {
        try {
            result.json = JSON.parse(out);
        } catch {
            // Reported below.
        }
    }
    return result;
}

function deploy(pack, password) {
    const t = Date.now();
    const r = spawnSync(process.execPath, deployArgs(pack), { encoding: 'utf8', env: deployEnv(password), timeout: 3_600_000, maxBuffer: 64 * 1024 * 1024 });
    return finishRun(r.status, r.stdout, r.stderr, t, false);
}

/**
 * --cancel: a deploy that gets a line `cancel` on its standard input when the first plugin install begins on any device
 * (the install event comes before the install). The standard input stays open until the process ends, as an IDE keeps
 * it. `asked` says when and where the cancel was asked for (null when no plugin install began).
 */
function cancelledDeploy(pack, password) {
    return new Promise((resolve, reject) => {
        const t = Date.now();
        const child = spawn(process.execPath, deployArgs(pack), { env: deployEnv(password), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        const out = [];
        const err = [];
        let asked = null;
        child.stdin.on('error', () => undefined);
        child.stderr.on('data', chunk => err.push(chunk));
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('line', line => {
            out.push(line);
            if (asked) return;
            let e;
            try {
                e = JSON.parse(line);
            } catch {
                return;
            }
            if (e.type === 'install' && e.packageName !== HOST) {
                asked = { serial: e.serial, packageName: e.packageName, seconds: Math.round((Date.now() - t) / 1000) };
                child.stdin.write('cancel\n');
            }
        });
        const read = new Promise(done => lines.on('close', done));
        const timer = setTimeout(() => child.kill(), 3_600_000);
        child.on('error', reject);
        child.on('exit', async code => {
            clearTimeout(timer);
            await read;
            child.stdin.destroy();
            resolve({ ...finishRun(code, out.join('\n'), Buffer.concat(err).toString('utf8'), t, true), asked });
        });
    });
}

/** The PASS / FAIL line of the stream of a run (with --events). */
function checkRunStream(name, r) {
    if (!r.stream) return;
    report(r.stream.problems.length === 0, `${name}-events`, r.stream.problems.length > 0 ? r.stream.problems.join('; ') : `${r.stream.lines.length} lines; ${streamCounts(r.stream.counts)}`);
}

/** The cancelled run: exit 32, every device cancelled, a cancel line, the message on stderr, the last line exit 32. */
function checkCancelRun(r) {
    report(r.asked !== null, 'cancel-asked', r.asked ? `when ${shortName(r.asked.packageName)} began installing on ${r.asked.serial}, ${r.asked.seconds} s after the start` : 'no plugin install began');
    const summary = r.json?.summary;
    report(r.code === 32 && summary?.cancelled === devices.length, 'deploy-cancel', `exit ${r.code} in ${r.seconds} s, ${summary ? JSON.stringify(summary) : 'no report'}`);
    const last = r.stream?.lines.at(-1);
    const cancelLine = r.stream?.lines.find(l => l.type === 'cancel');
    report(
        last?.exitCode === 32 && cancelLine?.serial === null && r.stderr.includes(`${cancelLine?.message}\n`),
        'cancel-output',
        `result line exit ${last?.exitCode}; cancel line "${cancelLine?.message}" ${r.stderr.includes(`${cancelLine?.message}\n`) ? 'also' : 'not'} on stderr`,
    );
}

/**
 * A device after the cancelled run: cancelled; what the report installed is installed in its version with its APK (the
 * install under way finished), the rest is absent (at least one plugin left out); no inbox, no task, no inbox file.
 */
function checkCancelled(d, r) {
    const dev = r.json?.devices?.find(x => x.serial === d.serial);
    const tag = `cancel-${d.serial}`;
    if (!report(!!dev && dev.status === 'cancelled', `${tag} status`, dev ? `${dev.status}; not done: ${dev.undone.join('; ') || 'none'}` : 'missing')) return;
    const items = [{ pkg: HOST, outcome: dev.host?.outcome, versionCode: dev.host?.versionCode }, ...dev.plugins.map(p => ({ pkg: p.packageName, outcome: p.outcome, versionCode: p.target?.versionCode }))];
    const wrong = [];
    const installed = [];
    const absent = [];
    for (const item of items) {
        const v = installedVersion(d.serial, item.pkg);
        const present = isInstalled(d.serial, item.pkg);
        if (item.outcome === 'INSTALLED') {
            installed.push(shortName(item.pkg));
            if (!present || v !== item.versionCode) wrong.push(`${shortName(item.pkg)} installed ${v} (${present ? 'with' : 'without'} APK), the report says ${item.versionCode}`);
        } else {
            absent.push(`${shortName(item.pkg)}:${item.outcome}`);
            if (present) wrong.push(`${shortName(item.pkg)} ${item.outcome} but installed ${v}`);
        }
    }
    const leftOut = dev.plugins.filter(p => p.outcome === 'CANCELLED').length;
    report(wrong.length === 0 && leftOut > 0, `${tag} packages`, wrong.length > 0 ? wrong.join('; ') : `installed ${installed.join(', ') || 'none'}; absent ${absent.join(', ')}`);
    const external = shell(d.serial, `ls /sdcard/Android/data/${HOST}/files/companion/inbox 2>/dev/null`).trim();
    const priv = shell(d.serial, `run-as ${HOST} ls no_backup/companion/inbox 2>/dev/null`).trim();
    report(
        dev.inbox === null && dev.task === null && external === '' && priv === '',
        `${tag} no-inbox-no-task`,
        `inbox ${dev.inbox ? dev.inbox.route : 'none'}, task ${dev.task ? dev.task.state : 'none'}; files left: ${[external, priv].filter(Boolean).join(' ') || 'none'}`,
    );
}

/** The deploy after the cancelled one: what the cancelled run installed is skipped, the rest installed. */
function checkCompleted(d, cancelled, r) {
    const before = cancelled.json?.devices?.find(x => x.serial === d.serial);
    const dev = r.json?.devices?.find(x => x.serial === d.serial);
    if (!before || !dev) return;
    const pairs = [[HOST, before.host?.outcome, dev.host?.outcome], ...dev.plugins.map(p => [p.packageName, before.plugins.find(x => x.packageName === p.packageName)?.outcome, p.outcome])];
    const wrong = pairs.filter(([, was, now]) => (was === 'INSTALLED' ? now !== 'SKIPPED' : now !== 'INSTALLED'));
    report(
        wrong.length === 0,
        `after-cancel-${d.serial} completed`,
        wrong.length > 0 ? wrong.map(([pkg, was, now]) => `${shortName(pkg)} ${was} -> ${now}`).join('; ') : `${pairs.filter(([, was]) => was === 'INSTALLED').length} skipped, ${pairs.filter(([, was]) => was !== 'INSTALLED').length} installed`,
    );
}

function focus(serial) {
    const out = shell(serial, 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"');
    const m = /mCurrentFocus=Window\{\S+ \S+ ([^}\s]+)\}/.exec(out);
    return m ? m[1] : out.trim().split('\n')[0]?.trim() ?? 'unknown';
}

function checkDevice(d, r, pack, password, again) {
    const dev = r.json?.devices?.find(x => x.serial === d.serial);
    const tag = again ? `again-${d.serial}` : d.serial;
    if (!report(!!dev && dev.status === 'done', `${tag} status`, dev ? `${dev.status}${dev.error ? ` (${dev.error.step}: ${dev.error.message})` : ''}${dev.undone.length ? `; not done: ${dev.undone.join('; ')}` : ''}` : 'missing')) return;
    const host = installedVersion(d.serial, HOST);
    report(host === dev.host.versionCode || host === dev.host.installedVersionCode, `${tag} host`, `${dev.host.outcome}, installed ${host}`);
    if (again) report(dev.host.outcome === 'SKIPPED', `${tag} host-skipped`, dev.host.outcome);
    for (const p of pack.plugins) {
        const plan = dev.plugins.find(x => x.packageName === p.packageName);
        const v = installedVersion(d.serial, p.packageName);
        const how = `${plan.reason}/${plan.outcome}${plan.target?.abi ? ` ${plan.target.abi}` : ''}`;
        report(v !== null && v >= p.versionCode && (again ? plan.outcome === 'SKIPPED' : ['INSTALLED', 'SKIPPED'].includes(plan.outcome)), `${tag} plugin-${p.packageName.slice(PREFIX.length)}`, `${how}, installed ${v}, on the device ${plan.onDevice ? `${plan.onDevice.outcome} ready ${plan.onDevice.ready} switch ${plan.onDevice.enabled}` : '-'}`);
    }
    const res = dev.result;
    report(dev.task?.code === 'OK' && res?.welcomeMarked === true, `${tag} task`, `${dev.task?.code} in ${Math.round((dev.task?.durationMs ?? 0) / 1000)} s, welcome marked ${res?.welcomeMarked}`);
    const s = res?.settings;
    report(
        s?.state === 'DONE' && (password ? s.password === 'used' : s.password === 'none') && s.undoAvailable === true,
        `${tag} settings`,
        `${s?.categories?.length} categories, ${s?.plugins?.length} plugins, left out ${JSON.stringify(s?.leftOut)}, locked ${JSON.stringify(s?.locked)}, password ${s?.password}, undo ${s?.undoAvailable}`,
    );
    if (requestedPlugins !== null) {
        const written = (s?.imported?.plugins ?? []).map(p => p.packageName);
        report(
            expectedPluginSettings(requestedPlugins, s) && written.every(p => (s?.plugins ?? []).includes(p)) && (dev.apply?.plugins ?? []).length === requestedPlugins.length,
            `${tag} plugin-settings`,
            `asked ${requestedPlugins.length}, imported ${JSON.stringify((s?.plugins ?? []).map(shortName))}, left out ${JSON.stringify((s?.leftOutPlugins ?? []).map(shortName))}, ignored ${JSON.stringify((s?.ignoredPlugins ?? []).map(shortName))}, plugin documents ${written.length}`,
        );
    }
    const files = res?.files ?? [];
    const outcomes = {};
    for (const f of files) outcomes[f.outcome] = (outcomes[f.outcome] ?? 0) + 1;
    report(
        files.length === (pack.files?.entries.length ?? 0) && files.every(f => (again ? ['UNCHANGED', 'SKIPPED'] : ['WRITTEN', 'UNCHANGED']).includes(f.outcome)),
        `${tag} files`,
        JSON.stringify(outcomes),
    );
    const storage = d.api >= 30 ? /allow/.test(shell(d.serial, `appops get ${HOST} MANAGE_EXTERNAL_STORAGE`)) : /WRITE_EXTERNAL_STORAGE: granted=true/.test(shell(d.serial, `dumpsys package ${HOST}`));
    report(storage, `${tag} storage-permission`, `${d.api >= 30 ? 'appops MANAGE_EXTERNAL_STORAGE' : 'pm WRITE_EXTERNAL_STORAGE'} ${storage ? 'granted' : 'missing'}; grants ${dev.grants.map(g => `${g.id}:${g.outcome}`).join(', ')}`);
    const external = shell(d.serial, `ls /sdcard/Android/data/${HOST}/files/companion/inbox 2>/dev/null`).trim();
    const priv = shell(d.serial, `run-as ${HOST} ls no_backup/companion/inbox 2>/dev/null`).trim();
    report(external === '' && priv === '', `${tag} inbox-empty`, `route ${dev.inbox?.route}, slim pack ${dev.inbox?.bytes} bytes; left: ${[external, priv].filter(Boolean).join(' ') || 'none'}`);
    const window = focus(d.serial);
    // An "Application Not Responding" window fails only when it belongs to AutoJs6 or a plugin of the pack;
    // one of another process (systemui on a busy emulator) is reported but not counted against the deploy.
    const anr = /Not Responding: (\S+?)\}?$/.exec(window)?.[1];
    const ours = anr !== undefined && (anr === HOST || (pack.plugins ?? []).some(p => p.packageName === anr));
    report(
        anr === undefined ? !/packageinstaller|permissioncontroller|Dialog|Alert/i.test(window) : !ours,
        `${tag} no-dialog`,
        `focus ${window}${anr !== undefined && !ours ? ' (not from AutoJs6 or a plugin of the pack)' : ''}`,
    );
}

function secretCheck(d, password) {
    if (!password) return;
    const log = run(tools.adb, ['-s', d.serial, 'logcat', '-d', '-b', 'all'], { timeout: 120_000 }).out;
    report(!log.includes(password), `${d.serial} logcat-has-no-password`, `${log.length} characters searched`);
}

/** The plugin settings asked for (full names), or null without --plugin-settings / --no-plugin-settings. */
const requestedPlugins = values['no-plugin-settings'] ? [] : values['plugin-settings'] !== undefined ? values['plugin-settings'].split(',').map(fullName) : null;
const shortName = name => (name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name);

let exit = 1;
let cancelText = '';
let firstText = '';
let againText = '';
let packFacts;
try {
    const password = values['password-file'] ? readFileSync(values['password-file'], 'utf8').split(/\r?\n/)[0] : null;
    let pack = path.resolve(values.pack);
    if (values['manifest-only']) {
        pack = await manifestOnlyCopy(pack, values['manifest-only'].split(','));
        info('manifest-only', `${values['manifest-only']} left out of the packages of a copy (${readFileSync(pack).length} bytes)`);
    }
    const inspected = await lib.inspectFile(pack);
    packFacts = inspected.manifest;
    const hostInfo = await (async () => {
        const s = await lib.FileSource.open(values['host-apk']);
        try {
            return await lib.readApkInfo(s);
        } finally {
            await s.close();
        }
    })();
    info('pack', `${path.basename(pack)} ${inspected.size} bytes, sha256 ${createHash('sha256').update(readFileSync(pack)).digest('hex').slice(0, 16)}, ${packFacts.plugins.length} plugins (${packFacts.plugins.filter(p => p.apk).length} embedded), settings ${packFacts.settings?.categories} categories sealed ${packFacts.settings?.sealed}, ${packFacts.permissions?.entries.length ?? 0} permissions, ${packFacts.files?.entries.length ?? 0} files`);
    info('host-apk', `${hostInfo.packageName} ${hostInfo.versionName} (${hostInfo.versionCode}), ${hostInfo.nativeAbis.join(', ') || 'no native code'}`);
    if (attached) attach(packFacts);
    else await setUp();
    const runs = [];

    let cancelled = null;
    if (values.cancel) {
        cancelled = await cancelledDeploy(pack, password);
        runs.push(cancelled);
        checkCancelRun(cancelled);
        checkRunStream('deploy-cancel', cancelled);
        if (cancelled.json) cancelText = lib.renderDeployText(cancelled.json);
        for (const d of devices) checkCancelled(d, cancelled);
    }

    const firstName = cancelled ? 'deploy-after-cancel' : 'deploy';
    const first = deploy(pack, password);
    runs.push(first);
    report(first.code === 0 && first.json !== null, firstName, `exit ${first.code} in ${first.seconds} s, ${first.json ? JSON.stringify(first.json.summary) : 'no report'}`);
    checkRunStream(firstName, first);
    if (first.json) firstText = lib.renderDeployText(first.json);
    for (const d of devices) checkDevice(d, first, packFacts, password, false);
    if (cancelled) for (const d of devices) checkCompleted(d, cancelled, first);

    const again = deploy(pack, password);
    runs.push(again);
    report(again.code === 0 && again.json !== null, 'deploy-again', `exit ${again.code} in ${again.seconds} s, ${again.json ? JSON.stringify(again.json.summary) : 'no report'}`);
    checkRunStream('deploy-again', again);
    if (again.json) againText = lib.renderDeployText(again.json);
    for (const d of devices) checkDevice(d, again, packFacts, password, true);
    for (const d of devices) secretCheck(d, password);
    report(!runs.some(r => password && r.raw.includes(password)), 'output-has-no-password', `${runs.length} runs, ${runs.reduce((n, r) => n + r.raw.length, 0)} characters of stdout and stderr searched`);
    exit = results.some(l => l.startsWith('FAIL')) ? 1 : 0;
} catch (error) {
    report(false, 'e2e', error instanceof Error ? error.message : String(error));
} finally {
    try {
        await tearDown();
        info('cleanup', attached ? 'emulators given with --serial left running (stopped by whoever started them)' : values.keep ? 'emulators and AVDs kept (--keep)' : `emulators stopped, AVDs ${devices.map(d => d.avd).join(', ')} deleted`);
    } catch (error) {
        report(false, 'cleanup', error.message);
        exit = 1;
    }
}

const failed = results.filter(l => l.startsWith('FAIL')).length;
console.log(`e2e: ${failed === 0 ? 'PASS' : 'FAIL'} (${failed} failed, ${Math.round((Date.now() - started) / 1000)} s)`);
if (!values['no-evidence']) {
    const day = new Date().toISOString().slice(0, 10);
    const kind = values.cancel ? '-cancel' : values.events ? '-events' : '';
    const name = `e2e-${day}-api${apis.join('-')}${values['manifest-only'] ? '-manifest-only' : ''}${requestedPlugins !== null ? '-plugin-settings' : ''}${kind}.md`;
    mkdirSync(values.evidence, { recursive: true });
    const where = attached ? devices.map(d => ` --serial ${d.serial}`).join('') : ` --api ${values.api}`;
    const env = [
        `- Date: ${new Date().toISOString()}; Node ${process.version}; ${process.platform} ${process.arch}`,
        `- adb: ${run(tools.adb, ['version']).out.split('\n')[0]}`,
        `- Emulators: ${devices.map(d => `${d.serial} API ${d.api} (${d.abis ?? '?'})`).join(', ')}${attached ? ' (started beforehand, given with --serial)' : ''}`,
        `- Command: \`scripts/e2e.mjs${where}${values.events && !values.cancel ? ' --events' : ''}${values.cancel ? ' --cancel' : ''}${values['manifest-only'] ? ` --manifest-only ${values['manifest-only']}` : ''}${values['plugin-settings'] !== undefined ? ` --plugin-settings ${values['plugin-settings']}` : ''}${values['no-plugin-settings'] ? ' --no-plugin-settings' : ''}${values['password-file'] ? ' --password-file <file>' : ''}\``,
    ];
    const cancelSection = values.cancel ? ['## Summary of the cancelled deploy', '', '```', cancelText.trimEnd(), '```', ''] : [];
    const body = [
        `# deploy end-to-end, ${day}, API ${apis.join(' / ')}`,
        '',
        'Generated by `scripts/e2e.mjs` (ROADMAP P7.7, P11.5). No password and no setting value appears here (R4).',
        '',
        '## Environment',
        '',
        ...env,
        '',
        '## Checks',
        '',
        '```',
        ...results,
        `e2e: ${failed === 0 ? 'PASS' : 'FAIL'} (${failed} failed)`,
        '```',
        '',
        ...cancelSection,
        values.cancel ? '## Summary of the deploy after the cancelled one' : '## Summary of the first deploy',
        '',
        '```',
        firstText.trimEnd(),
        '```',
        '',
        '## Summary of the second deploy (everything skipped or unchanged)',
        '',
        '```',
        againText.trimEnd(),
        '```',
        '',
    ];
    writeFileSync(path.join(values.evidence, name), body.join('\n'));
    console.log(`evidence: ${path.relative(root, path.join(values.evidence, name)).replace(/\\/g, '/')}`);
}
process.exit(exit === 0 && failed === 0 ? 0 : 1);
