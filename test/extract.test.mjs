// What deploy (P7.5) builds on: extracting a package with its checks, writing a pack (the slim pack of T16), and
// inspect --index with the official index (latest versions, retired names; Q18 A).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeManifest, encodeManifest, extractEntry, FileSource, IndexClient, inspectFile, inspectSource, listedEntries, main, writePack } from '../dist/index.js';
import { sha256 } from './helpers/zip.mjs';

const samples = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'samples');
const temps = [];
after(async () => {
    for (const dir of temps) await rm(dir, { recursive: true, force: true });
});
async function temp() {
    const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-x-'));
    temps.push(dir);
    return dir;
}

const ACE = 'plugins/io.github.supermonster003.autojs6.plugin.ace.editor/base.apk';

test('extractEntry writes a package and checks its size and SHA-256; a wrong package is deleted (R5)', async () => {
    const dir = await temp();
    for (const [sample, ok] of [['valid-full.aj6pack', true], ['bad-apk-hash.aj6pack', false]]) {
        const source = await FileSource.open(path.join(samples, sample));
        try {
            const result = await inspectSource(source);
            const entry = result.directory.entries.find(e => e.name === ACE);
            const expected = listedEntries(result.manifest).get(ACE);
            const out = path.join(dir, `${sample}.apk`);
            if (ok) {
                await extractEntry(source, entry, expected, out);
                assert.equal(sha256(readFileSync(out)), expected.sha256);
            } else {
                await assert.rejects(extractEntry(source, entry, expected, out), e => e.code === 'HASH_MISMATCH');
                assert.equal(existsSync(out), false);
            }
        } finally {
            await source.close();
        }
    }
});

test('a slim pack (T16): the packages dropped from the zip and from pack.json, settings and files kept', async () => {
    const dir = await temp();
    const source = await FileSource.open(path.join(samples, 'valid-full.aj6pack'));
    const contents = new Map();
    let manifest;
    try {
        const result = await inspectSource(source);
        manifest = result.manifest;
        for (const [name, entry] of result.verified) {
            if (name === 'settings/archive.zip' || name.startsWith('files/')) {
                const out = path.join(dir, String(contents.size));
                await extractEntry(source, entry, listedEntries(manifest).get(name), out);
                contents.set(name, readFileSync(out));
            }
        }
    } finally {
        await source.close();
    }
    const slim = { ...manifest, host: { ...manifest.host, apk: null }, plugins: manifest.plugins.map(p => ({ ...p, apk: null })) };
    const file = path.join(dir, 'slim.aj6pack');
    await writePack(file, slim, contents);
    const checked = await inspectFile(file);
    assert.deepEqual(checked.problems, []);
    assert.deepEqual([...checked.verified.keys()], ['settings/archive.zip', 'files/projects/demo/main.js', 'files/\u9879\u76ee/\u8bf4\u660e.txt']);
    assert.equal(checked.manifest.plugins.length, 3);
    assert.ok(checked.manifest.plugins.every(p => p.apk === null));
    assert.equal(encodeManifest(decodeManifest(encodeManifest(slim))), encodeManifest(slim));
    // Contents that are not what pack.json lists are refused before anything is written.
    await assert.rejects(writePack(path.join(dir, 'x.aj6pack'), slim, new Map([['settings/archive.zip', Buffer.from('x')]])), e => e.code === 'SIZE_MISMATCH');
    assert.equal(existsSync(path.join(dir, 'x.aj6pack')), false);
});

function fakeFetch(files) {
    return async url => {
        const name = Object.keys(files).find(k => url.endsWith(`/${k}`));
        return name ? new Response(JSON.stringify(files[name]), { status: 200 }) : new Response('', { status: 404 });
    };
}

test('inspect --index: newer versions, plugins missing from the index, retired names with their replacement', async () => {
    const dir = await temp();
    const index = new IndexClient({
        cacheDir: dir,
        indexUrls: p => [`https://index.test/${p}`],
        fetch: fakeFetch({
            'plugins.official.generated.json': {
                schemaVersion: 2,
                items: [
                    { packageName: 'io.github.supermonster003.autojs6.plugin.ace.editor', releases: [{ versionCode: 400, versionName: '2.50.0', assets: [] }] },
                    { packageName: 'io.github.supermonster003.autojs6.plugin.pinyin4j', releases: [{ versionCode: 40, versionName: '1.4.0', assets: [] }] },
                ],
            },
            'retired-packages.json': { schemaVersion: 1, replacements: { 'io.github.supermonster003.autojs6.plugin.pinyin4j': 'io.github.supermonster003.autojs6.plugin.three.pinyin' } },
        }),
    });
    let stdout = '';
    const code = await main(['inspect', path.join(samples, 'valid-full.aj6pack'), '--index'], { stdout: t => (stdout += t), stderr: () => undefined, env: {}, version: '1.0.0', index });
    assert.equal(code, 0);
    assert.match(stdout, /SIGNATURE\s+INDEX\n/);
    assert.match(stdout, /three\.setup\.installer .* not in the index\n/);
    assert.match(stdout, /ace\.editor .* newer 2\.50\.0 \(400\)\n/);
    assert.match(stdout, /pinyin4j .* latest; retired, replaced by io\.github\.supermonster003\.autojs6\.plugin\.three\.pinyin\n/);
    let json = '';
    await main(['inspect', path.join(samples, 'valid-full.aj6pack'), '--index', '--json'], { stdout: t => (json += t), stderr: () => undefined, env: {}, version: '1.0.0', index });
    assert.deepEqual(JSON.parse(json).index.notes[2], { packageName: 'io.github.supermonster003.autojs6.plugin.pinyin4j', latest: { versionCode: 40, versionName: '1.4.0' }, replacement: 'io.github.supermonster003.autojs6.plugin.three.pinyin' });
});

test('inspect --index with the index unreachable: the structure result stays, the exit status is 20', async () => {
    const index = new IndexClient({ cacheDir: await temp(), indexUrls: p => [`https://index.test/${p}`], fetch: async () => new Response('', { status: 503 }) });
    let stdout = '';
    const code = await main(['inspect', path.join(samples, 'valid-full.aj6pack'), '--index'], { stdout: t => (stdout += t), stderr: () => undefined, env: {}, version: '1.0.0', index });
    assert.equal(code, 20);
    assert.match(stdout, /index: unavailable \(the official index is unreachable/);
    assert.match(stdout, /structure: PASS/);
    const bad = await main(['inspect', path.join(samples, 'bad-crc.aj6pack'), '--index'], { stdout: () => undefined, stderr: () => undefined, env: {}, version: '1.0.0', index });
    assert.equal(bad, 1);
});
