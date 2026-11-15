// The official index client and package downloads (ROADMAP P7.6) against a local server: mirrors and their order,
// caching, release manifests, latest versions, retired names, the choice of a file by ABI, and downloads that resume
// (Range / If-Range, a changed ETag, 416), retry, are checked by SHA-256 and reused from the store.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
    defaultCacheDir,
    downloadPackage,
    DownloadError,
    EXIT,
    exitCodeOf,
    IndexClient,
    IndexContentError,
    IndexUnavailableError,
    IntegrityError,
    officialIndexUrls,
    pickByAbi,
    releaseDownloadUrl,
    storePath,
} from '../dist/index.js';
import { sha256 } from './helpers/zip.mjs';

const routes = new Map();
const hits = [];
let server;
let base;
let dead;
const temps = [];

before(async () => {
    server = createServer((req, res) => {
        hits.push(`${req.method} ${req.url}${req.headers.range ? ` ${req.headers.range} if-range=${req.headers['if-range']}` : ''}`);
        const handler = routes.get(req.url);
        if (!handler) {
            res.writeHead(404).end('not found');
            return;
        }
        handler(req, res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    // A port nobody listens on: connection refused, a failure of the whole host.
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    dead = `http://127.0.0.1:${probe.address().port}`;
    await new Promise(resolve => probe.close(resolve));
});

after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function cacheDir() {
    const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-index-'));
    temps.push(dir);
    return dir;
}

const json = body => (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
const status = code => (req, res) => res.writeHead(code).end();

const PINYIN = 'io.github.supermonster003.autojs6.plugin.pinyin4j';
const ACE = 'io.github.supermonster003.autojs6.plugin.ace.editor';
const OFFICIAL = '31a681fcfffb3e428420cae280ded89292b12a3b0f59e19b7a73e32a8ae4c213';

function pinyinManifest(versionCode = 40) {
    return {
        schemaVersion: 1,
        owner: 'SuperMonster003',
        repository: 'AutoJs6-Plugin-Pinyin4j',
        releaseTag: 'v1.4.0',
        sourceCommit: 'c82d82e9aa74e5611f21d118860f6939aeb05832',
        packageName: PINYIN,
        versionName: '1.4.0',
        versionCode,
        signerSha256: [OFFICIAL],
        artifacts: [{ name: 'autojs6-plugin-pinyin4j-v1.4.0-universal-5393BD6C.apk', sha256: '1ae27460d6cb6bd9c83b9a3aa60b2d7c2b2baa1bb2ae0837020111dfbd651ba4', sizeBytes: 786779 }],
    };
}

const aceArtifacts = ['arm64-v8a-d868042c', 'armeabi-v7a-3b19eeb1', 'universal-960a9512', 'x86-f2122c1a', 'x86_64-1f8bba8a'].map((s, i) => ({
    name: `autojs6-plugin-ace-editor-v2.49.0-${s}.apk`,
    sha256: String(i).repeat(64),
    sizeBytes: 18_000_000 + i,
}));

function client(dir, prefixes, extra = {}) {
    return new IndexClient({ cacheDir: dir, indexUrls: p => prefixes.map(prefix => `${prefix}/${p}`), ...extra });
}

test('the index URLs and download URLs are those of the app and the aggregated index', () => {
    assert.deepEqual(officialIndexUrls('release-manifests/a.b/1.json'), [
        'https://raw.githubusercontent.com/SuperMonster003/AutoJs6-Official-Plugins-Index/refs/heads/main/release-manifests/a.b/1.json',
        'https://cdn.jsdelivr.net/gh/SuperMonster003/AutoJs6-Official-Plugins-Index@main/release-manifests/a.b/1.json',
        'https://fastly.jsdelivr.net/gh/SuperMonster003/AutoJs6-Official-Plugins-Index@main/release-manifests/a.b/1.json',
    ]);
    assert.equal(
        releaseDownloadUrl(pinyinManifest(), 'autojs6-plugin-pinyin4j-v1.4.0-universal-5393BD6C.apk'),
        'https://github.com/SuperMonster003/AutoJs6-Plugin-Pinyin4j/releases/download/v1.4.0/autojs6-plugin-pinyin4j-v1.4.0-universal-5393BD6C.apk',
    );
    assert.equal(defaultCacheDir({ LOCALAPPDATA: 'C:\\L' }, 'win32'), 'C:\\L\\autojs6-companion\\Cache');
    assert.equal(defaultCacheDir({ HOME: '/home/u' }, 'linux', '/home/u'), '/home/u/.cache/autojs6-companion');
    assert.equal(defaultCacheDir({ AUTOJS6_COMPANION_CACHE: '/x' }, 'linux'), '/x');
});

test('a release manifest through the mirrors: a failing host is tried last afterwards, the result is cached', async () => {
    const dir = await cacheDir();
    routes.set(`/a1/release-manifests/${PINYIN}/40.json`, status(500));
    routes.set(`/b1/release-manifests/${PINYIN}/40.json`, json(pinyinManifest()));
    routes.set(`/b1/release-manifests/${PINYIN}/26.json`, json(pinyinManifest(26)));
    const c = client(dir, [`${dead}/c1`, `${base}/a1`, `${base}/b1`]);
    hits.length = 0;
    const resolved = await c.resolve(PINYIN, 40, ['arm64-v8a']);
    assert.equal(resolved.target.url, releaseDownloadUrl(pinyinManifest(), resolved.target.name));
    assert.equal(resolved.target.sha256, '1ae27460d6cb6bd9c83b9a3aa60b2d7c2b2baa1bb2ae0837020111dfbd651ba4');
    assert.deepEqual(resolved.target.signerSha256, [OFFICIAL]);
    assert.deepEqual(hits, [`GET /a1/release-manifests/${PINYIN}/40.json`, `GET /b1/release-manifests/${PINYIN}/40.json`]);
    assert.deepEqual(c.fallbacks.map(f => f.reason), ['CONNECTION', 'HTTP 500']);
    // The refused host now comes last (an HTTP status is not a failure of the whole host): a1 answers 404, b1 has it.
    hits.length = 0;
    await c.releaseManifest(PINYIN, 26);
    assert.deepEqual(hits, [`GET /a1/release-manifests/${PINYIN}/26.json`, `GET /b1/release-manifests/${PINYIN}/26.json`]);
    assert.equal(c.fallbacks.at(-1).reason, 'HTTP 404');
    assert.equal(c.fallbacks.filter(f => f.reason === 'CONNECTION').length, 1);
    // Cached for good: no request, even from another client.
    hits.length = 0;
    assert.equal((await client(dir, [`${base}/none`]).releaseManifest(PINYIN, 40)).versionName, '1.4.0');
    assert.deepEqual(hits, []);
});

test('a version that is in no mirror is null; a manifest of another version is malformed (exit 20)', async () => {
    const dir = await cacheDir();
    const c = client(dir, [`${base}/a2`, `${base}/b2`]);
    assert.equal(await c.releaseManifest(PINYIN, 999), null);
    routes.set(`/a2/release-manifests/${PINYIN}/41.json`, json(pinyinManifest(40)));
    await assert.rejects(c.releaseManifest(PINYIN, 41), e => e instanceof IndexContentError && exitCodeOf(e) === EXIT.INDEX_UNAVAILABLE);
    routes.set(`/a2/release-manifests/${PINYIN}/42.json`, json({ ...pinyinManifest(42), artifacts: [{ name: '../x.apk', sha256: 'a'.repeat(64), sizeBytes: 1 }] }));
    await assert.rejects(c.releaseManifest(PINYIN, 42), IndexContentError);
});

test('every mirror failing is IndexUnavailableError (exit 20) naming the hosts', async () => {
    const dir = await cacheDir();
    routes.set(`/a3/release-manifests/${PINYIN}/40.json`, status(503));
    const c = client(dir, [`${dead}/c3`, `${base}/a3`]);
    const error = await c.releaseManifest(PINYIN, 40).catch(e => e);
    assert.ok(error instanceof IndexUnavailableError);
    assert.equal(exitCodeOf(error), EXIT.INDEX_UNAVAILABLE);
    assert.match(error.message, /CONNECTION: 127\.0\.0\.1:\d+; HTTP 503: 127\.0\.0\.1:\d+/);
});

const generated = {
    schemaVersion: 2,
    source: 'OFFICIAL',
    items: [
        {
            packageName: PINYIN,
            title: 'Pinyin4j',
            releases: [
                {
                    versionName: '1.4.0',
                    versionCode: 40,
                    prerelease: false,
                    assets: [
                        {
                            name: 'autojs6-plugin-pinyin4j-v1.4.0-universal-5393BD6C.apk',
                            browser_download_url: 'https://github.com/SuperMonster003/AutoJs6-Plugin-Pinyin4j/releases/download/v1.4.0/autojs6-plugin-pinyin4j-v1.4.0-universal-5393BD6C.apk',
                            size: 786779,
                            sha256: '1ae27460d6cb6bd9c83b9a3aa60b2d7c2b2baa1bb2ae0837020111dfbd651ba4',
                            signerSha256: [OFFICIAL],
                        },
                    ],
                },
            ],
        },
        { packageName: ACE, title: 'Ace Editor', requiresHostVersion: 5352, supportedAbis: ['arm64-v8a', 'x86_64'], releases: [{ versionName: '2.49.0', versionCode: 393, prerelease: false, assets: [] }] },
    ],
};

test('latest versions and retired names: cached for the maximum age, a stale copy when the network fails', async () => {
    const dir = await cacheDir();
    let now = 1_000_000;
    routes.set('/a4/plugins.official.generated.json', json(generated));
    routes.set('/a4/retired-packages.json', json({ schemaVersion: 1, replacements: { 'io.github.supermonster003.autojs6.plugin.opencc': 'io.github.supermonster003.autojs6.plugin.three.hanzi.cc' } }));
    const c = client(dir, [`${base}/a4`], { now: () => now, maxAgeMs: 60_000 });
    hits.length = 0;
    const pinyin = await c.latest(PINYIN);
    assert.deepEqual([pinyin.versionCode, pinyin.versionName, pinyin.assets.length], [40, '1.4.0', 1]);
    assert.equal((await c.latest(ACE)).requiresHostVersion, 5352);
    assert.equal(await c.latest('a.b.not.there'), null);
    assert.equal((await c.retiredPackages()).get('io.github.supermonster003.autojs6.plugin.opencc'), 'io.github.supermonster003.autojs6.plugin.three.hanzi.cc');
    assert.equal(hits.length, 2, 'each file once within the maximum age');
    now += 120_000;
    routes.set('/a4/plugins.official.generated.json', status(502));
    assert.equal((await c.latest(PINYIN)).versionCode, 40, 'the stale copy');
    assert.equal(hits.length, 3);
    const offline = client(await cacheDir(), [`${dead}/x`]);
    await assert.rejects(offline.latest(PINYIN), IndexUnavailableError);
});

test('the file for a device: its first ABI with a file of its own, else universal, else the largest', () => {
    assert.equal(pickByAbi(aceArtifacts, ['x86_64', 'x86']).name, 'autojs6-plugin-ace-editor-v2.49.0-x86_64-1f8bba8a.apk');
    assert.equal(pickByAbi(aceArtifacts, ['x86']).name, 'autojs6-plugin-ace-editor-v2.49.0-x86-f2122c1a.apk');
    assert.equal(pickByAbi(aceArtifacts, ['arm64-v8a', 'armeabi-v7a', 'armeabi']).name, 'autojs6-plugin-ace-editor-v2.49.0-arm64-v8a-d868042c.apk');
    assert.equal(pickByAbi(aceArtifacts, ['riscv64']).name, 'autojs6-plugin-ace-editor-v2.49.0-universal-960a9512.apk');
    assert.equal(pickByAbi([{ name: 'a-arm64-v8a.apk', sizeBytes: 1 }, { name: 'a-x86.apk', sizeBytes: 2 }], ['mips']).name, 'a-x86.apk');
});

// ------------------------------------------------------------------------------------------------- downloads

const content = Buffer.alloc(300_000);
for (let i = 0; i < content.length; i++) content[i] = (i * 31 + 7) & 0xff;
const target = url => ({ url, sha256: sha256(content), sizeBytes: content.length });

/** A GitHub-like asset: ETag, Range honoured, If-Range ignored; [cutAt] closes the connection once after that byte. */
function asset({ etag = '"v1"', cutAt = null, bytes = content, failFirst = 0, failStatus = 503 } = {}) {
    const state = { cut: cutAt, failures: failFirst, etag };
    const handler = (req, res) => {
        if (state.failures > 0) {
            state.failures--;
            res.writeHead(failStatus).end();
            return;
        }
        const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
        let start = 0;
        if (range) {
            start = Number(range[1]);
            if (start >= bytes.length) {
                res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
                return;
            }
            res.writeHead(206, { ETag: state.etag, 'Content-Range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`, 'Content-Length': bytes.length - start });
        } else {
            res.writeHead(200, { ETag: state.etag, 'Content-Length': bytes.length });
        }
        if (state.cut !== null && state.cut > start) {
            res.write(bytes.subarray(start, state.cut));
            state.cut = null;
            setTimeout(() => res.destroy(), 20);
            return;
        }
        res.end(bytes.subarray(start));
    };
    return { handler, state };
}

test('a download is stored by its SHA-256 and reused afterwards (its SHA-256 computed again)', async () => {
    const dir = await cacheDir();
    routes.set('/dl/fresh.apk', asset().handler);
    hits.length = 0;
    const first = await downloadPackage(dir, target(`${base}/dl/fresh.apk`), { retryDelaysMs: [0, 0] });
    assert.deepEqual([first.reused, first.resumed], [false, false]);
    assert.equal(first.path, storePath(dir, sha256(content)));
    assert.ok(readFileSync(first.path).equals(content));
    const second = await downloadPackage(dir, target(`${base}/dl/fresh.apk`));
    assert.equal(second.reused, true);
    assert.equal(hits.length, 1);
    assert.deepEqual((await readdir(path.join(dir, 'packages'))).sort(), [`${sha256(content)}.apk`]);
});

test('an interrupted download resumes with Range and If-Range', async () => {
    const dir = await cacheDir();
    routes.set('/dl/cut.apk', asset({ cutAt: 100_000 }).handler);
    hits.length = 0;
    const retries = [];
    const result = await downloadPackage(dir, target(`${base}/dl/cut.apk`), { retryDelaysMs: [0, 0], onRetry: (n, ms, e) => retries.push(e.retryable) });
    assert.deepEqual([result.reused, result.resumed], [false, true]);
    assert.deepEqual(retries, [true]);
    assert.match(hits[1], /^GET \/dl\/cut\.apk bytes=\d+- if-range="v1"$/);
    assert.ok(readFileSync(result.path).equals(content));
});

test('a cancelled download stops at once without retries, and a later call continues its part', async () => {
    const dir = await cacheDir();
    routes.set('/dl/cancel.apk', asset({ cutAt: 100_000 }).handler);
    const controller = new AbortController();
    const retries = [];
    const started = Date.now();
    await assert.rejects(
        downloadPackage(dir, target(`${base}/dl/cancel.apk`), {
            retryDelaysMs: [5000, 5000],
            signal: controller.signal,
            onProgress: n => n >= 50_000 && controller.abort(),
            onRetry: () => retries.push(1),
        }),
        e => e.name === 'AbortError',
    );
    assert.ok(Date.now() - started < 4000);
    assert.deepEqual(retries, []);
    assert.ok(existsSync(`${storePath(dir, sha256(content))}.part`));
    const result = await downloadPackage(dir, target(`${base}/dl/cancel.apk`), { retryDelaysMs: [0, 0] });
    assert.equal(result.resumed, true);
    assert.ok(readFileSync(result.path).equals(content));
});

test('a part of a file that changed is not continued (GitHub ignores If-Range: the ETag is compared)', async () => {
    const dir = await cacheDir();
    const changed = Buffer.from(content);
    changed[0] ^= 0xff;
    const final = storePath(dir, sha256(content));
    // The part of an earlier download of another version of the file, with its ETag.
    await downloadPackage(dir, target(`${base}/dl/none`), { retryDelaysMs: [] }).catch(() => undefined);
    await writeFile(`${final}.part`, changed.subarray(0, 50_000));
    await writeFile(`${final}.part.json`, JSON.stringify({ url: `${base}/dl/changed.apk`, total: content.length, etag: '"old"', lastModified: null }));
    routes.set('/dl/changed.apk', asset({ etag: '"new"' }).handler);
    hits.length = 0;
    const result = await downloadPackage(dir, target(`${base}/dl/changed.apk`), { retryDelaysMs: [] });
    assert.ok(readFileSync(result.path).equals(content));
    assert.equal(result.resumed, false);
    assert.deepEqual(hits, [`GET /dl/changed.apk bytes=50000- if-range="old"`, 'GET /dl/changed.apk']);
});

test('416 drops the part; a resumed package of the wrong SHA-256 is downloaded whole once', async () => {
    const dir = await cacheDir();
    const final = storePath(dir, sha256(content));
    await downloadPackage(dir, target(`${base}/dl/none`), { retryDelaysMs: [] }).catch(() => undefined);
    await writeFile(`${final}.part`, Buffer.alloc(content.length - 1));
    await writeFile(`${final}.part.json`, JSON.stringify({ url: `${base}/dl/whole.apk`, total: content.length, etag: '"v1"', lastModified: null }));
    routes.set('/dl/whole.apk', asset().handler);
    hits.length = 0;
    const result = await downloadPackage(dir, target(`${base}/dl/whole.apk`), { retryDelaysMs: [] });
    assert.ok(readFileSync(result.path).equals(content));
    // The zeros of the part made a wrong SHA-256 after the resume: the whole file was downloaded again.
    assert.deepEqual(hits, [`GET /dl/whole.apk bytes=${content.length - 1}- if-range="v1"`, 'GET /dl/whole.apk']);
    await writeFile(`${final}.part`, Buffer.alloc(10));
    await writeFile(`${final}.part.json`, JSON.stringify({ url: `${base}/dl/short.apk`, total: content.length, etag: '"v1"', lastModified: null }));
    routes.set('/dl/short.apk', (req, res) => (req.headers.range ? res.writeHead(416).end() : asset().handler(req, res)));
    await rm(final);
    hits.length = 0;
    await downloadPackage(dir, target(`${base}/dl/short.apk`), { retryDelaysMs: [] });
    assert.deepEqual(hits, ['GET /dl/short.apk bytes=10- if-range="v1"', 'GET /dl/short.apk']);
});

test('HTTP 503 is retried; failures that remain are DownloadError (exit 21); 404 is not retried', async () => {
    const dir = await cacheDir();
    routes.set('/dl/busy.apk', asset({ failFirst: 2 }).handler);
    const result = await downloadPackage(dir, target(`${base}/dl/busy.apk`), { retryDelaysMs: [0, 0] });
    assert.ok(readFileSync(result.path).equals(content));
    const dir2 = await cacheDir();
    routes.set('/dl/down.apk', asset({ failFirst: 3 }).handler);
    const error = await downloadPackage(dir2, target(`${base}/dl/down.apk`), { retryDelaysMs: [0, 0] }).catch(e => e);
    assert.ok(error instanceof DownloadError);
    assert.equal(error.status, 503);
    assert.equal(exitCodeOf(error), EXIT.DOWNLOAD_FAILED);
    hits.length = 0;
    const missing = await downloadPackage(dir2, target(`${base}/dl/missing.apk`), { retryDelaysMs: [0, 0] }).catch(e => e);
    assert.deepEqual([missing.status, missing.retryable, hits.length], [404, false, 1]);
});

test('a file that is not the one of the index is refused and not kept (IntegrityError, exit 21)', async () => {
    const dir = await cacheDir();
    const other = Buffer.from(content);
    other[123] ^= 1;
    routes.set('/dl/other.apk', asset({ bytes: other }).handler);
    const error = await downloadPackage(dir, target(`${base}/dl/other.apk`), { retryDelaysMs: [0, 0] }).catch(e => e);
    assert.ok(error instanceof IntegrityError);
    assert.equal(exitCodeOf(error), EXIT.DOWNLOAD_FAILED);
    assert.equal(existsSync(storePath(dir, sha256(content))), false);
    assert.deepEqual(await readdir(path.join(dir, 'packages')), []);
    routes.set('/dl/longer.apk', asset({ bytes: Buffer.concat([content, Buffer.from('x')]) }).handler);
    await assert.rejects(downloadPackage(dir, target(`${base}/dl/longer.apk`), { retryDelaysMs: [0, 0] }), IntegrityError);
    assert.deepEqual(await readdir(path.join(dir, 'packages')), []);
});
