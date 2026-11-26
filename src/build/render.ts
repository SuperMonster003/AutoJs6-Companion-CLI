import { shortName } from '../deploy/deploy.js';
import type { BuildReport } from './build.js';

/**
 * The output of build: what went into the pack, one row per item, or JSON. Ids, versions, sizes and counts only,
 * never a setting value (R4).
 */

function table(rows: string[][]): string[] {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => (r[i] ?? '').length)));
    return rows.map(r => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ').trimEnd());
}

export function renderBuildText(report: BuildReport): string {
    const rows = [['ITEM', 'RESULT', 'DETAIL']];
    const h = report.host;
    const from = h.source === 'host-apk' ? 'from --host-apk' : h.source === 'settings' ? 'named by the settings archive' : 'not embedded; the first AutoJs6 with companion packs';
    rows.push(['AutoJs6', h.embedded ? 'EMBEDDED' : 'NAMED', `${h.versionName} (${h.versionCode}) ${h.embedded ? `${from}, ${h.sizeBytes} bytes` : from}`]);
    for (const p of report.plugins) {
        const parts = [`${p.versionName} (${p.versionCode})${p.latest ? ', latest' : ''}`];
        if (p.embedded) parts.push(`${p.abis.length > 0 ? p.abis.join(', ') : 'no native code'}, ${p.sizeBytes} bytes${p.reused ? ' (package store)' : ''}`);
        else parts.push('downloaded by the device from the official index');
        if (p.replacement) parts.push(`retired, replaced by ${shortName(p.replacement)}`);
        rows.push([shortName(p.packageName), p.embedded ? 'EMBEDDED' : 'MANIFEST-ONLY', parts.join('; ')]);
    }
    const s = report.settings;
    if (s) {
        const sealed = s.sealed ? (s.passwordSlot ? 'sealed parts with a password slot' : 'sealed parts for the exporting device only') : 'nothing sealed';
        rows.push(['settings', 'INCLUDED', `${s.categories} categories, ${s.plugins} plugin(s) from ${s.source}; ${sealed}; ${s.sizeBytes} bytes`]);
    }
    const pm = report.permissions;
    if (pm) {
        rows.push(['permissions', `${pm.entries.length} ENTRIES`, `${pm.entries.length > 0 ? pm.entries.join(', ') : '-'}${pm.accessibilityService ? '; accessibility service on' : ''}`]);
    }
    const f = report.files;
    if (f) rows.push(['files', `${f.count} FILES`, `${f.bytes} bytes; files that exist on the device: ${f.policyHint}`]);
    for (const note of report.notes) rows.push(['note', '-', note]);
    const p = report.pack;
    return (
        [
            `build ${p.file}${p.name ? ` (${p.name})` : ''}: for ${report.device.abis.join(', ')}`,
            '',
            ...table(rows),
            '',
            `build: ${p.path}: ${p.bytes} bytes, SHA-256 ${p.sha256}; checked as inspect checks it (${Math.round(report.durationMs / 100) / 10} s)`,
        ].join('\n') + '\n'
    );
}

/** The object --json prints for build (and the report of the result line of --events). */
export function buildJsonObject(report: BuildReport, extra: { version: string }): Record<string, unknown> {
    return { tool: 'autojs6-companion', version: extra.version, command: 'build', ...report, exitCode: 0 };
}

export function renderBuildJson(report: BuildReport, extra: { version: string }): string {
    return JSON.stringify(buildJsonObject(report, extra), null, 2) + '\n';
}
