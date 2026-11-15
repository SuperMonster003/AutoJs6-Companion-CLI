import { createHash } from 'node:crypto';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { FileSource, SliceSource, type RandomAccessSource } from '../util/source.js';
import {
    KINDS,
    MANIFEST,
    MAX_MANIFEST_BYTES,
    MAX_SETTINGS_BYTES,
    MAY_COMPRESS,
    PackProblem,
    SETTINGS,
    kindOf,
    type EntryKind,
    type ProblemCode,
    type WarningCode,
} from './format.js';
import { decodeManifestBytes, listedEntries, type ListedEntry, type PackManifest } from './manifest.js';
import { SettingsArchiveInspector } from './settings-archive.js';
import { describe, EntryLimitExceeded, readDirectory, readEntry, STORED, type ZipDirectory, type ZipEntry } from './zip.js';

export interface Problem {
    code: ProblemCode;
    message: string;
}

export interface Warning {
    code: WarningCode;
    message: string;
}

export interface SettingsSummary {
    /** The numbers manifest.json of the embedded settings archive lists, and the problems its checks found. */
    categories: number;
    plugins: number;
    problems: number;
}

export interface InspectResult {
    size: number;
    /** The number of zip entries (0 when the central directory could not be read). */
    entries: number;
    manifest: PackManifest | null;
    problems: Problem[];
    warnings: Warning[];
    settings: SettingsSummary | null;
    directory: ZipDirectory | null;
    /** Listed entries that passed every check (name, order, compression, size, SHA-256, settings), by name. */
    verified: Map<string, ZipEntry>;
}

/**
 * Checks a pack with the rules and the order of checks of CompanionPackReader.verify(settingsTarget,
 * hashPackages = true) and tools/companion/pack_inspect.py (pack-format-v1.md 4.2): the result lists the same error
 * codes as that tool for the same file. Never returns setting values (R4).
 */
export async function inspectSource(source: RandomAccessSource): Promise<InspectResult> {
    const result: InspectResult = {
        size: source.size,
        entries: 0,
        manifest: null,
        problems: [],
        warnings: [],
        settings: null,
        directory: null,
        verified: new Map(),
    };
    const fail = (code: ProblemCode, message: string): void => {
        result.problems.push({ code, message });
    };
    let directory: ZipDirectory;
    try {
        directory = await readDirectory(source);
    } catch (error) {
        if (error instanceof PackProblem) {
            fail(error.code, error.message);
            return result;
        }
        throw error;
    }
    result.directory = directory;
    const entries = directory.entries;
    result.entries = entries.length;
    if (entries.length === 0) {
        fail('NOT_A_ZIP', 'a zip without any entry');
        return result;
    }
    const first = entries[0];
    // Whatever else the first entry is, it is not pack.json: the file is not a companion pack (section 4.1).
    if (first.name !== MANIFEST) {
        fail('MANIFEST_NOT_FIRST', `the first entry is ${quoteName(first)}, not ${MANIFEST}: the file is not a companion pack`);
        return result;
    }
    if (first.size > MAX_MANIFEST_BYTES) {
        fail('TOO_LARGE', `${MANIFEST} is larger than ${MAX_MANIFEST_BYTES} bytes`);
        return result;
    }
    let manifest: PackManifest;
    try {
        const { data } = await readChecked(source, first, MAX_MANIFEST_BYTES, true);
        manifest = decodeManifestBytes(data!);
    } catch (error) {
        if (error instanceof PackProblem) {
            fail(error.code, error.message);
            return result;
        }
        throw error;
    }
    result.manifest = manifest;
    if (manifest.formatVersion > 1) {
        result.warnings.push({
            code: 'NEWER_FORMAT',
            message: `formatVersion ${manifest.formatVersion} is newer than 1: fields of the newer format are ignored`,
        });
    }
    const listed = listedEntries(manifest);
    const seen = new Set<string>([MANIFEST]);
    let last = 0;
    for (const entry of entries.slice(1)) {
        const name = entry.name;
        const kind: EntryKind | undefined = name === null ? undefined : kindOf(name);
        if (name === null || kind === undefined) {
            fail('BAD_ENTRY_NAME', `${quoteName(entry)} is not an entry name of the format`);
            continue;
        }
        if (seen.has(name)) {
            fail('DUPLICATE_ENTRY', `${name} is in the pack more than once`);
            continue;
        }
        seen.add(name);
        const rank = KINDS.indexOf(kind);
        if (rank < last) {
            fail('ENTRY_ORDER', `${name} comes after an entry of ${KINDS[last].toLowerCase()} (section 2.1)`);
        }
        last = Math.max(last, rank);
        if (!MAY_COMPRESS[kind] && entry.method !== STORED) {
            fail('BAD_COMPRESSION', `${name} is compressed, the format stores it (section 2.1)`);
            continue;
        }
        const expected = listed.get(name);
        if (expected === undefined) {
            fail('UNLISTED_ENTRY', `pack.json does not list ${name}`);
            continue;
        }
        if (kind === 'SETTINGS' && entry.size > MAX_SETTINGS_BYTES) {
            fail('TOO_LARGE', `${name} is larger than ${MAX_SETTINGS_BYTES} bytes`);
            continue;
        }
        if (entry.size !== expected.sizeBytes) {
            fail('SIZE_MISMATCH', `${name} has ${entry.size} bytes, pack.json lists ${expected.sizeBytes}`);
            continue;
        }
        let digest: string;
        let data: Buffer | undefined;
        try {
            ({ digest, data } = await readChecked(source, entry, expected.sizeBytes, kind === 'SETTINGS'));
        } catch (error) {
            if (error instanceof PackProblem) {
                fail(error.code, error.message);
                continue;
            }
            throw error;
        }
        if (digest !== expected.sha256) {
            fail('HASH_MISMATCH', `${name} has another SHA-256 than pack.json lists`);
            continue;
        }
        if (kind === 'SETTINGS') {
            const before = result.problems.length;
            await checkSettings(data!, manifest, result);
            if (result.problems.length > before) {
                continue;
            }
        }
        result.verified.set(name, entry);
    }
    for (const name of listed.keys()) {
        if (!seen.has(name)) {
            fail('MISSING_ENTRY', `${name} is listed but missing`);
        }
    }
    return result;
}

/** [inspectSource] for a file. */
export async function inspectFile(path: string): Promise<InspectResult> {
    const source = await FileSource.open(path);
    try {
        return await inspectSource(source);
    } finally {
        await source.close();
    }
}

function quoteName(entry: ZipEntry): string {
    // As Python's repr of the name: quoted, so that a name with spaces or a backslash stays readable.
    const name = entry.name ?? entry.rawName.toString('latin1');
    return `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** (SHA-256, bytes when [keep]) of an entry; more than [limit] bytes is TOO_LARGE for pack.json, else SIZE_MISMATCH. */
async function readChecked(source: RandomAccessSource, entry: ZipEntry, limit: number, keep: boolean): Promise<{ digest: string; data?: Buffer }> {
    const hash = createHash('sha256');
    const kept: Buffer[] = [];
    try {
        await readEntry(
            source,
            entry,
            chunk => {
                hash.update(chunk);
                if (keep) kept.push(Buffer.from(chunk));
            },
            limit,
        );
    } catch (error) {
        if (error instanceof EntryLimitExceeded) {
            if (entry.name === MANIFEST) {
                throw new PackProblem('TOO_LARGE', `${MANIFEST} is larger than ${limit} bytes`);
            }
            throw new PackProblem('SIZE_MISMATCH', `${describe(entry)} has more than the ${limit} bytes pack.json lists`);
        }
        throw error;
    }
    return { digest: hash.digest('hex'), data: keep ? Buffer.concat(kept) : undefined };
}

async function checkSettings(data: Buffer, manifest: PackManifest, result: InspectResult): Promise<void> {
    const listed = manifest.settings!;
    const checked = await new SettingsArchiveInspector().inspect(data);
    for (const problem of checked.problems) {
        result.problems.push({ code: 'INVALID_SETTINGS', message: `${SETTINGS}: ${problem}` });
    }
    if (checked.categories === null || checked.plugins === null) {
        return;
    }
    result.settings = { categories: checked.categories, plugins: checked.plugins, problems: checked.problems.length };
    if (checked.categories !== listed.categories || checked.plugins !== listed.plugins) {
        result.problems.push({
            code: 'INVALID_SETTINGS',
            message:
                `pack.json lists ${listed.categories} categories and ${listed.plugins} plugins, ` +
                `the settings archive has ${checked.categories} and ${checked.plugins}`,
        });
    }
}

/** The bytes of a STORED entry as a source of their own (a package is read in place, e.g. for its signature). */
export function storedEntrySource(source: RandomAccessSource, entry: ZipEntry): RandomAccessSource {
    if (entry.method !== STORED || entry.dataOffset < 0) {
        throw new Error(`${describe(entry)} is not a stored entry`);
    }
    return new SliceSource(source, entry.dataOffset, entry.size);
}

/**
 * Writes the content of [entry] to [target], checking its size and SHA-256 against [expected] (pack.json) while
 * writing (pack-format-v1.md 4.3). On any problem the file is deleted (R5) and a [PackProblem] is thrown
 * (SIZE_MISMATCH, HASH_MISMATCH, CORRUPT, TRUNCATED, IO_ERROR). For deploy (P7.5): packages are extracted one by one
 * and deleted after their installation.
 */
export async function extractEntry(source: RandomAccessSource, entry: ZipEntry, expected: ListedEntry, target: string): Promise<void> {
    const hash = createHash('sha256');
    let failed: unknown;
    let handle: FileHandle | undefined;
    try {
        if (entry.size !== expected.sizeBytes) {
            throw new PackProblem('SIZE_MISMATCH', `${describe(entry)} has ${entry.size} bytes, pack.json lists ${expected.sizeBytes}`);
        }
        handle = await open(target, 'w');
        const out = handle;
        await readEntry(
            source,
            entry,
            async chunk => {
                hash.update(chunk);
                await out.write(chunk);
            },
            expected.sizeBytes,
        );
        if (hash.digest('hex') !== expected.sha256) {
            throw new PackProblem('HASH_MISMATCH', `${describe(entry)} has another SHA-256 than pack.json lists`);
        }
    } catch (error) {
        failed = error;
    }
    try {
        await handle?.close();
    } catch (error) {
        failed ??= error;
    }
    if (failed === undefined) {
        return;
    }
    await rm(target, { force: true });
    if (failed instanceof EntryLimitExceeded) {
        throw new PackProblem('SIZE_MISMATCH', `${describe(entry)} has more than the ${expected.sizeBytes} bytes pack.json lists`);
    }
    if (failed instanceof PackProblem) {
        throw failed;
    }
    throw new PackProblem('IO_ERROR', `cannot write ${target}: ${(failed as Error).message}`);
}
