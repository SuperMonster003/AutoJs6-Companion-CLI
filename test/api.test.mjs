// The library interface (ROADMAP P9.2, T52): the exports of 1.1.0 and 1.2.0 stay (semantic versioning: minor versions only add),
// the version, and the environment of deploy and build that callers such as the VSCode extension use.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as library from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8'));

test('the exports of 1.1.0 stay; the exports of 1.2.0 are those of the list (test/fixtures/api)', () => {
    const listed = name => JSON.parse(readFileSync(path.join(here, 'fixtures', 'api', `exports-${name}.json`), 'utf8'));
    const v110 = listed('1.1.0');
    const v120 = listed('1.2.0');
    const now = Object.keys(library).sort();
    assert.deepEqual(v110.filter(name => !now.includes(name)), [], 'an export of 1.1.0 is gone: that needs a new major version');
    assert.deepEqual(v110.filter(name => !v120.includes(name)), [], '1.2.0 keeps every export of 1.1.0');
    assert.deepEqual(v120.filter(name => !now.includes(name)), [], 'an export of 1.2.0 is gone: that needs a new major version');
    assert.deepEqual(now.filter(name => !v120.includes(name)), [], 'a new export: add it to test/fixtures/api/exports-1.2.0.json');
    for (const name of ['inspectPackFile', 'deploy', 'build', 'companionEnvironment', 'emitEvent', 'exitCodeOf', 'main']) {
        assert.equal(typeof library[name], 'function', name);
    }
});

test('VERSION is the version of package.json; FEATURE_PLUGINS and the exit statuses keep their values', () => {
    assert.equal(library.VERSION, pkg.version);
    assert.equal(library.FEATURE_PLUGINS, 'plugins');
    assert.deepEqual(library.EXIT, {
        OK: 0,
        CHECK_FAILED: 1,
        USAGE: 2,
        FILE: 3,
        ADB_NOT_FOUND: 10,
        NO_DEVICE: 11,
        DEVICE_UNAUTHORIZED: 12,
        DEVICE_NOT_READY: 13,
        DEVICE_SELECTION: 14,
        ADB_FAILED: 15,
        INDEX_UNAVAILABLE: 20,
        DOWNLOAD_FAILED: 21,
        DEPLOY_FAILED: 30,
        DEPLOY_INCOMPLETE: 31,
        CANCELLED: 32,
        INTERNAL: 70,
    });
});

test('companionEnvironment: adb located on first use, one index client, the package store of AUTOJS6_COMPANION_CACHE', () => {
    const events = [];
    const env = library.companionEnvironment({
        adb: path.join(here, 'no-such-dir', 'adb'),
        env: { AUTOJS6_COMPANION_CACHE: path.join(here, 'cache-dir') },
        onEvent: e => events.push(e),
    });
    assert.equal(env.cacheDir, path.join(here, 'cache-dir'));
    assert.equal(env.version, pkg.version);
    assert.equal(env.index(), env.index());
    assert.ok(env.index() instanceof library.IndexClient);
    assert.throws(() => env.adb, library.AdbNotFoundError);
    assert.equal(library.exitCodeOf(Object.assign(new Error('x'), { code: 'ENOENT' })), library.EXIT.FILE);
    library.emitEvent(env.onEvent, { type: 'write', serial: null, message: null, file: 'a.aj6pack', entries: 1 });
    library.emitEvent(() => {
        throw new Error('ignored');
    }, events[0]);
    assert.equal(events.length, 1);
});
