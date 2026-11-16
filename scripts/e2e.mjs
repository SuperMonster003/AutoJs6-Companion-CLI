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
//   --evidence <dir>       where the report goes (default docs/evidence); --no-evidence writes none
//   --keep                 leave the emulators running and the AVDs in place
//   --self-check           only check this script's helpers (no SDK, no emulator; used by CI)
//
// Only the emulators it starts are touched (adb -s emulator-<port>, deploy --serial); AVDs it creates are named
// aj6c_e2e_api<level> and replaced when they exist. Output: PASS / FAIL lines with key numbers; no password and no
// setting value is printed (R4). Exit status 1 when a check failed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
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
    process.exit(results.some(l => l.startsWith('FAIL')) ? 1 : 0);
}

if (!values.pack || !values['host-apk']) {
    console.error('Usage: node scripts/e2e.mjs --pack <pack> --host-apk <apk> [--api 24,35] [--port 5742] [--password-file f] [--manifest-only p] [--keep]');
    process.exit(2);
}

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
const apis = values.api.split(',').map(Number);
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

const devices = apis.map((api, i) => ({ api, port: Number(values.port) + 2 * i, avd: `aj6c_e2e_api${api}`, serial: `emulator-${Number(values.port) + 2 * i}`, process: null }));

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
    for (const d of devices) {
        const t = d.started;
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
        info('booted', `${d.serial} API ${d.api} (${d.abis}) in ${Math.round((settled - t) / 1000)} s, settled in ${Math.round((Date.now() - settled) / 1000)} s (load ${load})`);
    }
}

async function tearDown() {
    for (const d of devices) {
        if (values.keep) continue;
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

function deploy(pack, password) {
    const env = { ...process.env, AUTOJS6_COMPANION_CACHE: path.join(work, 'cache') };
    delete env.AUTOJS6_COMPANION_PASSWORD;
    if (password) env.AUTOJS6_COMPANION_PASSWORD = password;
    const t = Date.now();
    const args = [path.join(root, 'dist', 'cli.js'), 'deploy', pack, ...devices.flatMap(d => ['--serial', d.serial]), '--host-apk', values['host-apk'], '--adb', tools.adb, '--json'];
    if (values['plugin-settings'] !== undefined) args.push('--plugin-settings', values['plugin-settings']);
    if (values['no-plugin-settings']) args.push('--no-plugin-settings');
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 3_600_000, maxBuffer: 64 * 1024 * 1024 });
    let json = null;
    try {
        json = JSON.parse(r.stdout);
    } catch {
        // Reported below.
    }
    return { code: r.status, json, progress: (r.stderr ?? '').replace(/\r\n/g, '\n').trim().split('\n').filter(Boolean), seconds: Math.round((Date.now() - t) / 1000) };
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
    report(!/packageinstaller|permissioncontroller|Dialog|Alert/i.test(window), `${tag} no-dialog`, `focus ${window}`);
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
    await setUp();

    const first = deploy(pack, password);
    report(first.code === 0 && first.json !== null, 'deploy', `exit ${first.code} in ${first.seconds} s, ${first.json ? JSON.stringify(first.json.summary) : 'no JSON'}`);
    if (first.json) firstText = lib.renderDeployText(first.json);
    for (const d of devices) checkDevice(d, first, packFacts, password, false);

    const again = deploy(pack, password);
    report(again.code === 0 && again.json !== null, 'deploy-again', `exit ${again.code} in ${again.seconds} s, ${again.json ? JSON.stringify(again.json.summary) : 'no JSON'}`);
    if (again.json) againText = lib.renderDeployText(again.json);
    for (const d of devices) checkDevice(d, again, packFacts, password, true);
    for (const d of devices) secretCheck(d, password);
    report(![first, again].some(r => password && JSON.stringify(r.json ?? {}).includes(password)), 'output-has-no-password');
    exit = results.some(l => l.startsWith('FAIL')) ? 1 : 0;
} catch (error) {
    report(false, 'e2e', error instanceof Error ? error.message : String(error));
} finally {
    try {
        await tearDown();
        info('cleanup', values.keep ? 'emulators and AVDs kept (--keep)' : `emulators stopped, AVDs ${devices.map(d => d.avd).join(', ')} deleted`);
    } catch (error) {
        report(false, 'cleanup', error.message);
        exit = 1;
    }
}

const failed = results.filter(l => l.startsWith('FAIL')).length;
console.log(`e2e: ${failed === 0 ? 'PASS' : 'FAIL'} (${failed} failed, ${Math.round((Date.now() - started) / 1000)} s)`);
if (!values['no-evidence']) {
    const day = new Date().toISOString().slice(0, 10);
    const name = `e2e-${day}-api${apis.join('-')}${values['manifest-only'] ? '-manifest-only' : ''}${requestedPlugins !== null ? '-plugin-settings' : ''}.md`;
    mkdirSync(values.evidence, { recursive: true });
    const env = [
        `- Date: ${new Date().toISOString()}; Node ${process.version}; ${process.platform} ${process.arch}`,
        `- adb: ${run(tools.adb, ['version']).out.split('\n')[0]}`,
        `- Emulators: ${devices.map(d => `${d.serial} API ${d.api} (${d.abis ?? '?'})`).join(', ')}`,
        `- Command: \`scripts/e2e.mjs --api ${values.api}${values['manifest-only'] ? ` --manifest-only ${values['manifest-only']}` : ''}${values['plugin-settings'] !== undefined ? ` --plugin-settings ${values['plugin-settings']}` : ''}${values['no-plugin-settings'] ? ' --no-plugin-settings' : ''}${values['password-file'] ? ' --password-file <file>' : ''}\``,
    ];
    const body = [
        `# deploy end-to-end, ${day}, API ${apis.join(' / ')}`,
        '',
        'Generated by `scripts/e2e.mjs` (ROADMAP P7.7). No password and no setting value appears here (R4).',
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
        '## Summary of the first deploy',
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
