import * as path from 'node:path';
import { checkApkSignature, type SignatureVerdict } from '../apk/signing.js';
import { IndexUnavailableError, type IndexClient } from '../index-client/index-client.js';
import { FORMAT } from '../pack/format.js';
import { inspectSource, storedEntrySource, type InspectResult } from '../pack/inspector.js';
import { FileSource } from '../util/source.js';
import { EXIT, type ExitCode } from './exit-codes.js';

/**
 * The inspect command (P7.4): the summary of a pack, the structure check of pack_inspect.py (same codes for the same
 * file), the signature of each embedded package (T6) and, with --index, the latest version and retired-name hints of
 * the official index. Setting values are never printed (R4): of the settings archive only numbers.
 */

export interface PackageSignature {
    entry: string;
    kind: 'host' | 'plugin';
    packageName: string;
    /** null: not checked because the entry failed the structure check. */
    verdict: SignatureVerdict | null;
}

export interface IndexNote {
    packageName: string;
    latest: { versionCode: number; versionName: string } | null;
    /** The replacement of a retired package name (Q18 A: a hint; the plugin is planned like any other). */
    replacement: string | null;
}

export interface InspectReport {
    file: string;
    result: InspectResult;
    signatures: PackageSignature[];
    index: { notes: IndexNote[]; error: string | null } | null;
}

export async function inspectPackFile(file: string, options: { index?: IndexClient } = {}): Promise<InspectReport> {
    const source = await FileSource.open(file);
    try {
        const result = await inspectSource(source);
        const signatures: PackageSignature[] = [];
        const m = result.manifest;
        if (m) {
            const packages: Array<{ entry: string; kind: 'host' | 'plugin'; packageName: string }> = [];
            if (m.host.apk) packages.push({ entry: m.host.apk.file, kind: 'host', packageName: m.host.packageName });
            for (const p of m.plugins) {
                if (p.apk) packages.push({ entry: p.apk.file, kind: 'plugin', packageName: p.packageName });
            }
            for (const p of packages) {
                const entry = result.verified.get(p.entry);
                signatures.push({ ...p, verdict: entry ? await checkApkSignature(storedEntrySource(source, entry)) : null });
            }
        }
        let index: InspectReport['index'] = null;
        if (options.index && m) {
            index = { notes: [], error: null };
            try {
                const [latest, retired] = await Promise.all([options.index.latestReleases(), options.index.retiredPackages()]);
                for (const p of m.plugins) {
                    const release = latest.get(p.packageName);
                    index.notes.push({
                        packageName: p.packageName,
                        latest: release ? { versionCode: release.versionCode, versionName: release.versionName } : null,
                        replacement: retired.get(p.packageName) ?? null,
                    });
                }
            } catch (error) {
                if (!(error instanceof IndexUnavailableError) && !(error instanceof Error && error.name === 'IndexContentError')) throw error;
                index.error = error.message;
            }
        }
        return { file: path.basename(file), result, signatures, index };
    } finally {
        await source.close();
    }
}

export function reportExitCode(report: InspectReport): ExitCode {
    if (report.result.problems.length > 0) return EXIT.CHECK_FAILED;
    if (report.index?.error) return EXIT.INDEX_UNAVAILABLE;
    return EXIT.OK;
}

function signatureText(verdict: SignatureVerdict | null): string {
    if (verdict === null) return 'not checked';
    if (verdict.status === 'unverifiable') return 'unverifiable';
    return `${verdict.status === 'official' ? 'official' : 'NOT official'} (${verdict.scheme})`;
}

function table(rows: string[][]): string[] {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
    return rows.map(r => '  ' + r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ').trimEnd());
}

/** The text output: the summary lines of pack_inspect.py, a table of plugins, signatures, then WARN / FAIL lines. */
export function renderText(report: InspectReport): string {
    const { result } = report;
    const m = result.manifest;
    const lines = [`pack ${report.file}: ${result.size} bytes, ${result.entries} entries`];
    if (m) {
        lines.push(`manifest: ${FORMAT} v${m.formatVersion}, created ${m.createdAt}, name ${JSON.stringify(m.name)}`);
        const embedded = m.host.apk ? `, embedded package ${m.host.apk.sizeBytes} bytes` : '';
        lines.push(
            `host: ${m.host.packageName} ${m.host.versionName} (${m.host.versionCode})${embedded}; ` +
                `device: ${m.device.model}, API ${m.device.sdk}, ${m.device.abis.join(', ') || 'no ABI'}`,
        );
        const embeddedCount = m.plugins.filter(p => p.apk).length;
        lines.push(`plugins: ${m.plugins.length} (${embeddedCount} embedded, ${m.plugins.length - embeddedCount} manifest-only)`);
        const notes = new Map((report.index?.notes ?? []).map(n => [n.packageName, n]));
        if (m.plugins.length > 0) {
            const rows = [['PACKAGE', 'VERSION', 'SOURCE', 'ABIS', 'SIGNATURE', ...(report.index ? ['INDEX'] : [])]];
            for (const p of m.plugins) {
                const signature = p.apk ? signatureText(report.signatures.find(s => s.entry === p.apk!.file)?.verdict ?? null) : '-';
                const row = [
                    p.packageName,
                    `${p.versionName} (${p.versionCode})`,
                    p.apk ? `embedded ${p.apk.sizeBytes} bytes` : 'manifest-only',
                    p.abis.join(', ') || 'no native code',
                    signature,
                ];
                if (report.index) {
                    const note = notes.get(p.packageName);
                    const parts: string[] = [];
                    if (note?.latest) {
                        parts.push(note.latest.versionCode > p.versionCode ? `newer ${note.latest.versionName} (${note.latest.versionCode})` : 'latest');
                    } else if (!report.index.error) {
                        parts.push('not in the index');
                    }
                    if (note?.replacement) parts.push(`retired, replaced by ${note.replacement}`);
                    row.push(parts.join('; ') || '-');
                }
                rows.push(row);
            }
            lines.push(...table(rows));
        }
        const s = m.settings;
        if (s) {
            const flags = [s.sealed ? 'sealed' : '', s.passwordSlot ? 'password slot' : ''].filter(Boolean).join(', ') || 'plain';
            const checked = result.settings
                ? `; archive checks: ${result.settings.categories} categories, ${result.settings.plugins} plugins, ${result.settings.problems === 0 ? 'PASS' : 'FAIL'}`
                : '';
            lines.push(`settings: ${s.categories} categories, ${s.plugins} plugins, ${flags}; ${s.sizeBytes} bytes${checked}`);
        } else {
            lines.push('settings: none');
        }
        const pm = m.permissions;
        lines.push(pm ? `permissions: ${pm.entries.length} entries, accessibility service ${pm.accessibilityService ? 'on' : 'off'}` : 'permissions: none');
        const f = m.files;
        lines.push(f ? `files: ${f.entries.length} (${f.entries.reduce((n, e) => n + e.sizeBytes, 0)} bytes), policy hint ${f.policyHint}` : 'files: none');
        if (m.host.apk) {
            const host = report.signatures.find(s => s.kind === 'host');
            lines.push(`AutoJs6 package: ${m.host.apk.file}, signature ${signatureText(host?.verdict ?? null)}`);
        }
        if (report.index?.error) {
            lines.push(`index: unavailable (${report.index.error})`);
        }
    }
    for (const w of result.warnings) lines.push(`WARN ${w.code}: ${w.message}`);
    for (const p of result.problems) lines.push(`FAIL ${p.code}: ${p.message}`);
    const unofficial = report.signatures.filter(s => s.verdict && s.verdict.status !== 'official');
    if (unofficial.length > 0) {
        lines.push(`signatures: ${unofficial.length} embedded package(s) not official or not verifiable; deploy refuses them (D4, R3)`);
    }
    lines.push(`structure: ${result.problems.length > 0 ? 'FAIL' : 'PASS'} (${result.problems.length} problems)`);
    return lines.join('\n') + '\n';
}

/**
 * The JSON output: the fields of `pack_inspect.py --json` (same names and values), then `packages` (the signature of
 * each embedded package) and, with --index, `index`.
 */
export function renderJson(report: InspectReport): string {
    const { result } = report;
    const m = result.manifest;
    const doc = {
        pack: report.file,
        bytes: result.size,
        entries: result.entries,
        formatVersion: m ? m.formatVersion : null,
        plugins: m ? m.plugins.map(p => ({ packageName: p.packageName, versionCode: p.versionCode, embedded: p.apk !== null })) : [],
        settings: m?.settings
            ? {
                  categories: m.settings.categories,
                  plugins: m.settings.plugins,
                  sealed: m.settings.sealed,
                  passwordSlot: m.settings.passwordSlot,
                  sizeBytes: m.settings.sizeBytes,
              }
            : null,
        permissions: m?.permissions ? m.permissions.entries.length : 0,
        files: m?.files ? m.files.entries.length : 0,
        warnings: result.warnings,
        problems: result.problems,
        structure: result.problems.length > 0 ? 'FAIL' : 'PASS',
        packages: report.signatures.map(s => ({
            entry: s.entry,
            kind: s.kind,
            packageName: s.packageName,
            signature: s.verdict === null ? null : { status: s.verdict.status, scheme: s.verdict.scheme, signerSha256: s.verdict.signerSha256, ...(s.verdict.reason ? { reason: s.verdict.reason } : {}) },
        })),
        ...(report.index ? { index: report.index } : {}),
    };
    return JSON.stringify(doc, null, 2) + '\n';
}
