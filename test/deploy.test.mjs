// deploy (ROADMAP P7.5) without devices: the APK manifest reader, the plans of AutoJs6 and of the plugins (the rules
// of the app's CompanionPackPlanner), the grants of appendix G, the client of the unattended entry, and whole
// deployments on fake devices (test/helpers/fake-adb.mjs): two devices in parallel by both inbox routes (Q26 A), the
// slim pack (T16), the password file (D9, R4), skips on a second run, failures and their exit statuses (30, 31), the
// dry run, the options, and cancelling (P11.3).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    Adb,
    BufferSource,
    deploy,
    checkApkSignature,
    EntryClient,
    EntryContractError,
    EXIT,
    FileSource,
    grantFailed,
    grantPlan,
    inspectSource,
    main,
    planHost,
    planPlugin,
    planPlugins,
    readApkInfo,
    readDirectory,
    readEntryBytes,
    withAccessibilityService,
    writePack,
} from '../dist/index.js';
import { buildSignedApk, OTHER_CERTIFICATE } from './helpers/apk.mjs';
import { FakeAdb, fakeDevice } from './helpers/fake-adb.mjs';
import { buildZip } from './helpers/zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(here, 'fixtures', 'samples', 'valid-full.aj6pack');
const PREFIX = 'io.github.supermonster003.autojs6.plugin.';
const INSTALLER = `${PREFIX}three.setup.installer`;
const PINYIN = `${PREFIX}pinyin4j`;
const MACAW = `${PREFIX}three.macaw.speech`;
const HOST = 'org.autojs.autojs6';
const OFFICIAL = '31a681fcfffb3e428420cae280ded89292b12a3b0f59e19b7a73e32a8ae4c213';
// A password with characters that must reach the device unchanged and never the output (R4).
const SECRET = 'pa\u00df-W\u00f6rt 7:x';

const temps = [];
after(async () => {
    for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function tempDir() {
    const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-deploy-'));
    temps.push(dir);
    return dir;
}

const sha256 = data => createHash('sha256').update(data).digest('hex');

const APKS = {
    host: buildSignedApk({ packageName: HOST, versionCode: 6641, versionName: '6.8.1' }),
    installer: buildSignedApk({ packageName: INSTALLER, versionCode: 149, versionName: '1.2.2' }),
    macaw64: buildSignedApk({ packageName: MACAW, versionCode: 191, versionName: '1.6.0', abis: ['x86_64'] }),
    macaw86: buildSignedApk({ packageName: MACAW, versionCode: 191, versionName: '1.6.0', abis: ['x86'] }),
    pinyin: buildSignedApk({ packageName: PINYIN, versionCode: 40, versionName: '1.4.0' }),
};

/** A pack from valid-full's settings and files with official (test) packages: AutoJs6, 3-Setup Installer, 3-Macaw Speech (x86_64 only), Pinyin4j (manifest-only). */
async function makePack(options = {}) {
    const source = await FileSource.open(SAMPLE);
    const inspected = await inspectSource(source);
    const m = inspected.manifest;
    const contents = new Map();
    for (const [name, entry] of inspected.verified) {
        if ((name === 'settings/archive.zip' && options.settings !== false) || name.startsWith('files/')) contents.set(name, await readEntryBytes(source, entry, 1 << 20));
    }
    await source.close();
    const blob = (file, data) => ({ file, sha256: sha256(data), sizeBytes: data.length });
    if (options.settingsArchive) contents.set('settings/archive.zip', options.settingsArchive);
    const archive = options.settingsArchive ? blob('settings/archive.zip', options.settingsArchive) : {};
    const host = options.host === false ? null : (options.hostApk ?? APKS.host);
    const manifest = {
        ...m,
        host: { ...m.host, abis: [], apk: host ? blob('host/autojs6-v6.8.1-universal.apk', host) : null },
        settings: options.settings === false ? null : { ...m.settings, ...archive, passwordSlot: options.passwordSlot ?? true, sealed: options.passwordSlot ?? true },
        plugins: [
            { ...m.plugins[2], apk: null },
            { ...m.plugins[0], apk: blob(`plugins/${INSTALLER}/base.apk`, options.installerApk ?? APKS.installer) },
            {
                packageName: MACAW,
                title: '3-Macaw Speech',
                versionCode: 191,
                versionName: '1.6.0',
                abis: ['x86_64'],
                minSdk: 24,
                requiresHostVersion: null,
                signerSha256: [OFFICIAL],
                apk: blob(`plugins/${MACAW}/base.apk`, APKS.macaw64),
            },
        ],
    };
    if (host) contents.set(manifest.host.apk.file, host);
    contents.set(manifest.plugins[1].apk.file, options.installerApk ?? APKS.installer);
    contents.set(manifest.plugins[2].apk.file, APKS.macaw64);
    const file = path.join(await tempDir(), 'test.aj6pack');
    await writePack(file, manifest, contents);
    return file;
}

/** A fake official index with 3-Macaw Speech 1.6.0 (x86_64 and x86 packages) and Pinyin4j 1.4.0. */
function fakeIndex() {
    const files = new Map();
    const target = (pkg, versionCode, versionName, name, data) => {
        const url = `https://example.invalid/${name}`;
        files.set(url, data);
        return { packageName: pkg, versionCode, versionName, name, url, sha256: sha256(data), sizeBytes: data.length, signerSha256: [OFFICIAL] };
    };
    const releases = {
        [MACAW]: { versionCode: 191, versionName: '1.6.0', abis: ['x86_64', 'x86'], targets: { x86_64: target(MACAW, 191, '1.6.0', 'macaw-x86_64.apk', APKS.macaw64), x86: target(MACAW, 191, '1.6.0', 'macaw-x86.apk', APKS.macaw86) } },
        [PINYIN]: { versionCode: 40, versionName: '1.4.0', abis: null, targets: { any: target(PINYIN, 40, '1.4.0', 'pinyin.apk', APKS.pinyin) } },
    };
    const index = {
        requests: [],
        userAgent: 'test',
        fetch: async url => {
            index.requests.push(url);
            const data = files.get(url);
            return data ? new Response(data, { status: 200, headers: { ETag: '"e"', 'Content-Length': String(data.length) } }) : new Response('', { status: 404 });
        },
        latestReleases: async () =>
            new Map(Object.entries(releases).map(([pkg, r]) => [pkg, { packageName: pkg, title: pkg, versionCode: r.versionCode, versionName: r.versionName, requiresHostVersion: null, supportedAbis: r.abis, assets: [] }])),
        retiredPackages: async () => new Map(),
        releaseManifest: async () => null,
        resolve: async (pkg, versionCode, abis) => {
            const r = releases[pkg];
            if (!r || r.versionCode !== versionCode) return null;
            const t = r.targets.any ?? r.targets[abis.find(a => r.targets[a])];
            return { manifest: {}, target: t };
        },
    };
    return index;
}

async function runCli(argv, devices, options = {}) {
    const fake = new FakeAdb(devices);
    options.wrap?.(fake);
    const out = [];
    const err = [];
    const cache = await tempDir();
    const index = options.index ?? fakeIndex();
    const code = await main(argv, {
        stdout: t => out.push(t),
        stderr: t => err.push(t),
        env: { AUTOJS6_COMPANION_CACHE: cache, ...(options.env ?? {}) },
        version: '1.0.0',
        adb: new Adb(fake),
        index,
        delay: async () => undefined,
        nonce: () => 'n0',
        statusWaitMs: 1,
        inboxPollMs: 1,
        readPassword: options.readPassword,
        ...(options.io ?? {}),
    });
    return { code, stdout: out.join(''), stderr: err.join(''), chunks: out, fake, index };
}

/** The lines of --events, each parsed on its own; every write is one whole line. */
function streamLines(r) {
    for (const chunk of r.chunks) assert.ok(chunk.endsWith('\n') && chunk.indexOf('\n') === chunk.length - 1, `one line per write: ${chunk}`);
    return r.chunks.map(chunk => JSON.parse(chunk));
}

/** [value] without the durations, which differ from run to run. */
function withoutDurations(value) {
    return JSON.parse(JSON.stringify(value, (key, v) => (key === 'durationMs' ? 0 : v)));
}

const SETTING_SECRET = 'SETTING-VALUE-5c1d9e';

/** The settings archive of valid-full with a string value ([SETTING_SECRET]) that must never be printed (R4). */
async function secretSettingsArchive() {
    const source = await FileSource.open(SAMPLE);
    const inspected = await inspectSource(source);
    const archive = new BufferSource(await readEntryBytes(source, inspected.verified.get('settings/archive.zip'), 1 << 20));
    await source.close();
    const entries = [];
    for (const entry of (await readDirectory(archive)).entries) {
        const data =
            entry.name === 'categories/general.json'
                ? Buffer.from(JSON.stringify({ id: 'general', stores: { default: { k_general: { t: 'string', v: SETTING_SECRET } } } }))
                : await readEntryBytes(archive, entry, 1 << 20);
        entries.push({ name: entry.name, data, method: 8 });
    }
    return buildZip(entries);
}

test('readApkInfo: package, versionCode, versionName, minSdk and native ABIs from binary XML (UTF-8 and UTF-16 pools)', async () => {
    for (const utf8 of [true, false]) {
        const apk = buildSignedApk({ packageName: MACAW, versionCode: 191, versionName: '1.6.0', minSdk: 26, abis: ['x86_64', 'arm64-v8a'], utf8 });
        assert.deepEqual(await readApkInfo(new BufferSource(apk)), { packageName: MACAW, versionCode: 191, versionName: '1.6.0', minSdk: 26, nativeAbis: ['x86_64', 'arm64-v8a'] });
        assert.equal((await checkApkSignature(new BufferSource(apk))).status, 'official');
    }
    const other = buildSignedApk({ packageName: PINYIN, versionCode: 40, certificate: OTHER_CERTIFICATE });
    assert.equal((await checkApkSignature(new BufferSource(other))).status, 'unofficial');
    await assert.rejects(readApkInfo(new BufferSource(Buffer.from('not a zip at all, not even close to one'))), /not a zip/);
});

const plugin = (overrides = {}) => ({
    packageName: MACAW,
    title: '3-Macaw Speech',
    versionCode: 191,
    versionName: '1.6.0',
    abis: ['x86_64'],
    minSdk: 24,
    requiresHostVersion: null,
    signerSha256: [OFFICIAL],
    apk: { file: `plugins/${MACAW}/base.apk`, sha256: 'a'.repeat(64), sizeBytes: 10 },
    ...overrides,
});
const device64 = { sdk: 35, abis: ['x86_64', 'arm64-v8a'], hostVersionCode: 6641 };
const device86 = { sdk: 24, abis: ['x86'], hostVersionCode: 6641 };
const release = (versionCode, abis = [], extra = {}) => ({ versionCode, versionName: `v${versionCode}`, abis, minSdk: null, requiresHostVersion: null, ...extra });
const choices = { latest: false, plugins: true };

test('plugin plans follow the order of checks of the app planner (pack-format-v1.md section 7)', () => {
    const p = (pl, device, installed, index, ch = choices, embedded, replacement = null) => planPlugin(pl, device, installed, index, ch, embedded, replacement);
    const index = { releases: new Map([[MACAW, [release(195, ['x86_64', 'x86']), release(191, ['x86_64', 'x86'])]]]) };
    assert.deepEqual([p(plugin(), device64).action, p(plugin(), device64).reason, p(plugin(), device64).target.source], ['INSTALL', 'PACK_VERSION', 'pack']);
    assert.equal(p(plugin(), device64, { versionCode: 191, official: true }).reason, 'INSTALLED_SAME');
    assert.equal(p(plugin(), device64, { versionCode: 200, official: null }).reason, 'INSTALLED_NEWER');
    assert.equal(p(plugin(), device64, { versionCode: 100, official: false }).reason, 'INSTALLED_UNOFFICIAL');
    assert.equal(p(plugin({ signerSha256: ['b'.repeat(64)] }), device64).reason, 'UNOFFICIAL_SIGNER');
    assert.equal(p(plugin(), device64, undefined, null, choices, { official: false, packageName: MACAW, versionCode: 191 }).reason, 'UNOFFICIAL_PACKAGE');
    assert.equal(p(plugin(), device64, undefined, null, choices, { official: true, packageName: PINYIN, versionCode: 191 }).reason, 'PACKAGE_MISMATCH');
    // --latest (D11): the newest applicable release; not below the installed version (R7).
    const latest = p(plugin(), device64, { versionCode: 191, official: true }, index, { latest: true, plugins: true });
    assert.deepEqual([latest.action, latest.reason, latest.target.versionCode, latest.target.abi], ['DOWNLOAD', 'LATEST', 195, 'x86_64']);
    assert.equal(p(plugin(), device64, { versionCode: 195, official: true }, index, { latest: true, plugins: true }).reason, 'INSTALLED_SAME');
    // The hint of a newer release without --latest.
    assert.deepEqual(p(plugin(), device64, undefined, index).latest, { versionCode: 195, versionName: 'v195' });
    // ABI mismatch: the same version from the index, else the newest applicable; without index NOT_APPLICABLE.
    const abi = p(plugin(), device86, undefined, index);
    assert.deepEqual([abi.action, abi.reason, abi.target.versionCode, abi.target.abi], ['DOWNLOAD', 'ABI_MISMATCH', 191, 'x86']);
    assert.equal(p(plugin(), device86, undefined, null).reason, 'ABI');
    assert.equal(p(plugin({ minSdk: 36 }), device64).reason, 'MIN_SDK');
    assert.equal(p(plugin({ requiresHostVersion: 7000 }), device64).reason, 'HOST_VERSION');
    // Manifest-only: offline, not in the index, the pinned version, or not applicable.
    const only = plugin({ apk: null, abis: [] });
    assert.equal(p(only, device64, undefined, null).reason, 'OFFLINE');
    assert.equal(p(only, device64, undefined, { releases: new Map() }).reason, 'NOT_IN_INDEX');
    const pinned = p(only, device64, undefined, index);
    assert.deepEqual([pinned.action, pinned.reason, pinned.target.versionCode], ['DOWNLOAD', 'MANIFEST_ONLY', 191]);
    assert.equal(p(only, { ...device64, abis: ['mips'] }, undefined, index).reason, 'ABI');
    assert.equal(p(plugin(), device64, undefined, null, { latest: false, plugins: false }).action, 'EXCLUDED');
    // Q18 A: a retired name is planned like any other, with the replacement named.
    assert.deepEqual([p(plugin(), device64, undefined, null, choices, undefined, PINYIN).action, p(plugin(), device64, undefined, null, choices, undefined, PINYIN).replacement], ['INSTALL', PINYIN]);
});

test('plugin plans put 3-Setup Installer first (T7); the host plan never downgrades (T18, R7)', () => {
    const manifest = { plugins: [plugin(), plugin({ packageName: INSTALLER, abis: [], apk: { file: `plugins/${INSTALLER}/base.apk`, sha256: 'c'.repeat(64), sizeBytes: 3 } })] };
    assert.deepEqual(
        planPlugins(manifest, device64, new Map(), null, choices, new Map(), new Map()).map(x => x.packageName),
        [INSTALLER, MACAW],
    );
    const candidate = { source: 'pack', packageName: HOST, versionCode: 6641, versionName: '6.8.1', official: true };
    assert.deepEqual([planHost(HOST, candidate, null).action, planHost(HOST, candidate, null).reason], ['INSTALL', 'NOT_INSTALLED']);
    assert.equal(planHost(HOST, candidate, 6600).reason, 'OLDER');
    assert.equal(planHost(HOST, candidate, 6641).reason, 'INSTALLED_SAME');
    assert.equal(planHost(HOST, candidate, 6700).reason, 'INSTALLED_NEWER');
    assert.deepEqual([planHost(HOST, null, 6641).action, planHost(HOST, null, null).action], ['KEEP', 'MISSING']);
    assert.deepEqual([planHost(HOST, { ...candidate, official: false }, null).action, planHost(HOST, { ...candidate, official: false }, null).reason], ['MISSING', 'UNOFFICIAL_PACKAGE']);
});

test('grants of appendix G by API level; storage for files (T33); the accessibility service is added, not replaced', () => {
    const kinds = steps => steps.map(s => `${s.id}:${s.kind}${s.reason ? `:${s.reason}` : ''}:${s.commands.map(c => c.join(' ')).join(' & ')}`);
    assert.deepEqual(kinds(grantPlan({ ids: ['post_notifications', 'shizuku', 'notification_access'], accessibility: true, storageForFiles: true, pkg: HOST, sdk: 24 })), [
        'post_notifications:not-needed:',
        'shizuku:on-device:',
        'notification_access:on-device:',
        `all_files_access:adb:files:pm grant ${HOST} android.permission.READ_EXTERNAL_STORAGE & pm grant ${HOST} android.permission.WRITE_EXTERNAL_STORAGE`,
        'accessibility_service:accessibility:',
    ]);
    assert.deepEqual(kinds(grantPlan({ ids: ['post_notifications', 'all_files_access', 'usage_stats'], accessibility: false, storageForFiles: true, pkg: HOST, sdk: 35 })), [
        `post_notifications:adb:pm grant ${HOST} android.permission.POST_NOTIFICATIONS`,
        `all_files_access:adb:appops set ${HOST} MANAGE_EXTERNAL_STORAGE allow`,
        `usage_stats:adb:appops set ${HOST} GET_USAGE_STATS allow`,
    ]);
    assert.deepEqual(withAccessibilityService('null', HOST), { value: `${HOST}/org.autojs.autojs.core.accessibility.AccessibilityServiceUsher`, already: false });
    assert.deepEqual(withAccessibilityService('a/b.C:x/y.Z', HOST).value.split(':').length, 3);
    assert.equal(withAccessibilityService(`a/b.C:${HOST}/org.autojs.autojs.core.accessibility.AccessibilityServiceUsher`, HOST).already, true);
    assert.equal(grantFailed(0, ''), false);
    assert.equal(grantFailed(0, 'Exception occurred while executing: java.lang.SecurityException'), true);
    assert.equal(grantFailed(255, ''), true);
});

test('the entry client: info retried after a slow first start, contract and code checks, waitTask until the task ends', async () => {
    const outputs = [
        'Error while accessing provider:org.autojs.autojs6.companion\njava.lang.IllegalStateException: timeout publishing content providers\n',
        'Result: Bundle[{json={"contract":1,"ok":true,"code":"OK","host":{"packageName":"org.autojs.autojs6","versionName":"6.8.1","versionCode":6641,"sdk":35},"inboxFiles":[]}}]\n',
        'Result: Bundle[{json={"contract":2,"ok":true,"code":"OK"}}]\n',
    ];
    const runner = { calls: 0, run: async () => ({ code: 0, stdout: Buffer.from(outputs[runner.calls++]), stderr: Buffer.alloc(0), timedOut: false }) };
    const client = new EntryClient(new Adb(runner), 'emulator-5554', undefined, async () => undefined);
    assert.equal((await client.info()).host.versionCode, 6641);
    assert.equal(runner.calls, 2);
    await assert.rejects(client.info(), EntryContractError);

    let polls = 0;
    const states = ['running', 'running', 'done'];
    const statusRunner = {
        run: async args => {
            assert.ok(args.join(' ').includes('--extra wait:i:'));
            const state = states[polls++];
            return { code: 0, stdout: Buffer.from(`Result: Bundle[{json={"contract":1,"ok":true,"code":"OK","task":{"id":"t1","state":"${state}","phase":"p${polls}","code":${state === 'done' ? '"OK"' : 'null'},"result":null}}}]\n`), stderr: Buffer.alloc(0), timedOut: false };
        },
    };
    const seen = [];
    const task = await new EntryClient(new Adb(statusRunner), 'emulator-5554').waitTask('t1', { timeoutMs: 60_000, pollMs: 1000, onTask: t => seen.push(t.phase) });
    assert.deepEqual([task.state, seen], ['done', ['p1', 'p2', 'p3']]);
});

test('deploy to two devices in parallel: AutoJs6, plugins (pack, ABI mismatch, manifest-only), grants, both inbox routes, password, summary', async () => {
    const pack = await makePack();
    const a = fakeDevice('emulator-5554', { sdk: 24, release: '7.0', abis: ['x86'], model: 'sdk_phone_x86' });
    const b = fakeDevice('emulator-5556', { sdk: 35, abis: ['x86_64', 'arm64-v8a'] });
    const r = await runCli(['deploy', pack, '-s', a.serial, '--serial', b.serial, '--json'], [a, b], { env: { AUTOJS6_COMPANION_PASSWORD: SECRET } });
    assert.equal(r.code, EXIT.OK, r.stderr + r.stdout);
    const report = JSON.parse(r.stdout);
    assert.deepEqual(report.summary, { devices: 2, done: 2, incomplete: 0, failed: 0, planned: 0 });
    assert.equal(report.exitCode, 0);
    // AutoJs6 and the plugins: 3-Setup Installer first, 3-Macaw Speech from the index for x86, Pinyin4j manifest-only.
    assert.deepEqual(a.installs, [`${HOST}:6641`, `${INSTALLER}:149`, `${PINYIN}:40`, `${MACAW}:191`]);
    assert.deepEqual(b.installs, [`${HOST}:6641`, `${INSTALLER}:149`, `${PINYIN}:40`, `${MACAW}:191`]);
    const [ra, rb] = report.devices;
    assert.deepEqual(
        ra.plugins.map(p => [p.packageName.slice(PREFIX.length), p.reason, p.outcome, p.target?.abi ?? null]),
        [
            ['three.setup.installer', 'PACK_VERSION', 'INSTALLED', null],
            ['pinyin4j', 'MANIFEST_ONLY', 'INSTALLED', null],
            ['three.macaw.speech', 'ABI_MISMATCH', 'INSTALLED', 'x86'],
        ],
    );
    assert.equal(rb.plugins[2].reason, 'PACK_VERSION');
    assert.deepEqual(rb.plugins[2].onDevice, { outcome: 'SKIPPED', ready: true, enabled: true });
    // The index file of the x86 package was downloaded once; Pinyin4j once for both devices.
    assert.deepEqual(r.index.requests.sort(), ['https://example.invalid/macaw-x86.apk', 'https://example.invalid/pinyin.apk']);
    // Grants: API 24 storage permissions, API 35 all files access and notifications; the accessibility service.
    assert.ok(a.shell.includes(`pm grant ${HOST} android.permission.WRITE_EXTERNAL_STORAGE`));
    assert.ok(b.shell.includes(`appops set ${HOST} MANAGE_EXTERNAL_STORAGE allow`) && b.shell.includes(`pm grant ${HOST} android.permission.POST_NOTIFICATIONS`));
    assert.match(a.accessibility, /AccessibilityServiceUsher$/);
    assert.deepEqual(ra.grants.map(g => `${g.id}:${g.outcome}`), ['post_notifications:NOT_NEEDED', 'all_files_access:GRANTED', 'accessibility_service:GRANTED']);
    // Q26 A: API 24 has no `content write` (push route), API 35 writes through the provider.
    assert.deepEqual([ra.inbox.route, rb.inbox.route], ['push', 'write']);
    // On the push route the password goes through a private temporary file and adb push (exec-in delivers no input on API 24).
    assert.equal(r.fake.log.filter(l => l.startsWith(`-s ${a.serial} push `)).length, 2);
    assert.ok(!r.fake.log.some(l => l.startsWith(`-s ${a.serial} exec-in`)));
    assert.ok(r.fake.log.some(l => l.startsWith(`-s ${b.serial} exec-in head -c `) && l.includes('| content write --uri content://org.autojs.autojs6.companion/inbox/aj6c-n0.aj6pack')));
    // T16: the slim pack has no package, keeps the plugin list and passes the checks.
    for (const d of [a, b]) {
        const slim = await inspectSource(new BufferSource(d.slimPacks[0]));
        assert.deepEqual(slim.problems, []);
        assert.equal([...slim.verified.keys()].some(n => n.endsWith('.apk')), false);
        assert.equal(slim.manifest.plugins.length, 3);
        assert.deepEqual(d.passwords, [SECRET]);
        assert.deepEqual(d.applies[0].extras, { passwordFile: 'aj6c-n0.pw' });
        assert.equal(d.inbox.size, 0);
    }
    // R4: the password is in no output.
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    assert.match(r.stderr, /emulator-5554: installing AutoJs6 6\.8\.1 \(6641\)/);

    // The text summary: one row per device and item.
    const text = await runCli(['deploy', pack, '-s', a.serial, '-s', b.serial], [fakeDevice(a.serial, { sdk: 24, abis: ['x86'] }), fakeDevice(b.serial)]);
    assert.equal(text.code, EXIT.OK, text.stdout);
    for (const row of [
        /^emulator-5554 +AutoJs6 +INSTALLED +6\.8\.1 \(6641\) from the pack; before: not installed/m,
        /^emulator-5554 +three\.macaw\.speech +INSTALLED +1\.6\.0 \(191\); from the official index: the embedded package has no native code for this device/m,
        /^emulator-5554 +permissions +GRANTED 2\/2 +granted: all_files_access \(for the files\), accessibility_service|^emulator-5554 +permissions +GRANTED 2\/2/m,
        /^emulator-5554 +inbox +PUSH +adb push/m,
        /^emulator-5556 +inbox +WRITE +content write/m,
        /^emulator-5556 +settings +DONE +1 categories and 0 plugins imported; left out: developer; locked \(password\): credentials; password none/m,
        /^emulator-5556 +files +2 FILES +2 written/m,
        /^emulator-5556 +task +OK/m,
        /^emulator-5556 +device +DONE +Android 15 \(API 35\), x86_64/m,
        /^emulator-5556 +note +- +the pack has settings sealed with a password; without the password they are left out \(D9\)/m,
        /^deploy: 2 device\(s\): 2 done, 0 incomplete, 0 failed/m,
    ]) {
        assert.match(text.stdout, row);
    }
});

test('a second deploy skips what is there (T9, R7); --password asks on the terminal', async () => {
    const pack = await makePack();
    const installed = { [HOST]: 6641, [INSTALLER]: 149, [PINYIN]: 41, [MACAW]: 191 };
    const d = fakeDevice('emulator-5554', { packages: installed });
    let asked = 0;
    const r = await runCli(['deploy', pack, '--password', '--json'], [d], { readPassword: async () => (asked++, SECRET) });
    assert.equal(r.code, EXIT.OK, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout).devices[0];
    assert.deepEqual(d.installs, []);
    assert.equal(report.host.outcome, 'SKIPPED');
    assert.deepEqual(report.plugins.map(p => `${p.reason}:${p.outcome}`), ['INSTALLED_SAME:SKIPPED', 'INSTALLED_NEWER:SKIPPED', 'INSTALLED_SAME:SKIPPED']);
    assert.equal(asked, 1);
    assert.deepEqual(d.passwords, [SECRET]);
    assert.ok(!r.stdout.includes(SECRET));
});

test('a failed device gives 30 while the other is done; items not done give 31', async () => {
    const pack = await makePack();
    const bad = fakeDevice('emulator-5554', { failInstall: { [HOST]: 'INSTALL_FAILED_INSUFFICIENT_STORAGE' } });
    const good = fakeDevice('emulator-5556');
    const r = await runCli(['deploy', pack, '--all'], [bad, good], { env: {} });
    assert.equal(r.code, EXIT.DEPLOY_FAILED);
    assert.match(r.stdout, /^emulator-5554 +device +FAILED +host: installing AutoJs6 failed: INSTALL_FAILED_INSUFFICIENT_STORAGE/m);
    assert.match(r.stdout, /^emulator-5554 +hint +- +The device does not have enough free storage\./m);
    assert.match(r.stdout, /^emulator-5556 +device +DONE/m);
    assert.equal(bad.calls.length, 0);

    const partial = fakeDevice('emulator-5554', { failInstall: { [INSTALLER]: 'INSTALL_FAILED_USER_RESTRICTED' } });
    const r2 = await runCli(['deploy', pack, '--offline'], [partial]);
    assert.equal(r2.code, EXIT.DEPLOY_INCOMPLETE);
    assert.match(r2.stdout, /^emulator-5554 +three\.setup\.installer +FAILED +1\.2\.2 \(149\); from the pack; INSTALL_FAILED_USER_RESTRICTED: refused/m);
    assert.match(r2.stdout, /^emulator-5554 +pinyin4j +UNAVAILABLE +manifest-only and the official index is not used/m);
    assert.match(r2.stdout, /^emulator-5554 +device +INCOMPLETE .*not done: plugin three\.setup\.installer: FAILED; plugin pinyin4j: UNAVAILABLE/m);
    assert.deepEqual(r2.index.requests, []);

    // The task fails (e.g. PASSWORD_WRONG): the device failed.
    const wrong = fakeDevice('emulator-5554', { taskCode: 'PASSWORD_WRONG' });
    const r3 = await runCli(['deploy', pack], [wrong], { env: { AUTOJS6_COMPANION_PASSWORD: 'nope' } });
    assert.equal(r3.code, EXIT.DEPLOY_FAILED);
    assert.match(r3.stdout, /apply: the task ended failed with PASSWORD_WRONG/);
    assert.match(r3.stdout, /nothing was changed by the task/);
});

test('--dry-run plans without changing anything; options become the extras of apply', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5554', { sdk: 24, abis: ['x86'] });
    const r = await runCli(['deploy', pack, '--dry-run', '--password'], [d], { readPassword: async () => assert.fail('a dry run asks for no password') });
    assert.equal(r.code, EXIT.OK, r.stdout + r.stderr);
    assert.deepEqual([d.installs, d.calls, d.inbox.size], [[], [], 0]);
    assert.ok(!d.shell.some(l => /^(pm grant|appops|settings put)/.test(l)));
    assert.match(r.stdout, /^emulator-5554 +AutoJs6 +INSTALL +6\.8\.1 \(6641\) from the pack; before: not installed/m);
    assert.match(r.stdout, /^emulator-5554 +three\.macaw\.speech +DOWNLOAD +1\.6\.0 \(191\); from the official index/m);
    assert.match(r.stdout, /^emulator-5554 +apply +PLANNED +sections settings, permissions, files; categories default; files policy of the pack; password given/m);
    assert.match(r.stdout, /^dry run: 1 device\(s\) planned, 0 cannot be deployed; nothing was changed/m);

    const e = fakeDevice('emulator-5554');
    const r2 = await runCli(['deploy', pack, '--no-plugins', '--no-permissions', '--categories', 'appearance,developer', '--files', 'overwrite', '--json'], [e]);
    assert.equal(r2.code, EXIT.OK, r2.stdout + r2.stderr);
    assert.deepEqual(e.installs, [`${HOST}:6641`]);
    assert.deepEqual(e.applies[0].extras, { sections: 'settings,files', categories: 'appearance,developer', filePolicy: 'overwrite' });
    // --no-permissions: no grant of the profile, but storage for the files (T33).
    assert.deepEqual(JSON.parse(r2.stdout).devices[0].grants.map(g => `${g.id}:${g.reason}`), ['all_files_access:files']);
    assert.ok(!e.shell.some(l => l.includes('POST_NOTIFICATIONS')));
});

test('--plugin-settings and --no-plugin-settings become the extra plugins (Q38 B); an AutoJs6 without the feature fails before the plugins (T44)', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5554');
    const r = await runCli(['deploy', pack, '--plugin-settings', 'mcp.server,com.example.absent.plugin,mcp.server', '--json'], [d], { env: { AUTOJS6_COMPANION_PASSWORD: SECRET } });
    assert.equal(r.code, EXIT.OK, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout).devices[0];
    // A short name is completed, a name with four parts or more is taken as it is, a repeated one dropped.
    assert.deepEqual(d.applies[0].extras, { passwordFile: 'aj6c-n0.pw', plugins: `${PREFIX}mcp.server,com.example.absent.plugin` });
    assert.deepEqual(report.apply.plugins, [`${PREFIX}mcp.server`, 'com.example.absent.plugin']);
    assert.deepEqual(report.result.settings.ignoredPlugins, ['com.example.absent.plugin']);
    // The settings of the pack have neither plugin: a note for each, and info was asked before any plugin.
    assert.ok(report.notes.includes('the settings of the pack have no settings of mcp.server (--plugin-settings)'), report.notes.join('; '));
    assert.ok(report.notes.includes('the settings of the pack have no settings of com.example.absent.plugin (--plugin-settings)'));
    const firstInfo = r.fake.log.findIndex(l => l.includes('--method info'));
    const firstPlugin = r.fake.log.findIndex(l => l.includes(' install ') && !l.includes('host'));
    assert.ok(firstInfo >= 0 && d.installs.length === 4);
    assert.ok(firstPlugin < 0 || firstInfo < r.fake.log.findIndex((l, i) => i > 0 && l.startsWith('-s emulator-5554 install') && r.fake.log.slice(0, i).some(x => x.startsWith('-s emulator-5554 install'))));

    const text = await runCli(['deploy', pack, '--plugin-settings', 'com.example.absent.plugin'], [fakeDevice('emulator-5554')]);
    assert.equal(text.code, EXIT.OK, text.stdout + text.stderr);
    assert.match(text.stdout, /^emulator-5554 +settings +DONE +.*plugin settings not in the pack or locked: com\.example\.absent\.plugin/m);

    const none = fakeDevice('emulator-5554');
    const r2 = await runCli(['deploy', pack, '--no-plugin-settings', '--no-files', '--json'], [none]);
    assert.equal(r2.code, EXIT.OK, r2.stdout + r2.stderr);
    assert.deepEqual(none.applies[0].extras, { sections: 'settings,permissions', plugins: '' });
    assert.deepEqual(JSON.parse(r2.stdout).devices[0].apply.plugins, []);

    // A pack without settings: nothing to choose from, so no extra and no check.
    const noSettings = fakeDevice('emulator-5554', { features: [] });
    const r3 = await runCli(['deploy', await makePack({ settings: false }), '--plugin-settings', 'mcp.server', '--json'], [noSettings], { env: {} });
    assert.equal(r3.code, EXIT.OK, r3.stdout + r3.stderr);
    assert.equal(noSettings.applies[0].extras.plugins, undefined);

    // An AutoJs6 without the feature (info has no features, or not plugins): the device fails before plugins,
    // permissions and apply; said so, never ignored.
    for (const features of [null, []]) {
        const old = fakeDevice('emulator-5554', { packages: { [HOST]: 6641 }, features });
        const r4 = await runCli(['deploy', pack, '--plugin-settings', 'mcp.server'], [old]);
        assert.equal(r4.code, EXIT.DEPLOY_FAILED);
        assert.match(r4.stdout, /host: AutoJs6 on emulator-5554 \(6\.8\.1, 6641\) cannot choose plugin settings \(--plugin-settings, --no-plugin-settings\); nothing was changed/);
        assert.match(r4.stdout, /It needs an AutoJs6 whose unattended entry lists the feature plugins/);
        assert.deepEqual(old.installs, []);
        assert.deepEqual(old.applies, []);
        assert.ok(!old.shell.some(l => /^(appops|pm grant|settings put)/.test(l)), old.shell.join('; '));
    }
    const fresh = fakeDevice('emulator-5554', { features: [] });
    const r5 = await runCli(['deploy', pack, '--no-plugin-settings'], [fresh]);
    assert.equal(r5.code, EXIT.DEPLOY_FAILED);
    assert.match(r5.stdout, /cannot choose plugin settings .*; only AutoJs6 was installed/);
    assert.deepEqual(fresh.installs, [`${HOST}:6641`]);

    // A dry run calls nothing and says what it will check.
    const dry = fakeDevice('emulator-5554', { features: [] });
    const r6 = await runCli(['deploy', pack, '--dry-run', '--plugin-settings', 'mcp.server'], [dry]);
    assert.equal(r6.code, EXIT.OK, r6.stdout + r6.stderr);
    assert.deepEqual(dry.calls, []);
    assert.match(r6.stdout, /^emulator-5554 +apply +PLANNED +sections settings, permissions, files; categories default; plugin settings mcp\.server; files policy of the pack/m);
    assert.match(r6.stdout, /--plugin-settings needs AutoJs6 whose unattended entry has the feature plugins; checked when deploying/);
});

test('the library: deploy events by device (device, install, download, inbox, task), the messages the command line prints', async () => {
    const pack = await makePack();
    const fake = new FakeAdb([fakeDevice('emulator-5554', { abis: ['x86'] })]);
    const events = [];
    const lines = [];
    const index = fakeIndex();
    const report = await deploy(
        { pack, serials: ['emulator-5554'], pluginSettings: [] },
        {
            adb: new Adb(fake),
            index: () => index,
            cacheDir: await tempDir(),
            onEvent: e => {
                events.push(e);
                throw new Error('a listener that fails stops nothing');
            },
            progress: (serial, text) => lines.push(`${serial}: ${text}`),
            delay: async () => undefined,
            nonce: () => 'n0',
            statusWaitMs: 1,
            inboxPollMs: 1,
        },
    );
    assert.equal(report.summary.done, 1);
    const types = events.map(e => e.type).filter((t, i, all) => t !== all[i - 1]);
    assert.equal(types[0], 'device');
    assert.equal(events[0].status, 'started');
    assert.deepEqual(events.at(-1), { type: 'device', serial: 'emulator-5554', status: 'done', message: null });
    for (const type of ['install', 'download', 'inbox', 'task']) assert.ok(types.includes(type), type);
    assert.deepEqual(
        events.filter(e => e.type === 'install').map(e => [e.packageName, e.source]),
        [
            [HOST, 'pack'],
            [INSTALLER, 'pack'],
            [PINYIN, 'index'],
            [MACAW, 'index'],
        ],
    );
    const downloads = events.filter(e => e.type === 'download' && e.packageName === MACAW);
    assert.equal(downloads.at(-1).percent, 100);
    assert.equal(events.find(e => e.type === 'inbox').route, 'write');
    assert.ok(events.filter(e => e.type === 'task').every(e => e.taskId.startsWith('00000001')));
    // Every message is a progress line of the device; R4: no password, no setting value.
    for (const e of events) {
        if (e.message !== null && e.serial !== null) assert.ok(lines.includes(`${e.serial}: ${e.message}`), e.message);
    }
    assert.ok(!JSON.stringify(events).includes(SECRET));
});

test('--offline notes the official index only when a plugin needed it', async () => {
    const pack = await makePack();
    const all = { [HOST]: 6641, [INSTALLER]: 149, [PINYIN]: 40, [MACAW]: 191 };
    const r = await runCli(['deploy', pack, '--offline', '--json'], [fakeDevice('emulator-5554', { packages: all })], { env: {} });
    assert.equal(r.code, EXIT.OK, r.stdout + r.stderr);
    assert.ok(!JSON.parse(r.stdout).devices[0].notes.some(n => n.includes('--offline')));
    const r2 = await runCli(['deploy', pack, '--offline', '--json'], [fakeDevice('emulator-5554')], { env: {} });
    assert.equal(r2.code, EXIT.DEPLOY_INCOMPLETE, r2.stdout + r2.stderr);
    assert.ok(JSON.parse(r2.stdout).devices[0].notes.includes('official index not used (--offline)'));
    // P11.4: the text summary and stderr the same way; the rest of the text output does not depend on the note.
    // Both summaries include elapsed time. Advance the test clock one millisecond per read.
    let tick = 0;
    const textOptions = { io: { now: () => ++tick } };
    const t = await runCli(['deploy', pack, '--offline'], [fakeDevice('emulator-5554', { packages: all })], textOptions);
    assert.equal(t.code, EXIT.OK, t.stdout + t.stderr);
    assert.ok(!(t.stdout + t.stderr).includes('--offline'), t.stdout + t.stderr);
    const plain = await runCli(['deploy', pack], [fakeDevice('emulator-5554', { packages: all })], textOptions);
    assert.equal(t.stdout, plain.stdout);
    const t2 = await runCli(['deploy', pack, '--offline'], [fakeDevice('emulator-5554')], { env: {} });
    assert.equal(t2.code, EXIT.DEPLOY_INCOMPLETE);
    assert.match(t2.stdout, /note +- +official index not used \(--offline\)/);
});

test('devices that cannot be deployed: busy, no entry, no AutoJs6; packs and packages refused before any device', async () => {
    const pack = await makePack();
    const busy = fakeDevice('emulator-5554', { packages: { [HOST]: 6641 }, busy: true });
    const r = await runCli(['deploy', pack], [busy]);
    assert.equal(r.code, EXIT.DEPLOY_FAILED);
    assert.match(r.stdout, /apply: AutoJs6 on emulator-5554 is already applying a pack \(task busy-task, settings\)/);

    const old = fakeDevice('emulator-5554', { packages: { [HOST]: 6700 }, hostEntry: false });
    const r2 = await runCli(['deploy', pack], [old]);
    assert.equal(r2.code, EXIT.DEPLOY_FAILED);
    assert.match(r2.stdout, /host: AutoJs6 on emulator-5554 has no unattended entry \(installed: 6700\); nothing was changed/);
    assert.match(r2.stdout, /It needs AutoJs6 6\.8\.1 or later/);
    // T43: found before anything is changed (no install, no grant, no call), and by a dry run as well.
    assert.deepEqual(old.installs, []);
    assert.ok(!old.shell.some(l => /^(appops|pm grant|settings put|content)/.test(l)), old.shell.join('; '));
    const r2dry = await runCli(['deploy', pack, '--dry-run'], [fakeDevice('emulator-5554', { packages: { [HOST]: 6700 }, hostEntry: false })]);
    assert.equal(r2dry.code, EXIT.DEPLOY_FAILED);
    assert.match(r2dry.stdout, /dry run: 1 device\(s\) planned, 1 cannot be deployed/);

    const noHost = await makePack({ host: false });
    const r3 = await runCli(['deploy', noHost], [fakeDevice('emulator-5554')]);
    assert.equal(r3.code, EXIT.DEPLOY_FAILED);
    assert.match(r3.stdout, /host: AutoJs6 is not installed on emulator-5554 and the pack has no AutoJs6 package/);
    assert.match(r3.stdout, /Pass --host-apk/);

    const fake = fakeDevice('emulator-5554');
    const r4 = await runCli(['deploy', path.join(here, 'fixtures', 'samples', 'bad-crc.aj6pack')], [fake]);
    assert.equal(r4.code, EXIT.CHECK_FAILED);
    assert.match(r4.stderr, /FAIL CORRUPT/);
    assert.deepEqual(r4.fake.log, []);

    const unofficial = path.join(await tempDir(), 'host.apk');
    await writeFile(unofficial, buildSignedApk({ packageName: HOST, versionCode: 6700, certificate: OTHER_CERTIFICATE }));
    const r5 = await runCli(['deploy', pack, '--host-apk', unofficial], [fakeDevice('emulator-5554')]);
    assert.equal(r5.code, EXIT.CHECK_FAILED);
    assert.match(r5.stderr, /--host-apk is not signed with the official certificate/);
    const plugin = path.join(await tempDir(), 'plugin.apk');
    await writeFile(plugin, APKS.pinyin);
    const r6 = await runCli(['deploy', pack, '--host-apk', plugin], [fakeDevice('emulator-5554')]);
    assert.equal(r6.code, EXIT.CHECK_FAILED);
    assert.match(r6.stderr, /--host-apk is io\.github\.supermonster003\.autojs6\.plugin\.pinyin4j, not AutoJs6/);

    // An embedded package of another signer is refused (R3) and the rest deployed.
    const signed = await makePack({ installerApk: buildSignedApk({ packageName: INSTALLER, versionCode: 149, certificate: OTHER_CERTIFICATE }) });
    const r7 = await runCli(['deploy', signed], [fakeDevice('emulator-5554')]);
    assert.equal(r7.code, EXIT.DEPLOY_INCOMPLETE);
    assert.match(r7.stdout, /^emulator-5554 +three\.setup\.installer +REJECTED +the embedded package is not signed with the official certificate \(R3\)/m);
});

test('deploy usage errors (exit status 2) and options of the other command', async () => {
    const pack = await makePack();
    const cases = [
        [['deploy', pack, '--all', '-s', 'x'], /give --serial or --all, not both/],
        [['deploy', pack, '--files', 'keep'], /--files takes skip or overwrite/],
        [['deploy', pack, '--categories', 'Appearance'], /--categories takes setting category ids/],
        [['deploy', pack, '--latest', '--offline'], /--latest needs the official index/],
        [['deploy', pack, '--no-settings', '--password'], /they cannot go with --no-settings/],
        [['deploy', pack, '--no-settings', '--plugin-settings', 'mcp.server'], /they cannot go with --no-settings/],
        [['deploy', pack, '--plugin-settings', 'mcp.server', '--no-plugin-settings'], /give --plugin-settings or --no-plugin-settings, not both/],
        [['deploy', pack, '--plugin-settings', 'mcp server'], /--plugin-settings takes plugin package names separated by commas/],
        [['deploy', pack, '--plugin-settings', ''], /--plugin-settings takes plugin package names separated by commas/],
        [['build', pack, '--plugin-settings', 'x'], /build does not take --plugin-settings/],
        [['deploy'], /deploy needs the path of a pack/],
        [['inspect', pack, '--serial', 'x'], /inspect does not take --serial/],
        [['deploy', pack, '--index'], /deploy does not take --index/],
    ];
    for (const [argv, message] of cases) {
        const r = await runCli(argv, [fakeDevice('emulator-5554')]);
        assert.equal(r.code, EXIT.USAGE, argv.join(' '));
        assert.match(r.stderr, message);
    }
    const noTty = await runCli(['deploy', pack, '--password'], [fakeDevice('emulator-5554')], { readPassword: async () => Promise.reject(new Error('no terminal to type the password in')) });
    assert.equal(noTty.code, EXIT.USAGE);
    assert.match(noTty.stderr, /no terminal to type the password in; set AUTOJS6_COMPANION_PASSWORD instead/);
});

test('--events: a start line naming the devices, the events of two devices by serial, the result with the report of --json (P11.2, T49)', async () => {
    const pack = await makePack({ settingsArchive: await secretSettingsArchive() });
    const devices = () => [fakeDevice('emulator-5554', { sdk: 24, release: '7.0', abis: ['x86'] }), fakeDevice('emulator-5556', { sdk: 35, abis: ['x86_64', 'arm64-v8a'] })];
    const env = { AUTOJS6_COMPANION_PASSWORD: SECRET };
    // --events wins over --json.
    const r = await runCli(['deploy', pack, '-s', 'emulator-5554', '-s', 'emulator-5556', '--events', '--json'], devices(), { env });
    assert.equal(r.code, EXIT.OK, r.stderr + r.stdout);
    const lines = streamLines(r);
    assert.deepEqual(lines[0], { type: 'start', schema: 1, version: '1.0.0', command: 'deploy', serials: ['emulator-5554', 'emulator-5556'] });
    const result = lines.at(-1);
    assert.deepEqual(Object.keys(result), ['type', 'exitCode', 'report']);
    assert.equal(result.type, 'result');
    assert.equal(result.exitCode, EXIT.OK);
    const events = lines.slice(1, -1);
    for (const e of events) {
        assert.ok(['device', 'download', 'install', 'inbox', 'task'].includes(e.type), e.type);
        assert.ok('serial' in e && 'message' in e, JSON.stringify(e));
    }
    // The serial tells the devices apart; each has its phases from start to end.
    for (const serial of ['emulator-5554', 'emulator-5556']) {
        const own = events.filter(e => e.serial === serial);
        assert.deepEqual(own[0], { type: 'device', serial, status: 'started', message: null });
        assert.deepEqual(own.at(-1), { type: 'device', serial, status: 'done', message: null });
        for (const type of ['install', 'inbox', 'task']) assert.ok(own.some(e => e.type === type), `${serial}: ${type}`);
        assert.deepEqual(own.filter(e => e.type === 'install').map(e => e.packageName), [HOST, INSTALLER, PINYIN, MACAW]);
    }
    assert.deepEqual(events.find(e => e.type === 'inbox' && e.serial === 'emulator-5554').route, 'push');
    assert.deepEqual(events.find(e => e.type === 'inbox' && e.serial === 'emulator-5556').route, 'write');
    assert.ok(events.some(e => e.type === 'download' && e.packageName === MACAW && e.percent === 100));
    // Every progress line on stderr (unchanged by --events) has its event, in the same order.
    const progress = r.stderr.split('\n').filter(l => /^emulator-555[46]: /.test(l));
    assert.ok(progress.length >= 10, progress.join('\n'));
    assert.deepEqual(progress, events.filter(e => e.message !== null).map(e => `${e.serial}: ${e.message}`));
    // The report is the object --json prints.
    const json = await runCli(['deploy', pack, '-s', 'emulator-5554', '-s', 'emulator-5556', '--json'], devices(), { env });
    assert.equal(json.code, EXIT.OK);
    assert.deepEqual(withoutDurations(result.report), withoutDurations(JSON.parse(json.stdout)));
    assert.equal(json.stdout, json.chunks.join(''));
    // R4: neither the password nor a setting value.
    for (const out of [r.stdout, r.stderr]) {
        assert.ok(!out.includes(SECRET) && !out.includes(SETTING_SECRET));
    }
    for (const d of r.fake.devices.values()) assert.ok(d.slimPacks[0].includes(Buffer.from('categories/general.json')), 'the settings reached the device');

    // A device that fails still ends with a result line (exit status 30); the other device is done.
    const busy = await runCli(['deploy', pack, '--all', '--events'], [fakeDevice('emulator-5554', { packages: { [HOST]: 6641 }, busy: true }), fakeDevice('emulator-5556')], { env });
    assert.equal(busy.code, EXIT.DEPLOY_FAILED);
    const busyLines = streamLines(busy);
    assert.deepEqual(busyLines[0].serials, ['emulator-5554', 'emulator-5556']);
    assert.deepEqual(
        busyLines.filter(l => l.type === 'device' && l.status !== 'started').map(l => [l.serial, l.status]).sort(),
        [
            ['emulator-5554', 'failed'],
            ['emulator-5556', 'done'],
        ],
    );
    assert.equal(busyLines.at(-1).type, 'result');
    assert.equal(busyLines.at(-1).exitCode, EXIT.DEPLOY_FAILED);
    assert.equal(busyLines.at(-1).report.exitCode, EXIT.DEPLOY_FAILED);

    // A dry run: planned devices.
    const dry = await runCli(['deploy', pack, '--all', '--events', '--dry-run'], [fakeDevice('emulator-5554')]);
    assert.equal(dry.code, EXIT.OK);
    const dryLines = streamLines(dry);
    assert.deepEqual(dryLines.filter(l => l.type === 'device').map(l => l.status), ['started', 'planned']);
    assert.equal(dryLines.at(-1).report.dryRun, true);
});

test('--events: failures without a report end with an error line after the start line; stderr keeps its lines', async () => {
    const pack = await makePack();
    const cases = [
        [['deploy', pack, '--events', '--all', '-s', 'x'], [fakeDevice('emulator-5554')], EXIT.USAGE, /^give --serial or --all, not both$/],
        [['deploy', pack, '--events', '--bogus'], [fakeDevice('emulator-5554')], EXIT.USAGE, /Unknown option '--bogus'/],
        [['deploy', '--events'], [fakeDevice('emulator-5554')], EXIT.USAGE, /^deploy needs the path of a pack$/],
        [['deploy', pack, '--events', '--index'], [fakeDevice('emulator-5554')], EXIT.USAGE, /^deploy does not take --index$/],
        [['deploy', pack, '--events', '--password'], [fakeDevice('emulator-5554')], EXIT.USAGE, /^--password reads the terminal; with --events set AUTOJS6_COMPANION_PASSWORD instead$/],
        [['deploy', path.join(here, 'fixtures', 'samples', 'bad-crc.aj6pack'), '--events'], [fakeDevice('emulator-5554')], EXIT.CHECK_FAILED, /problem\(s\); nothing was deployed$/],
        [['deploy', pack, '--events'], [], EXIT.NO_DEVICE, /no device/i],
        [['deploy', pack, '--events', '-s', 'emulator-9999'], [fakeDevice('emulator-5554')], EXIT.DEVICE_SELECTION, /emulator-9999/],
    ];
    for (const [argv, devices, code, message] of cases) {
        const r = await runCli(argv, devices, { readPassword: async () => assert.fail('--events never reads the terminal') });
        assert.equal(r.code, code, argv.join(' '));
        const lines = streamLines(r);
        assert.equal(lines.length, 2, r.stdout);
        assert.deepEqual(lines[0], { type: 'start', schema: 1, version: '1.0.0', command: 'deploy', serials: [] });
        assert.deepEqual(Object.keys(lines[1]), ['type', 'exitCode', 'message']);
        assert.equal(lines[1].type, 'error');
        assert.equal(lines[1].exitCode, code);
        assert.match(lines[1].message, message);
        assert.ok(r.stderr.startsWith(`autojs6-companion: ${lines[1].message}\n`), r.stderr);
    }
    // The password from the environment goes with --events.
    const withEnv = await runCli(['deploy', pack, '--events', '--password'], [fakeDevice('emulator-5554')], { env: { AUTOJS6_COMPANION_PASSWORD: SECRET } });
    assert.equal(withEnv.code, EXIT.OK, withEnv.stderr);
    assert.ok(!withEnv.stdout.includes(SECRET));
    // Other commands do not take --events, and print no stream.
    for (const argv of [['inspect', pack, '--events'], ['plugins', '--events']]) {
        const r = await runCli(argv, []);
        assert.equal(r.code, EXIT.USAGE);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, new RegExp(`${argv[0]} does not take --events`));
    }
    // --help with --events prints the help.
    const help = await runCli(['deploy', '--events', '--help'], []);
    assert.equal(help.code, EXIT.OK);
    assert.match(help.stdout, /^Usage: autojs6-companion/);
});

// Cancelling (P11.3, T51): [abortWhen] sees each adb command (after it ran) and the device it ran on.
async function cancelledDeploy(pack, devices, abortWhen, options = {}) {
    const fake = new FakeAdb(devices);
    const controller = new AbortController();
    const handle = fake.handle.bind(fake);
    fake.handle = async args => {
        const r = await handle(args);
        if (!controller.signal.aborted && abortWhen(args.join(' '), fake.devices.get(args[1]))) controller.abort();
        return r;
    };
    const events = [];
    const index = options.index ?? fakeIndex();
    const report = await deploy(
        { pack, all: true, password: options.password ?? null, signal: controller.signal },
        { adb: new Adb(fake), index: () => index, cacheDir: await tempDir(), onEvent: e => events.push(e), delay: async () => undefined, nonce: () => 'n0', statusWaitMs: 1, inboxPollMs: 1 },
    );
    return { report, events, fake, index };
}

const DEPLOY_CANCEL = 'cancelling: the steps under way finish, the others are left out';

test('cancel before the devices start: nothing is read from them or changed on them, both cancelled', async () => {
    const pack = await makePack();
    const a = fakeDevice('emulator-5554', { sdk: 24, abis: ['x86'] });
    const b = fakeDevice('emulator-5556');
    const { report, events } = await cancelledDeploy(pack, [a, b], line => line.startsWith('devices'));
    assert.deepEqual(report.summary, { devices: 2, done: 0, incomplete: 0, failed: 0, planned: 0, cancelled: 2 });
    for (const d of report.devices) {
        assert.equal(d.status, 'cancelled');
        assert.deepEqual(d.undone, ['device: CANCELLED']);
        assert.equal(d.host, null);
    }
    for (const d of [a, b]) assert.deepEqual([d.installs, d.shell, d.calls], [[], [], []]);
    assert.deepEqual(events[0], { type: 'cancel', serial: null, message: DEPLOY_CANCEL });
    assert.deepEqual(
        events.filter(e => e.type === 'device').map(e => `${e.serial}:${e.status}`),
        ['emulator-5554:cancelled', 'emulator-5556:cancelled'],
    );
});

test('cancel between two installs: the package under way is installed, the others and the grants and apply are cancelled; a second deploy completes it', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5554');
    const { report, events, index } = await cancelledDeploy(pack, [d], (line, dev) => line.includes(' install ') && dev.installs.length === 2);
    const r = report.devices[0];
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(report.summary, { devices: 1, done: 0, incomplete: 0, failed: 0, planned: 0, cancelled: 1 });
    // AutoJs6 and 3-Setup Installer were done before the cancel and keep their outcome; the package is complete.
    assert.deepEqual(d.installs, [`${HOST}:6641`, `${INSTALLER}:149`]);
    assert.equal(d.packages.get(INSTALLER), 149);
    assert.equal(r.host.outcome, 'INSTALLED');
    assert.deepEqual(r.plugins.map(p => `${p.packageName.slice(PREFIX.length)}:${p.outcome}`), ['three.setup.installer:INSTALLED', 'pinyin4j:CANCELLED', 'three.macaw.speech:CANCELLED']);
    assert.deepEqual(r.grants.map(g => `${g.id}:${g.outcome}`), ['post_notifications:CANCELLED', 'all_files_access:CANCELLED', 'accessibility_service:CANCELLED']);
    assert.deepEqual(r.undone, [
        'plugin pinyin4j: CANCELLED',
        'plugin three.macaw.speech: CANCELLED',
        'permission post_notifications: CANCELLED',
        'permission all_files_access: CANCELLED',
        'permission accessibility_service: CANCELLED',
        'apply: CANCELLED',
    ]);
    // Nothing of the index was downloaded after the cancel; no grant, no entry call, nothing in the inbox.
    assert.deepEqual(index.requests, []);
    assert.ok(!d.shell.some(l => l.startsWith('pm grant') || l.startsWith('appops') || l.startsWith('settings put')), d.shell.join('\n'));
    assert.deepEqual([d.calls, d.applies, d.inbox.size, r.inbox, r.task], [[], [], 0, null, null]);
    assert.equal(events.filter(e => e.type === 'cancel').length, 1);
    assert.deepEqual(events.at(-1), { type: 'device', serial: 'emulator-5554', status: 'cancelled', message: null });

    // Deploying again completes what was left out (T9: what is there is skipped).
    const again = await cancelledDeploy(pack, [d], () => false);
    assert.equal(again.report.devices[0].status, 'done');
    assert.deepEqual(again.report.summary, { devices: 1, done: 1, incomplete: 0, failed: 0, planned: 0 });
    assert.deepEqual(d.installs, [`${HOST}:6641`, `${INSTALLER}:149`, `${PINYIN}:40`, `${MACAW}:191`]);
    assert.equal(d.applies.length, 1);
});

test('cancel before the inbox is written: nothing goes into it (no pack, no password); while the pack is pushed: it is removed and the password never written', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5554', { sdk: 24, release: '7.0', abis: ['x86'] });
    const { report } = await cancelledDeploy(pack, [d], line => line.includes('--method info'), { password: Buffer.from(SECRET) });
    const r = report.devices[0];
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(r.undone, ['apply: CANCELLED']);
    assert.deepEqual(r.plugins.map(p => p.outcome), ['INSTALLED', 'INSTALLED', 'INSTALLED']);
    assert.ok(r.grants.every(g => g.outcome === 'GRANTED' || g.outcome === 'NOT_NEEDED'), JSON.stringify(r.grants));
    assert.equal(r.inbox, null);
    assert.deepEqual([d.inbox.size, d.applies, d.passwords], [0, [], []]);

    // The push route: cancelled while the slim pack is pushed. The pack is deleted again, the password never pushed.
    const e = fakeDevice('emulator-5554', { sdk: 24, release: '7.0', abis: ['x86'] });
    const pushed = await cancelledDeploy(pack, [e], line => line.includes(' push '), { password: Buffer.from(SECRET) });
    const p = pushed.report.devices[0];
    assert.equal(p.status, 'cancelled');
    assert.deepEqual(p.undone, ['apply: CANCELLED']);
    assert.equal(p.inbox.route, 'push');
    const pushes = pushed.fake.log.filter(l => l.startsWith(`-s ${e.serial} push `));
    assert.equal(pushes.length, 1);
    assert.ok(pushes[0].endsWith('aj6c-n0.aj6pack'), pushes[0]);
    assert.ok(e.shell.some(l => l.startsWith('rm -f ') && l.includes('aj6c-n0.aj6pack') && l.includes('aj6c-n0.pw')));
    assert.deepEqual([e.inbox.size, e.applies, e.passwords], [0, [], []]);
});

test('cancel after apply started: the task is waited for and reported as usual; nothing was left out, so the device is done', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5556');
    const { report, events } = await cancelledDeploy(pack, [d], line => line.includes('--method apply'), { password: Buffer.from(SECRET) });
    const r = report.devices[0];
    assert.equal(r.status, 'done');
    assert.deepEqual(r.undone, []);
    assert.deepEqual(report.summary, { devices: 1, done: 1, incomplete: 0, failed: 0, planned: 0, cancelled: 0 });
    assert.equal(r.task.state, 'done');
    assert.equal(r.result.settings.state, 'DONE');
    assert.deepEqual(d.passwords, [SECRET]);
    assert.equal(d.applies.length, 1);
    // The cancel came once apply was answered; the task events go on to the end.
    const types = events.map(e => e.type);
    assert.ok(types.indexOf('cancel') > types.indexOf('inbox'));
    assert.ok(types.lastIndexOf('task') > types.indexOf('cancel'));
    assert.ok(!JSON.stringify(events).includes(SECRET));
});

test('the command line: Ctrl+C cancels (exit 32, the summary says what was cancelled), a second Ctrl+C stops at once (130)', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5554');
    let interrupt = null;
    let removed = false;
    const exits = [];
    let shellAfter = 0;
    const r = await runCli(['deploy', pack], [d], {
        io: {
            onInterrupt: handler => {
                interrupt = handler;
                return () => (removed = true);
            },
            exit: code => exits.push(code),
        },
        wrap: fake => {
            const handle = fake.handle.bind(fake);
            fake.handle = async args => {
                const result = await handle(args);
                if (args[2] === 'install' && d.installs.length === 2) interrupt();
                else if (d.installs.length === 2 && args[2] === 'shell' && shellAfter++ === 0) interrupt();
                return result;
            };
        },
    });
    assert.equal(r.code, EXIT.CANCELLED, r.stdout + r.stderr);
    assert.deepEqual(exits, [130]);
    assert.ok(removed, 'the Ctrl+C handler is removed at the end');
    assert.ok(r.stderr.includes(`${DEPLOY_CANCEL}\nPress Ctrl+C again to stop at once.\n`), r.stderr);
    assert.match(r.stderr, /^autojs6-companion: stopped at once$/m);
    assert.match(r.stdout, /^emulator-5554 +pinyin4j +CANCELLED/m);
    assert.match(r.stdout, /^emulator-5554 +permissions +GRANTED 0\/3 +granted: -; cancelled: post_notifications, all_files_access, accessibility_service/m);
    assert.match(r.stdout, /^emulator-5554 +device +CANCELLED /m);
    assert.match(r.stdout, /^deploy: 1 device\(s\): 0 done, 0 incomplete, 0 failed, 1 cancelled/m);

    // Cancelled before the device started: the row says so.
    const early = await runCli(['deploy', pack], [fakeDevice('emulator-5554')], {
        io: { onInterrupt: handler => ((interrupt = handler), () => undefined) },
        wrap: fake => {
            const handle = fake.handle.bind(fake);
            fake.handle = async args => {
                const result = await handle(args);
                if (args[0] === 'devices') interrupt();
                return result;
            };
        },
    });
    assert.equal(early.code, EXIT.CANCELLED);
    assert.match(early.stdout, /^emulator-5554 +device +CANCELLED +not started/m);
});

test('the command line with --events: a line cancel on the standard input cancels; its end does not; without --events it is not read', async () => {
    const pack = await makePack();
    const d = fakeDevice('emulator-5554');
    const stdin = new PassThrough();
    const r = await runCli(['deploy', pack, '--events'], [d], {
        io: { stdin },
        wrap: fake => {
            const handle = fake.handle.bind(fake);
            fake.handle = async args => {
                const result = await handle(args);
                if (args[2] === 'install' && d.installs.length === 2) {
                    stdin.write('  cancel\r\n');
                    await new Promise(resolve => setImmediate(resolve));
                }
                return result;
            };
        },
    });
    assert.equal(r.code, EXIT.CANCELLED, r.stderr);
    const lines = streamLines(r);
    assert.ok(lines.some(l => l.type === 'cancel' && l.serial === null && l.message === DEPLOY_CANCEL));
    assert.deepEqual(lines.filter(l => l.type === 'device').map(l => l.status), ['started', 'cancelled']);
    const result = lines.at(-1);
    assert.equal(result.type, 'result');
    assert.equal(result.exitCode, EXIT.CANCELLED);
    assert.equal(result.report.summary.cancelled, 1);
    assert.ok(r.stderr.includes(`${DEPLOY_CANCEL}\n`));
    assert.ok(!r.stderr.includes('Press Ctrl+C again'));

    // The end of the standard input is not a cancel; without --events a cancel line is not read. With the hooks there
    // and no cancel, the output is that of 1.1.0.
    const closed = new PassThrough();
    closed.end();
    const ended = await runCli(['deploy', pack, '--events'], [fakeDevice('emulator-5554')], { io: { stdin: closed, onInterrupt: () => () => undefined } });
    assert.equal(ended.code, EXIT.OK, ended.stderr);
    assert.ok(!streamLines(ended).some(l => l.type === 'cancel'));
    assert.equal('cancelled' in streamLines(ended).at(-1).report.summary, false);
    const unread = new PassThrough();
    unread.write('cancel\n');
    const plain = await runCli(['deploy', pack, '--json'], [fakeDevice('emulator-5554')], { io: { stdin: unread, onInterrupt: () => () => undefined } });
    assert.equal(plain.code, EXIT.OK, plain.stderr);
    const without = await runCli(['deploy', pack, '--json'], [fakeDevice('emulator-5554')]);
    assert.deepEqual(withoutDurations(JSON.parse(plain.stdout)), withoutDurations(JSON.parse(without.stdout)));
    assert.equal(plain.stderr, without.stderr);
});
