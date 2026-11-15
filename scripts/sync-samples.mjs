// Copies the sample packs of the AutoJs6 repository into test/fixtures/samples/ and records what
// tools/companion/pack_inspect.py says about each of them (pack-inspect.json), plus the example of section 3.1 of
// docs/companion/pack-format-v1.md (test/fixtures/format-example.json). The tests compare the command line with
// these records (ROADMAP T19: one set of samples for the app, pack_inspect.py and this tool).
//
//   node scripts/sync-samples.mjs [--check] [--repo <AutoJs6 checkout>]
//
// --check only compares the copies with the repository and exits 1 when they differ. The repository defaults to
// ../AutoJs6 next to this one, or AUTOJS6_REPO. Python 3.10 or later runs pack_inspect.py (`py -3` on Windows,
// `python3` elsewhere, or PYTHON).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const repoArg = args.indexOf('--repo');
const repo = path.resolve(repoArg >= 0 ? args[repoArg + 1] : (process.env.AUTOJS6_REPO ?? path.join(root, '..', 'AutoJs6')));
const samples = path.join(repo, 'tools', 'companion', 'samples');
const doc = path.join(repo, 'docs', 'companion', 'pack-format-v1.md');
const target = path.join(root, 'test', 'fixtures', 'samples');

if (!existsSync(samples)) {
    console.error(`no samples at ${samples}: pass --repo <AutoJs6 checkout> or set AUTOJS6_REPO`);
    process.exit(2);
}

const files = readdirSync(samples).filter(f => f.endsWith('.aj6pack') || f === 'expected.json').sort();

function example() {
    const text = readFileSync(doc, 'utf8').replace(/\r\n/g, '\n');
    const section = text.slice(text.indexOf('### 3.1'));
    const m = /```json\n([\s\S]*?)\n```/.exec(section);
    if (!m) throw new Error(`no example in section 3.1 of ${doc}`);
    return m[1];
}

if (check) {
    const drift = files.filter(f => !existsSync(path.join(target, f)) || !readFileSync(path.join(target, f)).equals(readFileSync(path.join(samples, f))));
    const extra = readdirSync(target).filter(f => (f.endsWith('.aj6pack') || f === 'expected.json') && !files.includes(f));
    const exampleDrift = readFileSync(path.join(root, 'test', 'fixtures', 'format-example.json'), 'utf8') !== example();
    if (drift.length || extra.length || exampleDrift) {
        console.error(`samples differ from ${repo}: changed ${drift.join(', ') || '-'}; extra ${extra.join(', ') || '-'}; format example ${exampleDrift ? 'changed' : 'same'}`);
        console.error('run: npm run samples:sync');
        process.exit(1);
    }
    console.log(`samples: ${files.length} files match ${samples}`);
    process.exit(0);
}

function python() {
    if (process.env.PYTHON) return [process.env.PYTHON, []];
    return process.platform === 'win32' ? ['py', ['-3']] : ['python3', []];
}

function git(...argv) {
    return execFileSync('git', ['-C', repo, ...argv], { encoding: 'utf8' }).trim();
}

mkdirSync(target, { recursive: true });
const [py, pyArgs] = python();
const results = {};
for (const file of files) {
    copyFileSync(path.join(samples, file), path.join(target, file));
    if (!file.endsWith('.aj6pack')) continue;
    let out;
    try {
        out = execFileSync(py, [...pyArgs, '-I', path.join(repo, 'tools', 'companion', 'pack_inspect.py'), path.join(samples, file), '--json'], { encoding: 'utf8' });
    } catch (error) {
        // pack_inspect.py exits 1 when the pack has problems; its JSON is still on stdout.
        out = error.stdout;
    }
    results[file] = JSON.parse(out);
}
const commit = git('log', '-1', '--format=%H', '--', 'tools/companion/samples', 'tools/companion/pack_inspect.py', 'docs/companion/pack-format-v1.md');
const record = {
    note: 'Written by scripts/sync-samples.mjs: the output of tools/companion/pack_inspect.py --json for each sample.',
    source: { repository: 'AutoJs6', commit, dirty: git('status', '--porcelain', '--', 'tools/companion', 'docs/companion/pack-format-v1.md') !== '' },
    results,
};
writeFileSync(path.join(target, 'pack-inspect.json'), JSON.stringify(record, null, 2) + '\n');
writeFileSync(path.join(root, 'test', 'fixtures', 'format-example.json'), example());
writeFileSync(
    path.join(target, 'README.md'),
    [
        '# Sample packs',
        '',
        `Copied from \`tools/companion/samples/\` of the AutoJs6 repository at commit \`${commit}\` by \`npm run samples:sync\``,
        '(scripts/sync-samples.mjs), which also records the output of `tools/companion/pack_inspect.py --json` for each sample',
        'in `pack-inspect.json` and the example of section 3.1 of `docs/companion/pack-format-v1.md` in `../format-example.json`.',
        'Do not edit these files: change the samples in the AutoJs6 repository and sync again. `npm run samples:check`',
        'compares them with the repository.',
        '',
    ].join('\n'),
);
console.log(`samples: ${files.length} files from ${samples} (commit ${commit.slice(0, 10)}), pack_inspect.py results for ${Object.keys(results).length}`);
