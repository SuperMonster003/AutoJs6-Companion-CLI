import type { PluginList } from './plugins.js';

/** The output of plugins: a table of the plugins and one of the retired names, or JSON. */

function table(rows: string[][]): string[] {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => (r[i] ?? '').length)));
    return rows.map(r => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ').trimEnd());
}

export function renderPluginsText(list: PluginList): string {
    const lines = [`plugins: ${list.plugins.length} in the official index (give a NAME to build --plugin)`, ''];
    lines.push(...table([['NAME', 'VERSION', 'TITLE'], ...list.plugins.map(p => [p.name, `${p.versionName} (${p.versionCode})`, p.title])]));
    const retired = Object.entries(list.retired);
    if (retired.length > 0) {
        lines.push('', ...table([['RETIRED', 'REPLACED BY'], ...retired]));
    }
    return lines.join('\n') + '\n';
}

export function renderPluginsJson(list: PluginList, extra: { version: string }): string {
    return JSON.stringify({ tool: 'autojs6-companion', version: extra.version, command: 'plugins', ...list, exitCode: 0 }, null, 2) + '\n';
}
