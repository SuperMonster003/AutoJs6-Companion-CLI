// plugins (ROADMAP P11.1, T50) against a recorded slice of the official index (test/fixtures/index/, 7 plugins on
// 2026-11-27, one of them prerelease only): fields, order by short name, retired names, plugins without native code,
// the text and JSON output (snapshots), --refresh, an unreachable index (exit status 20), and every listed name taken
// by build --plugin. UPDATE_SNAPSHOTS=1 node --test test/plugins.test.mjs rewrites test/fixtures/plugins/.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { companionEnvironment, EXIT, IndexClient, IndexUnavailableError, listPlugins, main, renderPluginsJson, renderPluginsText } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const INDEX_DIR = path.join(here, 'fixtures', 'index');
const SNAPSHOTS = path.join(here, 'fixtures', 'plugins');
const update = process.env.UPDATE_SNAPSHOTS === '1';
const PREFIX = 'io.github.supermonster003.autojs6.plugin.';
const GENERATED = readFileSync(path.join(INDEX_DIR, 'plugins.official.generated.json'), 'utf8');
const RETIRED = readFileSync(path.join(INDEX_DIR, 'retired-packages.json'), 'utf8');
const BASE = 'https://index.invalid/';

const temps = [];
after(async () => {
    for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function tempDir() {
    const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-plugins-'));
    temps.push(dir);
    return dir;
}

/** Release manifests made from the recorded index, so that build can resolve every listed plugin. */
function releaseManifests() {
    const files = new Map();
    for (const item of JSON.parse(GENERATED).items) {
        for (const r of item.releases) {
            files.set(
                `release-manifests/${item.packageName}/${r.versionCode}.json`,
                JSON.stringify({
                    schemaVersion: 1,
                    owner: item.repository.owner,
                    repository: item.repository.name,
                    releaseTag: `v${r.versionName}`,
                    sourceCommit: '',
                    packageName: item.packageName,
                    versionName: r.versionName,
                    versionCode: r.versionCode,
                    supportedAbis: item.supportedAbis ?? null,
                    signerSha256: r.assets[0].signerSha256,
                    artifacts: r.assets.map(a => ({ name: a.name, sha256: a.sha256, sizeBytes: a.size })),
                }),
            );
        }
    }
    return files;
}

/** An index client on the recorded files; [state.down] makes every request fail like a dead host. */
async function recordedClient(state = {}) {
    const files = new Map([['plugins.official.generated.json', GENERATED], ['retired-packages.json', RETIRED], ...releaseManifests()]);
    const requests = [];
    const client = new IndexClient({
        cacheDir: state.cacheDir ?? (await tempDir()),
        indexUrls: filePath => [BASE + filePath],
        fetch: async url => {
            requests.push(url.slice(BASE.length));
            if (state.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
            const text = files.get(url.slice(BASE.length));
            return text === undefined ? new Response('', { status: 404 }) : new Response(text, { status: 200 });
        },
        userAgent: 'test',
    });
    return { client, requests };
}

async function cli(argv, index) {
    const out = [];
    const err = [];
    const code = await main(argv, {
        stdout: t => out.push(t),
        stderr: t => err.push(t),
        env: { AUTOJS6_COMPANION_CACHE: await tempDir() },
        version: '1.2.0',
        index,
    });
    return { code, stdout: out.join(''), stderr: err.join('') };
}

function snapshot(name, actual) {
    const file = path.join(SNAPSHOTS, name);
    if (update) {
        mkdirSync(SNAPSHOTS, { recursive: true });
        writeFileSync(file, actual);
        return;
    }
    assert.equal(actual, readFileSync(file, 'utf8'), `${name} (UPDATE_SNAPSHOTS=1 rewrites it)`);
}

test('listPlugins: the latest release of each plugin by short name, its fields, retired names by short name', async () => {
    const { client } = await recordedClient();
    const list = await listPlugins({ index: () => client });
    assert.deepEqual(
        list.plugins.map(p => p.name),
        ['apkinspector', 'bun.runtime', 'mcp.server', 'org.autojs.plugin.apkbuilder.template', 'pinyin4j', 'three.macaw.speech'],
        'sorted by short name; lua.runtime has only a prerelease and is left out',
    );
    const macaw = list.plugins.find(p => p.name === 'three.macaw.speech');
    assert.equal(macaw.packageName, `${PREFIX}three.macaw.speech`);
    assert.equal(macaw.title, '3-Macaw Speech');
    assert.match(macaw.description, /^[ -~]+$/, 'the English description');
    assert.equal(macaw.description, JSON.parse(GENERATED).items.find(i => i.packageName === macaw.packageName).localizedDescriptions['values-en']);
    assert.match(macaw.iconUrl, /^https:\/\/.+\.png$/);
    assert.equal(macaw.versionName, '1.6.2');
    assert.equal(typeof macaw.versionCode, 'number');
    assert.equal(macaw.requiresHostVersion, 5456);
    assert.deepEqual(macaw.supportedAbis, ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86']);
    assert.deepEqual(
        macaw.assets.map(a => a.abi),
        ['arm64-v8a', 'armeabi-v7a', null, 'x86', 'x86_64'],
        'in the order of the index; the universal file names no ABI',
    );
    assert.match(macaw.assets[2].name, /-universal-/);
    for (const a of macaw.assets) assert.ok(a.sizeBytes > 1_000_000 && a.name.startsWith('autojs6-plugin-three-macaw-speech-v1.6.2-'), a.name);

    const pinyin = list.plugins.find(p => p.name === 'pinyin4j');
    assert.equal(pinyin.supportedAbis, null, 'no native code');
    assert.equal(pinyin.requiresHostVersion, null);
    assert.deepEqual(
        pinyin.assets.map(a => a.abi),
        [null],
        'a universal file names no ABI',
    );
    const inspector = list.plugins.find(p => p.name === 'apkinspector');
    assert.deepEqual(inspector.assets.map(a => [a.abi, a.name]), [[null, 'autojs6-plugin-apk-inspector-v1.2.6-0a648fc1.apk']], 'one file for every ABI');
    assert.equal(list.plugins.find(p => p.name === 'org.autojs.plugin.apkbuilder.template').packageName, 'org.autojs.plugin.apkbuilder.template');

    assert.equal(Object.keys(list.retired).length, 10);
    assert.equal(list.retired.imageviewer, 'three.maple.image');
    assert.equal(list.retired.opencc, 'three.hanzi.cc');
    assert.deepEqual(Object.keys(list.retired), [...Object.keys(list.retired)].sort());
});

test('listPlugins: the built-in retired names when the index has no list; IndexUnavailableError without the index', async () => {
    const files = new Map([['plugins.official.generated.json', GENERATED]]);
    const client = new IndexClient({
        cacheDir: await tempDir(),
        indexUrls: filePath => [BASE + filePath],
        fetch: async url => (files.has(url.slice(BASE.length)) ? new Response(files.get(url.slice(BASE.length)), { status: 200 }) : new Response('', { status: 404 })),
    });
    const list = await listPlugins({ index: () => client });
    assert.equal(list.retired.archivemanager, 'three.stack.archive', 'the snapshot of RETIRED_PACKAGES');

    const { client: dead } = await recordedClient({ down: true });
    await assert.rejects(listPlugins({ index: () => dead }), IndexUnavailableError);
});

test('plugins prints a table, or JSON with --json (snapshots)', async () => {
    const { client } = await recordedClient();
    const text = await cli(['plugins'], client);
    assert.equal(text.code, EXIT.OK, text.stderr);
    assert.equal(text.stderr, '');
    snapshot('plugins.txt', text.stdout);
    assert.match(text.stdout, /^plugins: 6 in the official index/);

    const json = await cli(['plugins', '--json'], client);
    assert.equal(json.code, EXIT.OK, json.stderr);
    snapshot('plugins.json', json.stdout);
    const doc = JSON.parse(json.stdout);
    assert.equal(doc.tool, 'autojs6-companion');
    assert.equal(doc.version, '1.2.0');
    assert.equal(doc.command, 'plugins');
    assert.equal(doc.exitCode, 0);
    assert.equal(doc.plugins.length, 6);
    assert.deepEqual(Object.keys(doc.plugins[0]), ['name', 'packageName', 'title', 'description', 'iconUrl', 'versionName', 'versionCode', 'requiresHostVersion', 'supportedAbis', 'assets']);
    assert.deepEqual(Object.keys(doc.plugins[0].assets[0]), ['abi', 'name', 'sizeBytes']);
    const list = await listPlugins({ index: () => client });
    assert.equal(renderPluginsText(list), text.stdout);
    assert.equal(renderPluginsJson(list, { version: '1.2.0' }), json.stdout);
});

test('plugins --refresh reads the index again; without it the cached copy (up to an hour old) is used', async () => {
    const cacheDir = await tempDir();
    const { client, requests } = await recordedClient({ cacheDir });
    await listPlugins({ index: () => client });
    assert.deepEqual(requests, ['plugins.official.generated.json', 'retired-packages.json']);
    await listPlugins({ index: () => client });
    assert.equal(requests.length, 2, 'from the cache');
    const r = await cli(['plugins', '--refresh'], client);
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.deepEqual(requests.slice(2), ['plugins.official.generated.json', 'retired-packages.json']);
    await stat(path.join(cacheDir, 'index', 'plugins.official.generated.json'));
});

test('plugins: exit status 20 when the index is unreachable and nothing is cached; usage errors', async () => {
    const { client } = await recordedClient({ down: true });
    const r = await cli(['plugins', '--json'], client);
    assert.equal(r.code, EXIT.INDEX_UNAVAILABLE);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^autojs6-companion: the official index is unreachable for plugins\.official\.generated\.json/);

    const extra = await cli(['plugins', 'x.aj6pack'], client);
    assert.equal(extra.code, EXIT.USAGE);
    assert.match(extra.stderr, /plugins takes no arguments/);
    const foreign = await cli(['plugins', '--all'], client);
    assert.equal(foreign.code, EXIT.USAGE);
    assert.match(foreign.stderr, /plugins does not take --all/);
    const refreshElsewhere = await cli(['inspect', 'x.aj6pack', '--refresh'], client);
    assert.equal(refreshElsewhere.code, EXIT.USAGE);
    assert.match(refreshElsewhere.stderr, /inspect does not take --refresh/);
});

test('every listed name is taken by build --plugin', async () => {
    const { client } = await recordedClient();
    const list = await listPlugins({ index: () => client });
    const out = path.join(await tempDir(), 'all.aj6pack');
    const r = await cli(['build', out, '--manifest-only', '--plugin', list.plugins.map(p => p.name).join(','), '--json'], client);
    assert.equal(r.code, EXIT.OK, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.deepEqual(
        report.plugins.map(p => p.packageName).sort(),
        list.plugins.map(p => p.packageName).sort(),
    );
    for (const p of report.plugins) assert.equal(p.versionCode, list.plugins.find(l => l.packageName === p.packageName).versionCode, p.packageName);
});

test('companionEnvironment works as the environment of listPlugins', () => {
    const env = companionEnvironment({ env: { AUTOJS6_COMPANION_CACHE: tmpdir() } });
    assert.equal(typeof env.index().latestReleases, 'function');
});
