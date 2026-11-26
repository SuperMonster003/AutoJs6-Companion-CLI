// Online check of P7.6 and P7.2 against the real official index: `npm run test:online` (needs the network).
// - The latest release of a small plugin (pinyin4j) is resolved through the mirrors, downloaded with an interruption in
//   the middle (the second call continues the part), and its size and SHA-256 are those of the index.
// - Its signing certificate (APK Signature Scheme v2 / v3) is the official one (T6).
// - The same package signed again with a throwaway key is not official. That needs keytool (JAVA_HOME or PATH) and
//   apksigner.jar of Android build-tools (ANDROID_HOME / ANDROID_SDK_ROOT); without them the case is skipped.
// - plugins (P11.1): as many plugins as the aggregated index has items with a release that is not a prerelease, and
//   build --manifest-only takes every listed name.
// Everything is written to a temporary directory that is removed afterwards. Prints only results and key values.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { checkApkSignature, downloadPackage, FileSource, IndexClient, listPlugins, main, OFFICIAL_SIGNERS } from '../dist/index.js';
import { sha256 } from '../test/helpers/zip.mjs';

const PACKAGE = 'io.github.supermonster003.autojs6.plugin.pinyin4j';
const dir = await mkdtemp(path.join(tmpdir(), 'aj6c-online-'));
after(() => rm(dir, { recursive: true, force: true }));

const log = text => console.log(`# ${text}`);
let downloaded = null;

async function signature(file) {
    const source = await FileSource.open(file);
    try {
        return await checkApkSignature(source);
    } finally {
        await source.close();
    }
}

test('the latest release of a small plugin: resolved through the mirrors, downloaded with a resume, checked', async () => {
    const client = new IndexClient({ cacheDir: path.join(dir, 'cache') });
    const latest = await client.latest(PACKAGE);
    assert.ok(latest, `${PACKAGE} is in the aggregated index`);
    const resolved = await client.resolve(PACKAGE, latest.versionCode, ['arm64-v8a', 'armeabi-v7a']);
    assert.ok(resolved, 'its release manifest exists');
    const { manifest, target } = resolved;
    log(`latest ${latest.versionName} (${latest.versionCode}); file ${target.name}, ${target.sizeBytes} bytes, sha256 ${target.sha256.slice(0, 12)}...`);
    log(`url ${target.url}`);
    log(`index fallbacks: ${client.fallbacks.length === 0 ? 'none' : client.fallbacks.map(f => `${f.host} ${f.reason}`).join(', ')}`);
    assert.equal(manifest.packageName, PACKAGE);
    assert.equal(manifest.versionCode, latest.versionCode);

    // An interruption in the middle: the part stays, the second call continues it.
    const controller = new AbortController();
    const half = Math.floor(target.sizeBytes / 2);
    await assert.rejects(
        downloadPackage(path.join(dir, 'cache'), target, { signal: controller.signal, onProgress: n => n >= half && controller.abort() }),
        e => e.name === 'AbortError',
    );
    const result = await downloadPackage(path.join(dir, 'cache'), target);
    log(`download: resumed=${result.resumed} reused=${result.reused}`);
    const bytes = readFileSync(result.path);
    assert.equal(bytes.length, target.sizeBytes);
    assert.equal(sha256(bytes), target.sha256);
    const again = await downloadPackage(path.join(dir, 'cache'), target);
    assert.equal(again.reused, true);
    downloaded = result.path;

    const verdict = await signature(result.path);
    log(`signature: ${verdict.status} (${verdict.scheme}) signer ${verdict.signerSha256.join(', ')}`);
    assert.equal(verdict.status, 'official');
    assert.ok(verdict.signerSha256.every(s => OFFICIAL_SIGNERS.has(s)));
    if (target.signerSha256.length > 0) {
        assert.deepEqual([...target.signerSha256].sort(), [...verdict.signerSha256].sort(), 'the signer the index lists is the one in the file');
    }
});

function tools() {
    const exe = process.platform === 'win32' ? '.exe' : '';
    const javaHome = process.env.JAVA_HOME;
    const keytool = javaHome && existsSync(path.join(javaHome, 'bin', `keytool${exe}`)) ? path.join(javaHome, 'bin', `keytool${exe}`) : `keytool${exe}`;
    const java = javaHome && existsSync(path.join(javaHome, 'bin', `java${exe}`)) ? path.join(javaHome, 'bin', `java${exe}`) : `java${exe}`;
    const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
    let apksigner = null;
    if (sdk && existsSync(path.join(sdk, 'build-tools'))) {
        const versions = readdirSync(path.join(sdk, 'build-tools'))
            .filter(v => existsSync(path.join(sdk, 'build-tools', v, 'lib', 'apksigner.jar')))
            .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        if (versions.length > 0) apksigner = path.join(sdk, 'build-tools', versions.at(-1), 'lib', 'apksigner.jar');
    }
    try {
        execFileSync(keytool, ['-help'], { stdio: 'ignore' });
        execFileSync(java, ['-version'], { stdio: 'ignore' });
    } catch {
        return null;
    }
    return apksigner ? { keytool, java, apksigner } : null;
}

test('the same package signed again with another key is not official', async t => {
    assert.ok(downloaded, 'the download of the first case');
    const found = tools();
    if (!found) {
        t.skip('keytool, java or apksigner.jar not found');
        return;
    }
    const keystore = path.join(dir, 'throwaway.jks');
    const resigned = path.join(dir, 'resigned.apk');
    const env = { ...process.env, AJ6C_ONLINE_PASS: 'throwaway-online-check' };
    execFileSync(
        found.keytool,
        ['-genkeypair', '-keystore', keystore, '-storetype', 'PKCS12', '-storepass:env', 'AJ6C_ONLINE_PASS', '-alias', 'throwaway', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '1', '-dname', 'CN=AutoJs6 Companion online check'],
        { stdio: 'ignore', env },
    );
    execFileSync(found.java, ['-jar', found.apksigner, 'sign', '--ks', keystore, '--ks-pass', 'env:AJ6C_ONLINE_PASS', '--out', resigned, downloaded], { stdio: 'ignore', env });
    log(`resigned with ${path.basename(path.dirname(path.dirname(found.apksigner)))} apksigner: ${statSync(resigned).size} bytes`);
    const verdict = await signature(resigned);
    log(`signature: ${verdict.status} (${verdict.scheme}) signer ${verdict.signerSha256.join(', ')}`);
    assert.equal(verdict.status, 'unofficial');
    assert.ok(verdict.signerSha256.length > 0 && verdict.signerSha256.every(s => !OFFICIAL_SIGNERS.has(s)));
});

test('plugins lists every plugin of the index, and build --manifest-only takes every listed name', async () => {
    const cacheDir = path.join(dir, 'plugins-cache');
    const client = new IndexClient({ cacheDir });
    const list = await listPlugins({ index: () => client }, { refresh: true });
    const raw = JSON.parse(readFileSync(path.join(cacheDir, 'index', 'plugins.official.generated.json'), 'utf8'));
    const expected = raw.items.filter(i => Array.isArray(i.releases) && i.releases.some(r => r.prerelease !== true && Number.isInteger(r.versionCode)));
    log(`index items ${raw.items.length}, with a release that is not a prerelease ${expected.length}; listed ${list.plugins.length}; retired names ${Object.keys(list.retired).length}`);
    assert.equal(list.plugins.length, expected.length);
    assert.deepEqual(list.plugins.map(p => p.packageName).sort(), expected.map(i => i.packageName).sort());
    const names = list.plugins.map(p => p.name);
    assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    assert.ok(list.plugins.every(p => p.assets.length > 0 && p.versionCode > 0), 'every plugin has a file');
    log(`without native code ${list.plugins.filter(p => p.supportedAbis === null).length}; without a description ${list.plugins.filter(p => p.description === null).length}; without an icon ${list.plugins.filter(p => p.iconUrl === null).length}`);

    const out = [];
    const err = [];
    const pack = path.join(dir, 'all-plugins.aj6pack');
    const started = Date.now();
    const code = await main(['build', pack, '--manifest-only', '--plugin', names.join(','), '--json'], {
        stdout: t => out.push(t),
        stderr: t => err.push(t),
        env: { AUTOJS6_COMPANION_CACHE: cacheDir },
        version: 'online-check',
        index: client,
    });
    assert.equal(code, 0, err.join(''));
    const report = JSON.parse(out.join(''));
    log(`build --manifest-only of ${report.plugins.length} plugins: ${report.pack.bytes} bytes in ${Math.round((Date.now() - started) / 100) / 10} s`);
    assert.deepEqual(report.plugins.map(p => p.packageName).sort(), list.plugins.map(p => p.packageName).sort());
});
