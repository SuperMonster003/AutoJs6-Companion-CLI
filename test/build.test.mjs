// build (ROADMAP P9.1) without network: plugin specs and lists, permission profiles, settings archives, files, and
// whole builds from a fake official index (embedded, manifest-only, ABI choice, retired names), checked as inspect
// checks them; refusals (D4, R3, unknown names and versions, inputs) write nothing; R4 for the output; the events of
// the library (P9.2); cancelling (P11.3).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    build,
    BuildRefusedError,
    CancelledError,
    DEFAULT_ABIS,
    EXIT,
    exitCodeOf,
    FileSource,
    inspectFile,
    inspectSource,
    localTime,
    main,
    parsePluginList,
    parsePluginSpec,
    PERMISSION_IDS,
    readEntryBytes,
    readPermissions,
    readSettingsArchiveFacts,
    UsageError,
} from '../dist/index.js';
import { buildSignedApk, OTHER_CERTIFICATE } from './helpers/apk.mjs';
import { buildZip } from './helpers/zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(here, 'fixtures', 'samples', 'valid-full.aj6pack');
const PREFIX = 'io.github.supermonster003.autojs6.plugin.';
const HOST = 'org.autojs.autojs6';
const PINYIN = `${PREFIX}pinyin4j`;
const MACAW = `${PREFIX}three.macaw.speech`;
const MCP = `${PREFIX}mcp.server`;
const OLD_IMAGE = `${PREFIX}imageviewer`;
const OFFICIAL = '31a681fcfffb3e428420cae280ded89292b12a3b0f59e19b7a73e32a8ae4c213';
const CREATED = new Date(Date.UTC(2026, 10, 16, 12, 0, 0));
// Setting values that must never reach the output (R4).
const SECRETS = ['SECRET-TOKEN-7f3a9c', 'plugin-secret-b81e'];

const temps = [];
after(async () => {
    for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function tempDir() {
    const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-build-'));
    temps.push(dir);
    return dir;
}

const sha256 = data => createHash('sha256').update(data).digest('hex');
const b64 = n => Buffer.alloc(n, 7).toString('base64');

const APKS = {
    host: buildSignedApk({ packageName: HOST, versionCode: 6650, versionName: '6.8.2' }),
    pinyin: buildSignedApk({ packageName: PINYIN, versionCode: 40, versionName: '1.4.0' }),
    pinyin39: buildSignedApk({ packageName: PINYIN, versionCode: 39, versionName: '1.3.9' }),
    macaw64: buildSignedApk({ packageName: MACAW, versionCode: 191, versionName: '1.6.0', abis: ['x86_64'], minSdk: 26 }),
    macawArm: buildSignedApk({ packageName: MACAW, versionCode: 191, versionName: '1.6.0', abis: ['arm64-v8a'], minSdk: 26 }),
    mcp: buildSignedApk({ packageName: MCP, versionCode: 12, versionName: '1.2.0' }),
    image: buildSignedApk({ packageName: OLD_IMAGE, versionCode: 30, versionName: '3.0.0' }),
};

/**
 * A fake official index: Pinyin4j 1.4.0 (and 1.3.9), 3-Macaw Speech 1.6.0 (arm64-v8a and x86_64), MCP Server 1.2.0,
 * and the retired Image Viewer 3.0.0 (replaced by 3-Maple Image). [serve] changes what a URL returns.
 */
function fakeIndex(serve = {}) {
    const files = new Map();
    const target = (pkg, versionCode, versionName, name, data) => {
        const url = `https://example.invalid/${name}`;
        files.set(url, serve[name] ?? data);
        return { packageName: pkg, versionCode, versionName, name, url, sha256: sha256(serve[name] ?? data), sizeBytes: (serve[name] ?? data).length, signerSha256: [OFFICIAL] };
    };
    const releases = {
        [PINYIN]: { title: 'Pinyin4j', versions: { 40: { name: '1.4.0', targets: { any: target(PINYIN, 40, '1.4.0', 'pinyin.apk', APKS.pinyin) } }, 39: { name: '1.3.9', targets: { any: target(PINYIN, 39, '1.3.9', 'pinyin39.apk', APKS.pinyin39) } } }, latest: 40, requiresHostVersion: 6641 },
        [MACAW]: { title: '3-Macaw Speech', versions: { 191: { name: '1.6.0', targets: { 'arm64-v8a': target(MACAW, 191, '1.6.0', 'macaw-arm64-v8a.apk', APKS.macawArm), x86_64: target(MACAW, 191, '1.6.0', 'macaw-x86_64.apk', APKS.macaw64) } } }, latest: 191, requiresHostVersion: null },
        [MCP]: { title: 'MCP Server', versions: { 12: { name: '1.2.0', targets: { any: target(MCP, 12, '1.2.0', 'mcp.apk', APKS.mcp) } } }, latest: 12, requiresHostVersion: null, signers: serve.mcpSigners },
        [OLD_IMAGE]: { title: 'Image Viewer', versions: { 30: { name: '3.0.0', targets: { any: target(OLD_IMAGE, 30, '3.0.0', 'image.apk', APKS.image) } } }, latest: 30, requiresHostVersion: null },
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
            new Map(
                Object.entries(releases).map(([pkg, r]) => [
                    pkg,
                    { packageName: pkg, title: r.title, versionCode: r.latest, versionName: r.versions[r.latest].name, requiresHostVersion: r.requiresHostVersion, supportedAbis: null, assets: [] },
                ]),
            ),
        retiredPackages: async () => new Map([[OLD_IMAGE, `${PREFIX}three.maple.image`]]),
        releaseManifest: async () => null,
        resolve: async (pkg, versionCode, abis) => {
            const r = releases[pkg];
            const v = r?.versions[versionCode];
            if (!v) return null;
            const t = v.targets.any ?? v.targets[abis.find(a => v.targets[a])] ?? v.targets['arm64-v8a'];
            return { manifest: { versionName: v.name, signerSha256: r.signers ?? [OFFICIAL] }, target: t };
        },
    };
    return index;
}

/** A settings archive: a plain category, a sealed one with a password slot (credentials), a plugin with a value. */
function settingsArchive(options = {}) {
    const manifest = {
        format: 'autojs6-settings',
        formatVersion: 1,
        exportedAt: '2026-11-15T10:00:00+08:00',
        host: { packageName: HOST, versionCode: 6641, versionName: '6.8.1' },
        device: { model: 'XQ-AT72', sdk: 31 },
        categories: [{ id: 'general', entries: 1, sensitive: false }, ...(options.sealed === false ? [] : [{ id: 'credentials', entries: 1, sensitive: true }])],
        plugins: [{ id: MCP, entries: 1, sensitive: false }],
    };
    const slots = [{ kind: 'device', kdf: 'HKDF-SHA256', fingerprint: '0123456789abcdef', nonce: b64(12), key: b64(48) }];
    if (options.password !== false) slots.push({ kind: 'password', kdf: 'PBKDF2-HMAC-SHA256', iterations: 100000, salt: b64(16), nonce: b64(12), key: b64(48) });
    const entries = [
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)), method: 8 },
        { name: 'categories/general.json', data: Buffer.from(JSON.stringify({ id: 'general', stores: { default: { k_token: { t: 'string', v: SECRETS[0] } } } })), method: 8 },
        { name: `plugins/${MCP}/settings.json`, data: Buffer.from(JSON.stringify({ secret: SECRETS[1] })), method: 8 },
    ];
    if (options.sealed !== false) {
        entries.push({ name: 'categories/credentials.json', data: Buffer.from(JSON.stringify({ id: 'credentials', sealed: { version: 1, cipher: 'AES-256-GCM', nonce: b64(12), data: b64(40), slots } })), method: 8 });
    }
    return buildZip(entries);
}

async function runCli(argv, options = {}) {
    const out = [];
    const err = [];
    const cache = options.cache ?? (await tempDir());
    const index = options.index ?? fakeIndex();
    const code = await main(argv, {
        stdout: t => out.push(t),
        stderr: t => err.push(t),
        env: { AUTOJS6_COMPANION_CACHE: cache },
        version: '1.1.0',
        index,
        createdAt: CREATED,
    });
    return { code, stdout: out.join(''), stderr: err.join(''), index, cache };
}

test('plugin specs and lists: name[@versionCode], manifest-only lines, comments, a BOM; errors name the line', () => {
    assert.deepEqual({ ...parsePluginSpec('mcp.server') }, { name: 'mcp.server' });
    assert.deepEqual(parsePluginSpec(' pinyin4j@40 '), { name: 'pinyin4j', versionCode: 40 });
    assert.equal(parsePluginSpec(`${PINYIN}@latest`).versionCode, undefined);
    for (const bad of ['', 'a b', 'x@0', 'x@1.2', 'x@-3']) assert.throws(() => parsePluginSpec(bad), UsageError, bad);
    const list = parsePluginList('\uFEFF# plugins of the lab\r\nmcp.server\n\n  pinyin4j@39   manifest-only  # old one\nthree.macaw.speech\n');
    assert.deepEqual(
        list.map(s => [s.name, s.versionCode ?? null, s.embed ?? null]),
        [
            ['mcp.server', null, null],
            ['pinyin4j', 39, false],
            ['three.macaw.speech', null, null],
        ],
    );
    assert.throws(() => parsePluginList('mcp.server\nmcp.server extra'), /line 2 of the plugin list/);
    assert.throws(() => parsePluginList('ok\nbad@x'), /line 2 of the plugin list: bad@x is not a plugin/);
});

test('permission profiles: ids, the accessibility service, JSON files, packs; unknown ids refused', async () => {
    assert.deepEqual(await readPermissions('all_files_access, accessibility_service,post_notifications'), { entries: ['all_files_access', 'post_notifications'], accessibilityService: true });
    assert.deepEqual(await readPermissions(['usage_stats']), { entries: ['usage_stats'], accessibilityService: false });
    assert.deepEqual(await readPermissions({ entries: ['shizuku'], accessibilityService: true }), { entries: ['shizuku'], accessibilityService: true });
    assert.equal(PERMISSION_IDS.length, 13);
    await assert.rejects(readPermissions('all_files_access,root_access'), /root_access is not a permission of AutoJs6; known: all_files_access, /);
    await assert.rejects(readPermissions(''), UsageError);
    const dir = await tempDir();
    const json = path.join(dir, 'profile.json');
    await writeFile(json, JSON.stringify({ entries: ['local_network'], accessibilityService: false }));
    assert.deepEqual(await readPermissions(json), { entries: ['local_network'], accessibilityService: false });
    const array = path.join(dir, 'ids.json');
    await writeFile(array, JSON.stringify(['project_media', 'accessibility_service']));
    assert.deepEqual(await readPermissions(array), { entries: ['project_media'], accessibilityService: true });
    const broken = path.join(dir, 'broken.json');
    await writeFile(broken, '{"entries": 3}');
    await assert.rejects(readPermissions(broken), /expected an array of ids/);
    // A pack: its profile as it is.
    const source = await FileSource.open(SAMPLE);
    const sample = (await inspectSource(source)).manifest.permissions;
    await source.close();
    assert.deepEqual(await readPermissions(SAMPLE), sample);
});

test('settings archive facts: categories, plugin ids, sealed parts and the password slot, who exported it', async () => {
    const facts = await readSettingsArchiveFacts(settingsArchive());
    assert.deepEqual(facts.problems, []);
    assert.deepEqual(
        { categories: facts.categories, pluginIds: facts.pluginIds, sealed: facts.sealed, passwordSlot: facts.passwordSlot, host: facts.host, device: facts.device },
        { categories: 2, pluginIds: [MCP], sealed: true, passwordSlot: true, host: { packageName: HOST, versionCode: 6641, versionName: '6.8.1' }, device: { model: 'XQ-AT72', sdk: 31 } },
    );
    const deviceOnly = await readSettingsArchiveFacts(settingsArchive({ password: false }));
    assert.deepEqual([deviceOnly.sealed, deviceOnly.passwordSlot], [true, false]);
    const plain = await readSettingsArchiveFacts(settingsArchive({ sealed: false }));
    assert.deepEqual([plain.sealed, plain.passwordSlot, plain.categories], [false, false, 1]);
    const broken = await readSettingsArchiveFacts(Buffer.from('not a zip'));
    assert.ok(broken.problems.length > 0);
});

test('build a pack: embedded and manifest-only plugins for an ABI, settings, permissions, files, AutoJs6; checked as inspect checks it', async () => {
    const dir = await tempDir();
    const settings = path.join(dir, 'settings.zip');
    await writeFile(settings, settingsArchive());
    const hostApk = path.join(dir, 'autojs6.apk');
    await writeFile(hostApk, APKS.host);
    const files = path.join(dir, 'files');
    await mkdir(path.join(files, 'scripts', 'lib'), { recursive: true });
    await writeFile(path.join(files, 'scripts', 'main.js'), 'toast("hi")\n');
    await writeFile(path.join(files, 'scripts', 'lib', 'util.js'), 'module.exports = {}\n');
    await writeFile(path.join(files, 'README.txt'), 'pack \u00E9\n');
    const list = path.join(dir, 'plugins.txt');
    await writeFile(list, '# lab\nthree.macaw.speech\npinyin4j@39 manifest-only\n');
    const output = path.join(dir, 'lab.aj6pack');
    const r = await runCli([
        'build', output,
        '--plugin', 'mcp.server',
        '--plugins-file', list,
        '--abi', 'x86_64,x86',
        '--settings', settings,
        '--permissions', 'all_files_access,accessibility_service',
        '--files-dir', files,
        '--files', 'overwrite',
        '--host-apk', hostApk,
        '--name', 'Lab \u00E9quipe',
        '--json',
    ]);
    assert.equal(r.code, EXIT.OK, r.stderr + r.stdout);
    const report = JSON.parse(r.stdout);
    assert.equal(report.command, 'build');
    assert.equal(report.exitCode, 0);
    assert.equal(report.pack.path, output);
    assert.equal(report.pack.createdAt, localTime(CREATED));
    assert.deepEqual(report.host, { packageName: HOST, versionCode: 6650, versionName: '6.8.2', source: 'host-apk', embedded: true, sizeBytes: APKS.host.length });
    assert.deepEqual(report.device, { model: 'autojs6-companion 1.1.0', sdk: 31, abis: ['x86_64', 'x86'] });
    assert.deepEqual(
        report.plugins.map(p => [p.packageName, p.versionCode, p.embedded, p.abis, p.latest]),
        [
            [MCP, 12, true, [], true],
            [MACAW, 191, true, ['x86_64'], true],
            [PINYIN, 39, false, [], false],
        ],
    );
    assert.deepEqual(report.settings, { source: 'settings.zip', sizeBytes: settingsArchive().length, categories: 2, plugins: 1, sealed: true, passwordSlot: true });
    assert.deepEqual(report.permissions, { entries: ['all_files_access'], accessibilityService: true });
    assert.equal(report.files.count, 3);
    // Only the packages that go in were downloaded: the x86_64 one of 3-Macaw Speech, not the manifest-only Pinyin4j.
    assert.deepEqual(r.index.requests.sort(), ['https://example.invalid/macaw-x86_64.apk', 'https://example.invalid/mcp.apk']);

    // The pack passes the checks of inspect, with the entries and fields of pack-format-v1.md.
    const checked = await inspectFile(output);
    assert.deepEqual(checked.problems, []);
    const m = checked.manifest;
    assert.equal(m.name, 'Lab \u00E9quipe');
    assert.equal(m.host.apk.file, 'host/base.apk');
    assert.deepEqual(m.plugins.map(p => p.apk?.file ?? null), [`plugins/${MCP}/base.apk`, `plugins/${MACAW}/base.apk`, null]);
    assert.deepEqual(m.plugins.map(p => p.minSdk), [24, 26, null]);
    assert.deepEqual(m.plugins.map(p => p.requiresHostVersion), [null, null, null]);
    assert.deepEqual(m.plugins[0].signerSha256, [OFFICIAL]);
    assert.deepEqual(m.files.entries.map(f => f.path), ['README.txt', 'scripts/lib/util.js', 'scripts/main.js']);
    assert.equal(m.files.policyHint, 'overwrite');
    assert.deepEqual([m.settings.sealed, m.settings.passwordSlot, m.settings.plugins], [true, true, 1]);
    assert.deepEqual(m.permissions, { entries: ['all_files_access'], accessibilityService: true });
    const inspect = await runCli(['inspect', output]);
    assert.equal(inspect.code, EXIT.OK, inspect.stdout);
    assert.match(inspect.stdout, /structure: PASS \(0 problems\)/);
    // Nothing left next to the pack.
    assert.deepEqual((await readdir(dir)).sort(), ['autojs6.apk', 'files', 'lab.aj6pack', 'plugins.txt', 'settings.zip']);

    // R4: no setting value in the output; progress on stderr, at most every quarter.
    for (const value of SECRETS) assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value));
    assert.match(r.stderr, /^embedding io\.github\.supermonster003\.autojs6\.plugin\.three\.macaw\.speech 1\.6\.0 \(191\) for macaw-x86_64\.apk$/m);
    assert.match(r.stderr, /^listing io\.github\.supermonster003\.autojs6\.plugin\.pinyin4j 1\.3\.9 \(39\) \(manifest-only\)$/m);
    assert.match(r.stderr, /^writing lab\.aj6pack \(\d+ entries\)$/m);

    // The text summary, from the package store this time; an existing pack needs --force.
    const again = await runCli(['build', output, '--plugin', 'mcp.server', '--abi', 'x86_64'], { cache: r.cache });
    assert.equal(again.code, EXIT.FILE);
    assert.match(again.stderr, /lab\.aj6pack exists; pass --force to replace it/);
    const text = await runCli(['build', output, '--plugin', 'mcp.server,three.macaw.speech', '--force'], { cache: r.cache });
    assert.equal(text.code, EXIT.OK, text.stderr);
    assert.deepEqual(text.index.requests, ['https://example.invalid/macaw-arm64-v8a.apk']);
    for (const row of [
        /^build lab\.aj6pack: for arm64-v8a$/m,
        /^AutoJs6 +NAMED +6\.8\.1 \(6641\) not embedded; the first AutoJs6 with companion packs$/m,
        /^mcp\.server +EMBEDDED +1\.2\.0 \(12\), latest; no native code, \d+ bytes \(package store\)$/m,
        /^three\.macaw\.speech +EMBEDDED +1\.6\.0 \(191\), latest; arm64-v8a, \d+ bytes$/m,
        /^build: .*lab\.aj6pack: \d+ bytes, SHA-256 [0-9a-f]{64}; checked as inspect checks it/m,
    ]) {
        assert.match(text.stdout, row);
    }
    assert.deepEqual((await inspectFile(output)).problems, []);
});

test('build defaults (T45): AutoJs6 named by the settings archive or the default, device of the archive, arm64-v8a', async () => {
    const dir = await tempDir();
    const settings = path.join(dir, 'settings.zip');
    await writeFile(settings, settingsArchive({ sealed: false }));
    const output = path.join(dir, 'settings.aj6pack');
    const r = await runCli(['build', output, '--settings', settings, '--json']);
    assert.equal(r.code, EXIT.OK, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.deepEqual(report.host, { packageName: HOST, versionCode: 6641, versionName: '6.8.1', source: 'settings', embedded: false, sizeBytes: null });
    assert.deepEqual(report.device, { model: 'autojs6-companion 1.1.0', sdk: 31, abis: [...DEFAULT_ABIS] });
    assert.deepEqual(r.index.requests, []);
    // A pack as the settings input: its archive as it is.
    const fromPack = path.join(dir, 'from-pack.aj6pack');
    const r2 = await runCli(['build', fromPack, '--settings', SAMPLE, '--permissions', SAMPLE, '--json']);
    assert.equal(r2.code, EXIT.OK, r2.stderr);
    const source = await FileSource.open(SAMPLE);
    const inspected = await inspectSource(source);
    const original = await readEntryBytes(source, inspected.verified.get('settings/archive.zip'), 1 << 20);
    await source.close();
    const built = await FileSource.open(fromPack);
    const again = await inspectSource(built);
    assert.deepEqual(again.problems, []);
    assert.ok((await readEntryBytes(built, again.verified.get('settings/archive.zip'), 1 << 20)).equals(original));
    assert.deepEqual(again.manifest.permissions, inspected.manifest.permissions);
    await built.close();
    // Permissions only: the default AutoJs6 and SDK.
    const r3 = await runCli(['build', path.join(dir, 'p.aj6pack'), '--permissions', 'shizuku', '--json']);
    assert.equal(r3.code, EXIT.OK, r3.stderr);
    assert.deepEqual([JSON.parse(r3.stdout).host.source, JSON.parse(r3.stdout).device.sdk], ['default', 24]);
});

test('retired names (Q18 A): planned as usual with a note when the index lists them, refused with the replacement when not', async () => {
    const dir = await tempDir();
    const r = await runCli(['build', path.join(dir, 'old.aj6pack'), '--plugin', 'imageviewer', '--manifest-only', '--json']);
    assert.equal(r.code, EXIT.OK, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.plugins[0].replacement, `${PREFIX}three.maple.image`);
    assert.ok(report.notes.some(n => n.includes('is retired; its replacement is') && n.includes('Q18 A')));
    const gone = await runCli(['build', path.join(dir, 'gone.aj6pack'), '--plugin', 'opencc']);
    assert.equal(gone.code, EXIT.CHECK_FAILED);
    assert.match(gone.stderr, /opencc is not in the official index of AutoJs6 plugins/);
    assert.match(gone.stderr, /It was retired; its replacement is io\.github\.supermonster003\.autojs6\.plugin\.three\.hanzi\.cc\./);
});

test('refusals write nothing: unknown plugins and versions (D4), packages not official or not as listed (R3), inputs', async () => {
    const dir = await tempDir();
    const output = path.join(dir, 'x.aj6pack');
    const cases = [
        [['--plugin', 'com.example.tool'], {}, EXIT.CHECK_FAILED, /com\.example\.tool is not in the official index[\s\S]*Only official plugins go into a pack \(D4\)/],
        [['--plugin', 'pinyin4j@41'], {}, EXIT.CHECK_FAILED, /version 41 of io\.github\.supermonster003\.autojs6\.plugin\.pinyin4j is not in the official index[\s\S]*The latest is 1\.4\.0 \(40\)\./],
        [['--plugin', 'mcp.server'], { 'mcp.apk': buildSignedApk({ packageName: MCP, versionCode: 12, certificate: OTHER_CERTIFICATE }) }, EXIT.CHECK_FAILED, /the downloaded package of .*mcp\.server is not signed with the official certificate \(R3\)/],
        [['--plugin', 'mcp.server'], { 'mcp.apk': buildSignedApk({ packageName: MCP, versionCode: 13 }) }, EXIT.CHECK_FAILED, /the downloaded package is .*mcp\.server 13, not .*mcp\.server 12 \(R3\)/],
        [['--plugin', 'mcp.server'], { mcpSigners: ['00'.repeat(32)] }, EXIT.CHECK_FAILED, /mcp\.server 12 is not signed with the official certificate in the index \(D4\)/],
        [['--plugin', 'mcp.server,mcp.server'], {}, EXIT.USAGE, /io\.github\.supermonster003\.autojs6\.plugin\.mcp\.server is listed twice/],
        [['--plugin', 'mcp.server', '--abi', 'mips 64'], {}, EXIT.USAGE, /--abi: mips 64 is not an ABI/],
        [[], {}, EXIT.USAGE, /build needs something to put in the pack/],
        [['--permissions', 'storage'], {}, EXIT.USAGE, /storage is not a permission of AutoJs6/],
        [['--permissions', 'shizuku', '--files', 'skip'], {}, EXIT.USAGE, /--files is the policy of --files-dir; give --files-dir too/],
        [['--permissions', 'shizuku', '--name', 'two\nlines'], {}, EXIT.USAGE, /--name must be one line of at most 256 bytes/],
        [['--permissions', 'shizuku', '--serial', 'x'], {}, EXIT.USAGE, /build does not take --serial/],
    ];
    for (const [args, serve, code, message] of cases) {
        const r = await runCli(['build', output, ...args], { index: fakeIndex(serve) });
        assert.equal(r.code, code, `${args.join(' ')}: ${r.stderr}`);
        assert.match(r.stderr, message, args.join(' '));
        assert.deepEqual(await readdir(dir), [], args.join(' '));
    }
    const notPack = await runCli(['build', path.join(dir, 'x.zip'), '--permissions', 'shizuku']);
    assert.equal(notPack.code, EXIT.USAGE);
    assert.match(notPack.stderr, /the pack must be a \.aj6pack file/);

    const plugin = path.join(await tempDir(), 'plugin.apk');
    await writeFile(plugin, APKS.pinyin);
    const r = await runCli(['build', output, '--host-apk', plugin]);
    assert.equal(r.code, EXIT.CHECK_FAILED);
    assert.match(r.stderr, /--host-apk is io\.github\.supermonster003\.autojs6\.plugin\.pinyin4j, not AutoJs6/);
    const unofficial = path.join(await tempDir(), 'host.apk');
    await writeFile(unofficial, buildSignedApk({ packageName: HOST, versionCode: 6650, certificate: OTHER_CERTIFICATE }));
    const r2 = await runCli(['build', output, '--host-apk', unofficial]);
    assert.equal(r2.code, EXIT.CHECK_FAILED);
    assert.match(r2.stderr, /--host-apk is not signed with the official certificate of AutoJs6 \(R3\)/);

    const bad = path.join(await tempDir(), 'settings.zip');
    await writeFile(bad, buildZip([{ name: 'manifest.json', data: Buffer.from('{"format": "other"}'), method: 8 }]));
    const r3 = await runCli(['build', output, '--settings', bad]);
    assert.equal(r3.code, EXIT.CHECK_FAILED);
    assert.match(r3.stderr, /^ {2}FAIL /m);
    assert.match(r3.stderr, /Export it with "Manage AutoJs6 settings > Export settings" on a device\./);
    const r4 = await runCli(['build', output, '--settings', path.join(here, 'fixtures', 'samples', 'valid-minimal.aj6pack')]);
    assert.equal(r4.code, EXIT.CHECK_FAILED);
    assert.match(r4.stderr, /valid-minimal\.aj6pack is a pack without settings/);
    const r5 = await runCli(['build', output, '--settings', path.join(dir, 'missing.zip')]);
    assert.equal(r5.code, EXIT.FILE);
    const empty = await tempDir();
    const r6 = await runCli(['build', output, '--files-dir', empty]);
    assert.equal(r6.code, EXIT.USAGE);
    assert.match(r6.stderr, /has no file/);
    assert.deepEqual(await readdir(dir), []);
});

test('the library: build with events (resolve, download, write, check); a listener that throws stops nothing', async () => {
    const dir = await tempDir();
    const events = [];
    const report = await build(
        { output: path.join(dir, 'lib.aj6pack'), plugins: ['mcp.server', { name: 'pinyin4j', embed: false }], abis: ['x86_64'], createdAt: CREATED },
        {
            index: () => fakeIndex(),
            cacheDir: await tempDir(),
            version: '1.1.0',
            onEvent: event => {
                events.push(event);
                throw new Error('a listener that fails');
            },
        },
    );
    assert.equal(report.plugins.length, 2);
    assert.deepEqual(events.map(e => e.type).filter((t, i, all) => t !== all[i - 1]), ['resolve', 'download', 'resolve', 'write', 'check']);
    for (const e of events) assert.equal(e.serial, null);
    const downloads = events.filter(e => e.type === 'download');
    assert.equal(downloads.at(-1).percent, 100);
    assert.equal(downloads.at(-1).doneBytes, downloads.at(-1).totalBytes);
    assert.deepEqual(downloads.map(d => d.percent), [...new Set(downloads.map(d => d.percent))].sort((a, b) => a - b));
    assert.ok(downloads.filter(d => d.message !== null).length <= 5);
    assert.deepEqual(events.filter(e => e.type === 'resolve').map(e => [e.packageName, e.embedded]), [[MCP, true], [PINYIN, false]]);
    await assert.rejects(
        build({ output: path.join(dir, 'lib.aj6pack'), plugins: ['nope.plugin.x'] }, { index: () => fakeIndex(), cacheDir: dir }),
        e => e instanceof BuildRefusedError || /exists/.test(e.message),
    );
});

test('build --events: the start line, resolve / download / write / check lines, the result with the report of --json (P11.2, T49)', async () => {
    const dir = await tempDir();
    const settings = path.join(dir, 'settings.zip');
    await writeFile(settings, settingsArchive());
    const output = path.join(dir, 'events.aj6pack');
    const argv = ['build', output, '--plugin', 'mcp.server,pinyin4j', '--abi', 'x86_64', '--settings', settings];
    const out = [];
    const err = [];
    const code = await main([...argv, '--events', '--json'], { stdout: t => out.push(t), stderr: t => err.push(t), env: { AUTOJS6_COMPANION_CACHE: await tempDir() }, version: '1.1.0', index: fakeIndex(), createdAt: CREATED });
    assert.equal(code, EXIT.OK, err.join(''));
    for (const chunk of out) assert.ok(chunk.endsWith('\n') && chunk.indexOf('\n') === chunk.length - 1, `one line per write: ${chunk}`);
    const lines = out.map(chunk => JSON.parse(chunk));
    assert.deepEqual(lines[0], { type: 'start', schema: 1, version: '1.1.0', command: 'build', serials: [] });
    const events = lines.slice(1, -1);
    assert.deepEqual(events.map(e => e.type).filter((t, i, all) => t !== all[i - 1]), ['resolve', 'download', 'resolve', 'download', 'write', 'check']);
    for (const e of events) assert.equal(e.serial, null);
    // Every progress line on stderr has its event, in the same order.
    assert.deepEqual(err.join('').split('\n').filter(Boolean), events.filter(e => e.message !== null).map(e => e.message));
    const result = lines.at(-1);
    assert.deepEqual(Object.keys(result), ['type', 'exitCode', 'report']);
    assert.equal(result.exitCode, EXIT.OK);
    // The report is the object --json prints (the same pack again).
    const json = await runCli([...argv, '--json', '--force']);
    assert.equal(json.code, EXIT.OK, json.stderr);
    const strip = value => JSON.parse(JSON.stringify(value, (key, v) => (key === 'durationMs' ? 0 : v)));
    assert.deepEqual(strip(result.report), strip(JSON.parse(json.stdout)));
    // R4: no setting value.
    for (const value of SECRETS) assert.ok(!out.join('').includes(value) && !err.join('').includes(value), value);

    // A refused build ends with an error line and writes nothing.
    const refused = path.join(dir, 'refused.aj6pack');
    const r = await runCli(['build', refused, '--plugin', 'nope.plugin.x', '--events']);
    assert.equal(r.code, EXIT.CHECK_FAILED);
    const refusedLines = r.stdout.trimEnd().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(refusedLines.map(l => l.type), ['start', 'error']);
    assert.equal(refusedLines[1].exitCode, EXIT.CHECK_FAILED);
    assert.ok(r.stderr.startsWith(`autojs6-companion: ${refusedLines[1].message}\n`), r.stderr);
    assert.ok(!(await readdir(dir)).includes('refused.aj6pack'));
    const usage = await runCli(['build', refused, '--files', 'skip', '--events']);
    assert.equal(usage.code, EXIT.USAGE);
    assert.deepEqual(usage.stdout.trimEnd().split('\n').map(l => JSON.parse(l).type), ['start', 'error']);
});

// Cancelling (P11.3, T51).
const BUILD_CANCEL = 'cancelling: a download under way stops; the pack is not written unless it is being written already';

/** A fetch that sends the first 100 bytes of [data] and then waits until the request is aborted. */
function stallingFetch(data, before = async () => undefined) {
    const requests = [];
    const fetch = async (url, init) => {
        requests.push(url);
        await before();
        const signal = init.signal;
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array(data.subarray(0, 100)));
            },
            pull(controller) {
                return new Promise(resolve => {
                    const stop = () => {
                        controller.error(signal.reason);
                        resolve();
                    };
                    if (signal.aborted) stop();
                    else signal.addEventListener('abort', stop, { once: true });
                });
            },
        });
        return new Response(body, { status: 200, headers: { ETag: '"e"', 'Content-Length': String(data.length) } });
    };
    return { fetch, requests };
}

async function storeFiles(cache) {
    return readdir(path.join(cache, 'packages')).catch(() => []);
}

async function cancelledBuild(abortWhen, index = fakeIndex()) {
    const dir = await tempDir();
    const cache = await tempDir();
    const controller = new AbortController();
    const events = [];
    const error = await build(
        { output: path.join(dir, 'cancelled.aj6pack'), plugins: ['mcp.server', { name: 'pinyin4j', embed: false }], abis: ['x86_64'], createdAt: CREATED, signal: controller.signal },
        {
            index: () => index,
            cacheDir: cache,
            version: '1.2.0',
            onEvent: event => {
                events.push(event);
                if (!controller.signal.aborted && abortWhen(event)) controller.abort();
            },
        },
    ).then(
        () => null,
        e => e,
    );
    return { error, events, dir, cache, index };
}

test('build cancelled before a download: nothing is downloaded or written', async () => {
    const { error, events, dir, cache, index } = await cancelledBuild(e => e.type === 'resolve' && e.packageName === MCP);
    assert.ok(error instanceof CancelledError, String(error));
    assert.equal(error.message, 'cancelled; the pack was not written');
    assert.equal(exitCodeOf(error), EXIT.CANCELLED);
    assert.deepEqual(index.requests, []);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(await storeFiles(cache), []);
    assert.deepEqual(events.filter(e => e.type === 'cancel'), [{ type: 'cancel', serial: null, message: BUILD_CANCEL }]);
    assert.ok(!events.some(e => e.type === 'download' || e.type === 'write'));
});

test('build cancelled while downloading: the download stops and leaves no part; no pack and no temporary file', async () => {
    const index = fakeIndex();
    const stalling = stallingFetch(APKS.mcp);
    index.fetch = stalling.fetch;
    const { error, events, dir, cache } = await cancelledBuild(e => e.type === 'download' && e.doneBytes > 0, index);
    assert.ok(error instanceof CancelledError, String(error));
    assert.deepEqual(stalling.requests, ['https://example.invalid/mcp.apk']);
    assert.deepEqual(events.filter(e => e.type === 'download').map(e => e.doneBytes), [100]);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(await storeFiles(cache), []);
});

test('build cancelled before the pack is written: no pack and no temporary file; the finished download stays in the package store', async () => {
    const { error, events, dir, cache } = await cancelledBuild(e => e.type === 'download' && e.percent === 100);
    assert.ok(error instanceof CancelledError, String(error));
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(await storeFiles(cache), [`${sha256(APKS.mcp)}.apk`]);
    assert.ok(!events.some(e => e.type === 'write' || e.type === 'check'));
});

test('build --events: a line cancel on the standard input cancels (exit 32, the error line); the process ends with its standard input open', async () => {
    const dir = await tempDir();
    const output = path.join(dir, 'cli.aj6pack');
    const stdin = new PassThrough();
    const index = fakeIndex();
    index.fetch = stallingFetch(APKS.mcp, async () => {
        stdin.write('cancel\n');
        await new Promise(resolve => setImmediate(resolve));
    }).fetch;
    const out = [];
    const err = [];
    const code = await main(['build', output, '--plugin', 'mcp.server', '--abi', 'x86_64', '--events'], {
        stdout: t => out.push(t),
        stderr: t => err.push(t),
        env: { AUTOJS6_COMPANION_CACHE: await tempDir() },
        version: '1.2.0',
        index,
        createdAt: CREATED,
        stdin,
    });
    assert.equal(code, EXIT.CANCELLED, err.join(''));
    const lines = out.map(chunk => JSON.parse(chunk));
    assert.ok(lines.some(l => l.type === 'cancel' && l.message === BUILD_CANCEL));
    assert.deepEqual(lines.at(-1), { type: 'error', exitCode: EXIT.CANCELLED, message: 'cancelled; the pack was not written' });
    assert.ok(err.join('').includes(`${BUILD_CANCEL}\n`));
    assert.ok(err.join('').endsWith('autojs6-companion: cancelled; the pack was not written\n'), err.join(''));
    assert.deepEqual(await readdir(dir), []);

    // The real process: the standard input stays open (as an IDE keeps it), the process still ends after the build.
    const child = spawn(process.execPath, [path.join(here, '..', 'dist', 'cli.js'), 'build', path.join(dir, 'open.aj6pack'), '--permissions', 'shizuku', '--events'], {
        env: { ...process.env, AUTOJS6_COMPANION_CACHE: await tempDir() },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.resume();
    const exit = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error('the process did not end while its standard input was open'));
        }, 30_000);
        child.on('exit', status => {
            clearTimeout(timer);
            resolve(status);
        });
    });
    child.stdin.destroy();
    assert.equal(exit, EXIT.OK, Buffer.concat(stdout).toString());
    assert.equal(JSON.parse(Buffer.concat(stdout).toString().trimEnd().split('\n').at(-1)).exitCode, EXIT.OK);
    assert.deepEqual(await readdir(dir), ['open.aj6pack']);
});
