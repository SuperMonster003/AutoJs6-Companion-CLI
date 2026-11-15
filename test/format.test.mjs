// pack.json (decode / encode), the strict JSON parser and the zip reader rules of T24.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    BufferSource,
    crc32,
    decodeManifest,
    decodeManifestBytes,
    encodeManifest,
    inspectSource,
    isFilePath,
    kindOf,
    PackProblem,
    parseJson,
    quoteJson,
    readDirectory,
    readEntryBytes,
} from '../dist/index.js';
import { crc32Table } from '../dist/util/crc32.js';
import { buildZip } from './helpers/zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const example = readFileSync(path.join(here, 'fixtures', 'format-example.json'), 'utf8');

function problemOf(fn) {
    try {
        fn();
    } catch (error) {
        assert.ok(error instanceof PackProblem, `a PackProblem, got ${error}`);
        return error;
    }
    assert.fail('no problem');
}

test('the example of the format document decodes and encodes to the same bytes (CompanionPackManifest.toText)', () => {
    const m = decodeManifest(example);
    assert.equal(m.plugins.length, 3);
    assert.equal(m.plugins[2].apk, null);
    assert.equal(m.plugins[1].requiresHostVersion, 5352);
    assert.equal(m.settings.categories, 24);
    assert.equal(m.name, '\u6d4b\u8bd5\u673a\u6807\u51c6\u73af\u5883');
    assert.equal(encodeManifest(m), example);
});

test('strict JSON: integers are bigints, other numbers are numbers, duplicate keys are rejected unless asked', () => {
    assert.deepEqual(parseJson('{"a": 393, "b": 393.0, "c": 1e2, "d": -0}'), Object.assign(Object.create(null), { a: 393n, b: 393, c: 100, d: 0n }));
    assert.throws(() => parseJson('{"a": 1, "a": 2}'), /Duplicate key "a"/);
    assert.equal(parseJson('{"a": 1, "a": 2}', { duplicateKeys: 'last' }).a, 2n);
    assert.throws(() => parseJson('NaN'));
    assert.ok(Number.isNaN(parseJson('NaN', { nonFinite: true })));
    assert.throws(() => parseJson('{"a": 1,}'));
    assert.throws(() => parseJson('"a\u0001"'), /Control character/);
    assert.throws(() => parseJson('01'), /Extra data/);
    assert.equal(parseJson('"\\ud83d\\ude00 \\u00e9"'), '\u{1f600} \u00e9');
    assert.equal(parseJson('{"__proto__": 1}').__proto__, 1n);
});

test('strings are written as SettingsJson writes them (Gson escapes, / unescaped)', () => {
    assert.equal(quoteJson('a/b "c" \\ \n\t\u0001\u2028 \u4e2d'), '"a/b \\"c\\" \\\\ \\n\\t\\u0001\\u2028 \u4e2d"');
});

test('pack.json: each required field missing, null or of the wrong type is INVALID_MANIFEST with its path', () => {
    const base = JSON.parse(example);
    const cases = [
        [d => delete d.host.versionCode, 'pack.json: host.versionCode is missing'],
        [d => (d.device.sdk = null), 'pack.json: device.sdk is missing'],
        [d => (d.plugins[1].versionCode = '393'), 'pack.json: plugins[1].versionCode is a string, expected an integer'],
        [d => (d.format = 'autojs6-settings'), 'pack.json: format is "autojs6-settings", not "autojs6-companion-pack"'],
        [d => (d.createdAt = '2026-11-14 21:00:00'), 'pack.json: createdAt is not a time like 2026-11-14T21:00:00+08:00'],
        [d => (d.settings.sha256 = d.settings.sha256.toUpperCase()), 'pack.json: settings.sha256 is not a SHA-256 of 64 lower-case hex digits'],
        [d => (d.plugins[1].apk.file = 'plugins/other.pkg.name/base.apk'), 'pack.json: plugins[1].apk.file is not a package entry of this shape (section 2.2)'],
        [d => d.plugins.push({ ...d.plugins[0] }), 'pack.json: plugins lists "io.github.supermonster003.autojs6.plugin.three.setup.installer" more than once'],
        [d => d.files.entries.push({ ...d.files.entries[0], path: 'Projects/Demo/Main.js' }), 'pack.json: files.entries lists "Projects/Demo/Main.js" more than once'],
        [d => d.files.entries.push({ ...d.files.entries[0], path: 'projects/demo/main.js/x' }), 'pack.json: files.entries lists "projects/demo/main.js" both as a file and as a directory of "projects/demo/main.js/x"'],
        [d => (d.permissions.entries = ['Not_An_Id']), 'pack.json: permissions.entries[0] is not a permission id'],
        [d => (d.formatVersion = 0), 'pack.json: formatVersion is 0, less than 1'],
    ];
    for (const [change, message] of cases) {
        const doc = structuredClone(base);
        change(doc);
        const problem = problemOf(() => decodeManifest(JSON.stringify(doc, null, 2)));
        assert.equal(problem.code, 'INVALID_MANIFEST', message);
        assert.equal(problem.message, message);
    }
    // 393.0 is not an integer (JSON.stringify would write 393, so the text is edited).
    const fraction = example.replace('"versionCode": 393,', '"versionCode": 393.0,');
    assert.equal(problemOf(() => decodeManifest(fraction)).message, 'pack.json: plugins[1].versionCode is a number with a fraction, expected an integer');
    assert.equal(problemOf(() => decodeManifest(example.replace('"name": ', '"name": "x",\n  "name": '))).message, 'pack.json: Duplicate key "name"');
    assert.equal(problemOf(() => decodeManifestBytes(Buffer.from([0x7b, 0xff, 0x7d]))).message, 'pack.json is not UTF-8');
});

test('pack.json: sizes over the limits are TOO_LARGE; unknown fields are ignored; optional fields default', () => {
    const doc = JSON.parse(example);
    doc.settings.sizeBytes = 16 * 1024 * 1024 + 1;
    assert.equal(problemOf(() => decodeManifest(JSON.stringify(doc))).code, 'TOO_LARGE');
    const sum = JSON.parse(example);
    sum.plugins[0].apk.sizeBytes = 0xfffffffe;
    assert.equal(problemOf(() => decodeManifest(JSON.stringify(sum))).message, `pack.json: the entries add up to ${0xfffffffe + 18130684 + 37748736 + 20480 + 1024 + 256} bytes, more than 4294967294`);
    const minimal = {
        format: 'autojs6-companion-pack',
        formatVersion: 2,
        createdAt: '2026-11-14T13:00:00Z',
        host: { packageName: 'org.autojs.autojs6', versionCode: 6641, versionName: '6.8.1' },
        device: { model: 'm', sdk: 24, abis: [] },
        plugins: [{ packageName: 'a.b', title: 't', versionCode: 1, versionName: '1', somethingNew: [1, 2] }],
        future: { anything: true },
    };
    const m = decodeManifest(JSON.stringify(minimal));
    assert.equal(m.formatVersion, 2);
    assert.equal(m.name, '');
    assert.deepEqual(m.plugins[0], { packageName: 'a.b', title: 't', versionCode: 1, versionName: '1', abis: [], minSdk: null, requiresHostVersion: null, signerSha256: [], apk: null });
    assert.equal(m.settings, null);
    assert.equal(m.files, null);
});

test('entry names: the five shapes of T1 only', () => {
    assert.equal(kindOf('pack.json'), 'MANIFEST');
    assert.equal(kindOf('settings/archive.zip'), 'SETTINGS');
    assert.equal(kindOf('host/autojs6-v6.8.1-arm64-v8a.apk'), 'HOST_APK');
    assert.equal(kindOf('plugins/a.b/base.apk'), 'PLUGIN_APK');
    assert.equal(kindOf('files/projects/demo/main.js'), 'FILE');
    for (const bad of ['files/../x.js', '/etc/x', 'files\\x.js', 'files/a//b', 'files/a/', 'plugins/a/base.apk', 'host/.apk', 'files/a:b', 'other.txt']) {
        assert.equal(kindOf(bad), undefined, bad);
    }
    assert.equal(isFilePath('a/' + 'x'.repeat(255)), true);
    assert.equal(isFilePath('a/' + 'x'.repeat(256)), false);
    assert.equal(isFilePath('\u4e2d'.repeat(85)), true); // 255 bytes
    assert.equal(isFilePath('\u4e2d'.repeat(86)), false);
});

test('CRC-32: the table and zlib agree', () => {
    const data = Buffer.from('The quick brown fox jumps over the lazy dog');
    assert.equal(crc32(data), 0x414fa339);
    assert.equal(crc32Table(data), 0x414fa339);
    assert.equal(crc32Table(data.subarray(10), crc32Table(data.subarray(0, 10))), 0x414fa339);
});

// ------------------------------------------------------------------------------------------------- the zip (T24)

const inner = buildZip([{ name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>') }]);

async function codesOf(bytes) {
    const result = await inspectSource(new BufferSource(bytes));
    return result.problems.map(p => p.code);
}

test('T24: a pack cut after a stored package is TRUNCATED, not read as the package (whose end record is last)', async () => {
    const pack = buildZip([
        { name: 'pack.json', data: Buffer.from('{}'), method: 8 },
        { name: 'plugins/a.b/base.apk', data: inner },
    ]);
    const cut = pack.subarray(0, pack.indexOf(inner) + inner.length);
    // The last end record signature of the cut file is the package's, and it is at the very end of the file:
    assert.equal(cut.lastIndexOf(Buffer.from('PK\u0005\u0006', 'latin1')), cut.length - 22);
    // ... but its central directory is not right before it in the pack's offsets, so it is not this zip's.
    assert.deepEqual(await codesOf(cut), ['CORRUPT']);
    const cutInside = pack.subarray(0, pack.indexOf(inner) + 10);
    assert.deepEqual(await codesOf(cutInside), ['TRUNCATED']);
});

test('T24: data after the end record is CORRUPT; a comment is allowed; text is NOT_A_ZIP', async () => {
    const zip = buildZip([{ name: 'pack.json', data: Buffer.from('x'), method: 8 }]);
    assert.deepEqual(await codesOf(Buffer.concat([zip, Buffer.from('tail')])), ['CORRUPT']);
    const commented = buildZip([{ name: 'other.txt', data: Buffer.from('x') }], { comment: Buffer.from('a comment') });
    assert.deepEqual(await codesOf(commented), ['MANIFEST_NOT_FIRST']);
    assert.deepEqual(await codesOf(Buffer.from('just text')), ['NOT_A_ZIP']);
    assert.deepEqual(await codesOf(Buffer.alloc(0)), ['NOT_A_ZIP']);
});

test('T24: names are their raw bytes as UTF-8: a backslash stays, non-UTF-8 names are not names of the format', async () => {
    const zip = buildZip([
        { name: 'files\\evil.js', data: Buffer.from('x') },
        { name: Buffer.from([0x66, 0x69, 0x6c, 0x65, 0x73, 0x2f, 0xff]), data: Buffer.from('y') },
    ]);
    const directory = await readDirectory(new BufferSource(zip));
    assert.equal(directory.entries[0].name, 'files\\evil.js');
    assert.equal(directory.entries[1].name, null);
    assert.deepEqual(await codesOf(zip), ['MANIFEST_NOT_FIRST']);
});

test('data descriptors (as java.util.zip writes DEFLATED entries) are read; local entries must follow each other', async () => {
    const zip = buildZip([
        { name: 'a.txt', data: Buffer.from('hello hello hello'), method: 8, descriptor: true },
        { name: 'b.bin', data: Buffer.from([1, 2, 3]) },
    ]);
    const source = new BufferSource(zip);
    const directory = await readDirectory(source);
    assert.equal((await readEntryBytes(source, directory.entries[0], 100)).toString(), 'hello hello hello');
    assert.deepEqual([...(await readEntryBytes(source, directory.entries[1], 100))], [1, 2, 3]);
    const gap = buildZip([{ name: 'a.txt', data: Buffer.from('x') }], { beforeCentral: Buffer.from('gap') });
    await assert.rejects(readDirectory(new BufferSource(gap)), error => error.code === 'CORRUPT' && /between the last entry/.test(error.message));
});

test('a damaged CRC-32 or deflate stream is CORRUPT; a deflate stream that ends early is TRUNCATED', async () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('content'), crc: 1234 }]);
    const source = new BufferSource(zip);
    const directory = await readDirectory(source);
    await assert.rejects(readEntryBytes(source, directory.entries[0], 100), error => error.code === 'CORRUPT' && /CRC/.test(error.message));
    const deflated = buildZip([{ name: 'a.txt', data: Buffer.alloc(5000, 97), method: 8 }]);
    const d = await readDirectory(new BufferSource(deflated));
    const entry = d.entries[0];
    const broken = Buffer.from(deflated);
    broken[entry.dataOffset] = 0xff; // an invalid block type
    await assert.rejects(readEntryBytes(new BufferSource(broken), entry, 1 << 20), error => error.code === 'CORRUPT');
    const short = { ...entry, compressedSize: 2 };
    await assert.rejects(readEntryBytes(new BufferSource(deflated), short, 1 << 20), error => error.code === 'TRUNCATED');
});
