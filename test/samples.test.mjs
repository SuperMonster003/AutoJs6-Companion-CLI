// The sample packs of the AutoJs6 repository (copied by scripts/sync-samples.mjs): the command line must reach the
// conclusions of tools/companion/pack_inspect.py for each of them (ROADMAP P7.2), recorded in pack-inspect.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectPackFile, renderJson } from '../dist/index.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'samples');
const expected = JSON.parse(readFileSync(path.join(dir, 'expected.json'), 'utf8'));
const recorded = JSON.parse(readFileSync(path.join(dir, 'pack-inspect.json'), 'utf8')).results;

test('every sample of expected.json has a pack_inspect.py record', () => {
    assert.equal(expected.samples.length, 24);
    assert.deepEqual(Object.keys(recorded).sort(), expected.samples.map(s => s.file).sort());
});

for (const sample of expected.samples) {
    test(`${sample.file}: ${sample.expect} (${sample.description})`, async () => {
        const report = await inspectPackFile(path.join(dir, sample.file));
        const { problems } = report.result;
        if (sample.expect === 'PASS') {
            assert.deepEqual(problems, []);
        } else {
            assert.ok(problems.length > 0, 'a problem is expected');
            assert.equal(problems[0].code, sample.expect);
        }
        // Same summary and the same problem codes, in the same order, as pack_inspect.py --json.
        const ours = JSON.parse(renderJson(report));
        const theirs = recorded[sample.file];
        for (const key of ['pack', 'bytes', 'entries', 'formatVersion', 'plugins', 'settings', 'permissions', 'files', 'structure']) {
            assert.deepEqual(ours[key], theirs[key], key);
        }
        assert.deepEqual(ours.problems.map(p => p.code), theirs.problems.map(p => p.code), 'problem codes');
        assert.deepEqual(ours.warnings.map(w => w.code), theirs.warnings.map(w => w.code), 'warning codes');
    });
}

test('the messages of the manifest and entry checks are those of pack_inspect.py', async () => {
    // Problems found by the same rule have the same text; zip-level messages (from Python's zipfile) may differ.
    let compared = 0;
    for (const sample of expected.samples) {
        const ours = JSON.parse(renderJson(await inspectPackFile(path.join(dir, sample.file))));
        recorded[sample.file].problems.forEach((p, i) => {
            if (['CORRUPT', 'TRUNCATED', 'NOT_A_ZIP'].includes(p.code)) return;
            assert.equal(ours.problems[i].message, p.message, `${sample.file} problem ${i}`);
            compared++;
        });
    }
    assert.ok(compared >= 18, `compared ${compared} messages`);
});
