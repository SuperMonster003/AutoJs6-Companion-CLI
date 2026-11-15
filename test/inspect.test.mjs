// The inspect command (ROADMAP P7.4): output snapshots of every sample (text and --json), exit statuses, and that no
// setting value of the embedded settings archive ever appears in the output (R4).
// UPDATE_SNAPSHOTS=1 node --test test/inspect.test.mjs rewrites test/fixtures/inspect/.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { decodeManifest, main, writePack } from '../dist/index.js';
import { buildZip, sha256 } from './helpers/zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.join(here, 'fixtures', 'samples');
const snapshots = path.join(here, 'fixtures', 'inspect');
const expected = JSON.parse(readFileSync(path.join(samples, 'expected.json'), 'utf8'));
const update = process.env.UPDATE_SNAPSHOTS === '1';

async function run(argv) {
    let stdout = '';
    let stderr = '';
    const code = await main(argv, { stdout: t => (stdout += t), stderr: t => (stderr += t), env: {}, version: '1.0.0' });
    return { code, stdout, stderr };
}

function snapshot(name, actual) {
    const file = path.join(snapshots, name);
    if (update || !existsSync(file)) {
        mkdirSync(snapshots, { recursive: true });
        writeFileSync(file, actual);
        return;
    }
    assert.equal(actual, readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), `snapshot ${name}`);
}

for (const sample of expected.samples) {
    test(`inspect ${sample.file}: text and JSON snapshots, exit status`, async () => {
        const file = path.join(samples, sample.file);
        const text = await run(['inspect', file]);
        const json = await run(['inspect', file, '--json']);
        assert.equal(text.code, sample.expect === 'PASS' ? 0 : 1);
        assert.equal(json.code, text.code);
        assert.equal(text.stderr, '');
        assert.match(text.stdout, sample.expect === 'PASS' ? /\nstructure: PASS \(0 problems\)\n$/ : new RegExp(`\\nFAIL ${sample.expect}: `));
        assert.equal(JSON.parse(json.stdout).structure, sample.expect === 'PASS' ? 'PASS' : 'FAIL');
        snapshot(sample.file.replace(/\.aj6pack$/, '.txt'), text.stdout);
        snapshot(sample.file.replace(/\.aj6pack$/, '.json'), json.stdout);
    });
}

const SECRETS = ['SECRET-TOKEN-7f3a9c', 'https://secret.example/hook?key=42', 'plugin-secret-b81e'];

/** A pack whose settings archive holds the [SECRETS] as setting values (a category and a plugin directory). */
async function packWithSecrets(dir) {
    const settingsManifest = {
        format: 'autojs6-settings',
        formatVersion: 1,
        exportedAt: '2026-11-15T10:00:00+08:00',
        host: { packageName: 'org.autojs.autojs6', versionCode: 6641, versionName: '6.8.1' },
        device: { model: 'XQ-AT72', sdk: 31 },
        categories: [{ id: 'general', entries: 2, sensitive: false }],
        plugins: [{ id: 'io.github.supermonster003.autojs6.plugin.pinyin4j', entries: 1, sensitive: false }],
    };
    const general = { id: 'general', stores: { default: { k_token: { t: 'string', v: SECRETS[0] }, k_hook: { t: 'string', v: SECRETS[1] } } } };
    const plugin = { secret: SECRETS[2] };
    const archive = buildZip([
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(settingsManifest)), method: 8 },
        { name: 'categories/general.json', data: Buffer.from(JSON.stringify(general)), method: 8 },
        { name: 'plugins/io.github.supermonster003.autojs6.plugin.pinyin4j/settings.json', data: Buffer.from(JSON.stringify(plugin)), method: 8, descriptor: true },
    ]);
    const manifest = decodeManifest(readFileSync(path.join(here, 'fixtures', 'format-example.json'), 'utf8'));
    manifest.host.apk = null;
    manifest.plugins = manifest.plugins.map(p => ({ ...p, apk: null }));
    manifest.files = null;
    manifest.settings = { ...manifest.settings, sha256: sha256(archive), sizeBytes: archive.length, categories: 1, plugins: 1, sealed: false, passwordSlot: false };
    const file = path.join(dir, 'secrets.aj6pack');
    await writePack(file, manifest, new Map([['settings/archive.zip', archive]]));
    return file;
}

test('R4: no setting value of the embedded archive is printed, in text or JSON', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-'));
    try {
        const file = await packWithSecrets(dir);
        for (const argv of [['inspect', file], ['inspect', file, '--json']]) {
            const { code, stdout } = await run(argv);
            assert.equal(code, 0, stdout);
            if (argv.includes('--json')) {
                assert.deepEqual(JSON.parse(stdout).settings, { categories: 1, plugins: 1, sealed: false, passwordSlot: false, sizeBytes: JSON.parse(stdout).settings.sizeBytes });
            } else {
                assert.match(stdout, /archive checks: 1 categories, 1 plugins, PASS/);
            }
            for (const value of SECRETS) {
                assert.ok(!stdout.includes(value), `the output contains a setting value: ${argv.join(' ')}`);
            }
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('usage errors exit with 2, a missing pack with 3', async () => {
    assert.equal((await run([])).code, 2);
    assert.equal((await run(['deploy'])).code, 2);
    assert.equal((await run(['inspect'])).code, 2);
    assert.equal((await run(['inspect', 'a', 'b'])).code, 2);
    const unknown = await run(['inspect', '--frobnicate', 'x']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /--help/);
    const missing = await run(['inspect', path.join(here, 'fixtures', 'no-such.aj6pack')]);
    assert.equal(missing.code, 3);
    assert.match(missing.stderr, /no-such\.aj6pack/);
    const directory = await run(['inspect', samples]);
    assert.equal(directory.code, 3);
});

test('--help and --version', async () => {
    const help = await run(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^Usage: autojs6-companion <command>/);
    assert.match(help.stdout, /inspect <pack>/);
    const version = await run(['-v']);
    assert.deepEqual([version.code, version.stdout], [0, '1.0.0\n']);
});
