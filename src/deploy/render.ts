import { shortName, type DeployReport, type DeviceReport, type PluginReport } from './deploy.js';

/**
 * The output of deploy: one row per device and item (the summary table of P7.5), or JSON. Only ids, states, versions
 * and counts: never a setting value or the password (R4).
 */

function table(rows: string[][]): string[] {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => (r[i] ?? '').length)));
    return rows.map(r => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ').trimEnd());
}

function seconds(ms: number): string {
    return `${Math.round(ms / 100) / 10} s`;
}

function list(values: readonly string[] | undefined, map: (v: string) => string = v => v): string {
    return values && values.length > 0 ? values.map(map).join(', ') : '-';
}

function version(name: string | null | undefined, code: number | null | undefined): string {
    return name ? `${name} (${code})` : `${code}`;
}

const REASON_TEXT: Readonly<Record<string, string>> = {
    DESELECTED: 'not chosen (--no-plugins)',
    INSTALLED_UNOFFICIAL: 'installed with another signature; never replaced (D4, R7)',
    UNOFFICIAL_SIGNER: 'pack.json lists no official signer (D4)',
    UNOFFICIAL_PACKAGE: 'the embedded package is not signed with the official certificate (R3)',
    PACKAGE_MISMATCH: 'the embedded package is not the package and version pack.json lists (R3)',
    INSTALLED_SAME: 'same version installed',
    INSTALLED_NEWER: 'newer version installed (no downgrade, R7)',
    LATEST: 'latest of the official index (--latest)',
    PACK_VERSION: 'from the pack',
    ABI_MISMATCH: 'from the official index: the embedded package has no native code for this device',
    ABI: 'no package for the ABIs of this device',
    MIN_SDK: 'needs a newer Android version',
    HOST_VERSION: 'needs a newer AutoJs6',
    OFFLINE: 'manifest-only and the official index is not used',
    NOT_IN_INDEX: 'manifest-only and not in the official index',
    MANIFEST_ONLY: 'from the official index (manifest-only)',
};

function pluginRow(p: PluginReport): [string, string] {
    const parts: string[] = [];
    if (p.target && (p.outcome === 'INSTALLED' || p.outcome === 'PLANNED' || p.outcome === 'FAILED' || p.outcome === 'CANCELLED')) {
        parts.push(version(p.target.versionName, p.target.versionCode));
    } else if (p.installedVersionCode !== null && p.action === 'SKIP') {
        parts.push(`${p.installedVersionCode} installed`);
    }
    parts.push(REASON_TEXT[p.reason] ?? p.reason);
    if (p.message) parts.push(p.message);
    if (p.replacement) parts.push(`retired, replaced by ${shortName(p.replacement)}`);
    if (p.latest) parts.push(`newer in the index: ${version(p.latest.versionName, p.latest.versionCode)}`);
    if (p.onDevice) {
        const ready = p.onDevice.ready === true ? 'ready, ' : p.onDevice.ready === false ? 'not ready, ' : '';
        parts.push(`on the device: ${ready}switch ${p.onDevice.enabled === null ? 'unknown' : p.onDevice.enabled ? 'on' : 'off'}`);
    }
    const result = p.outcome === 'PLANNED' ? p.action : p.outcome;
    return [result, parts.join('; ')];
}

function deviceRows(d: DeviceReport, dryRun: boolean): string[][] {
    const rows: string[][] = [];
    const add = (item: string, result: string, detail: string): void => {
        rows.push([d.serial, item, result, detail]);
    };
    if (d.host) {
        const h = d.host;
        const from = h.source === 'option' ? 'from --host-apk' : h.source === 'pack' ? 'from the pack' : '';
        const detail =
            h.action === 'INSTALL'
                ? `${version(h.versionName, h.versionCode)} ${from}; before: ${h.installedVersionCode ?? 'not installed'}${h.message ? `; ${h.message}` : ''}`
                : h.action === 'SKIP'
                  ? `${h.installedVersionCode} installed (${h.reason === 'INSTALLED_SAME' ? 'the same version' : `newer than ${h.versionCode}`})`
                  : h.action === 'KEEP'
                    ? `${h.installedVersionCode} installed; ${h.reason === 'NO_PACKAGE' ? 'no AutoJs6 package given' : 'the AutoJs6 package of the pack is not used (not official or another package)'}`
                    : 'not installed and no AutoJs6 package';
        add('AutoJs6', h.outcome === 'PLANNED' ? h.action : h.outcome, detail);
    }
    for (const p of d.plugins) {
        const [result, detail] = pluginRow(p);
        add(shortName(p.packageName), result, detail);
    }
    if (d.grants && d.grants.length > 0) {
        const by = (o: string): string[] => d.grants!.filter(g => g.outcome === o).map(g => g.id + (g.reason === 'files' ? ' (for the files)' : ''));
        const adb = d.grants.filter(g => g.outcome === 'GRANTED' || g.outcome === 'FAILED' || g.outcome === 'PLANNED' || g.outcome === 'CANCELLED');
        const parts = [
            dryRun ? `by adb: ${list(by('PLANNED'))}` : `granted: ${list(by('GRANTED'))}`,
            ...(by('FAILED').length > 0 ? [`failed: ${list(by('FAILED'))}`] : []),
            ...(by('CANCELLED').length > 0 ? [`cancelled: ${list(by('CANCELLED'))}`] : []),
            ...(by('ON_DEVICE').length > 0 ? [`on the device: ${list(by('ON_DEVICE'))}`] : []),
            ...(by('NOT_NEEDED').length > 0 ? [`not needed: ${list(by('NOT_NEEDED'))}`] : []),
        ];
        const r = d.result?.permissions;
        if (r) {
            parts.push(`missing after apply: ${list(r.missing)}`);
            if (r.accessibility && r.accessibility !== 'NOT_WANTED') parts.push(`accessibility ${r.accessibility}`);
        }
        const result = dryRun ? `${adb.length} BY ADB` : `GRANTED ${by('GRANTED').length}/${adb.length}`;
        add('permissions', result, parts.join('; '));
    }
    if (d.inbox) {
        const how = d.inbox.route === 'write' ? 'content write (private inbox)' : 'adb push (inbox in shared storage)';
        add('inbox', d.inbox.route.toUpperCase(), dryRun ? how : `${how}; slim pack ${d.inbox.bytes} bytes${d.inbox.passwordFile ? ', password file' : ''}`);
    }
    if (d.apply && dryRun) {
        const a = d.apply;
        add(
            'apply',
            'PLANNED',
            `sections ${list(a.sections)}; categories ${a.categories ?? 'default'}; ${a.plugins === null || a.plugins === undefined ? '' : `plugin settings ${a.plugins.length === 0 ? 'none' : list(a.plugins, shortName)}; `}files ${a.filePolicy ?? 'policy of the pack'}; password ${a.passwordFile ? 'given' : 'none'}`,
        );
    }
    const r = d.result;
    if (r) {
        const s = r.settings;
        if (s && s.state !== 'NOT_IN_PACK') {
            const parts = [`${s.categories?.length ?? 0} categories and ${s.plugins?.length ?? 0} plugins imported`];
            if ((s.leftOut?.length ?? 0) + (s.leftOutPlugins?.length ?? 0) > 0) parts.push(`left out: ${list([...(s.leftOut ?? []), ...(s.leftOutPlugins ?? []).map(shortName)])}`);
            if ((s.locked?.length ?? 0) + (s.lockedPlugins?.length ?? 0) > 0) parts.push(`locked (password): ${list([...(s.locked ?? []), ...(s.lockedPlugins ?? []).map(shortName)])}`);
            if (s.ignoredCategories?.length) parts.push(`not in the pack: ${list(s.ignoredCategories)}`);
            if (s.ignoredPlugins?.length) parts.push(`plugin settings not in the pack or locked: ${list(s.ignoredPlugins, shortName)}`);
            parts.push(`password ${s.password}`);
            if (s.undoAvailable) parts.push('"Undo last import" available');
            add('settings', s.state, parts.join('; '));
        }
        if (r.files && r.files.length > 0) {
            const counts = new Map<string, number>();
            for (const f of r.files) counts.set(f.outcome, (counts.get(f.outcome) ?? 0) + 1);
            const trashed = r.files.filter(f => f.trashed).length;
            add('files', `${r.files.length} FILES`, [...counts].map(([o, n]) => `${n} ${o.toLowerCase()}`).join(', ') + (trashed ? `; ${trashed} old file(s) in the trash` : ''));
        }
    }
    if (d.task) {
        add('task', d.task.code ?? d.task.state.toUpperCase(), `${seconds(d.task.durationMs)} (task ${d.task.id.slice(0, 8)}, ${d.task.state})`);
    }
    for (const note of d.notes) add('note', '-', note);
    if (d.error) {
        add('device', 'FAILED', `${d.error.step}: ${d.error.message}`);
        if (d.error.hint) add('hint', '-', d.error.hint);
    } else {
        // API 0 without an error: cancelled before the device was read (P11.3).
        const facts =
            d.sdk === 0
                ? 'not started'
                : `Android ${d.release || '?'} (API ${d.sdk}), ${d.abis[0] ?? 'no ABI'}${d.rom && d.rom.family !== 'other' ? `, ${d.rom.family} ${d.rom.version ?? ''}`.trimEnd() : ''}`;
        add('device', d.status.toUpperCase(), `${facts}; ${seconds(d.durationMs)}${d.undone.length > 0 ? `; not done: ${d.undone.join('; ')}` : ''}`);
    }
    return rows;
}

export function renderDeployText(report: DeployReport): string {
    const p = report.pack;
    const lines = [
        `${report.dryRun ? 'dry run of deploy' : 'deploy'} ${p.file}: ${p.bytes} bytes; ${p.plugins} plugin(s), settings ${p.settings ? 'yes' : 'no'}, ${p.permissions} permission(s), ${p.files} file(s)${p.slimBytes !== null ? `; slim pack ${p.slimBytes} bytes` : ''}`,
        '',
    ];
    const rows = [['DEVICE', 'ITEM', 'RESULT', 'DETAIL']];
    for (const d of report.devices) rows.push(...deviceRows(d, report.dryRun));
    lines.push(...table(rows), '');
    const s = report.summary;
    lines.push(
        report.dryRun
            ? `dry run: ${s.devices} device(s) planned, ${s.failed} cannot be deployed; nothing was changed`
            : `deploy: ${s.devices} device(s): ${s.done} done, ${s.incomplete} incomplete, ${s.failed} failed${s.cancelled !== undefined ? `, ${s.cancelled} cancelled` : ''} (${seconds(report.durationMs)})`,
    );
    return lines.join('\n') + '\n';
}

/** The object --json prints for deploy (and the report of the result line of --events). */
export function deployJsonObject(report: DeployReport, extra: { version: string; exitCode: number }): Record<string, unknown> {
    return { tool: 'autojs6-companion', version: extra.version, command: 'deploy', ...report, exitCode: extra.exitCode };
}

export function renderDeployJson(report: DeployReport, extra: { version: string; exitCode: number }): string {
    return JSON.stringify(deployJsonObject(report, extra), null, 2) + '\n';
}
