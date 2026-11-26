// The library as an application uses it (ROADMAP P9.2): compiled against dist/index.d.ts by `npm test`, so a change
// of a public type that breaks a caller fails the tests. The examples of docs/library.md are taken from here. It is
// type-checked only, never run.
import {
    build,
    BuildRefusedError,
    CancelledError,
    companionEnvironment,
    deploy,
    EXIT,
    exitCodeOf,
    FEATURE_PLUGINS,
    inspectPackFile,
    listPlugins,
    PackRejectedError,
    renderBuildText,
    renderDeployText,
    renderPluginsText,
    renderText,
    reportExitCode,
    VERSION,
    type BuildOptions,
    type BuildReport,
    type CompanionEnvironment,
    type CompanionEvent,
    type DeployOptions,
    type DeployReport,
    type DeviceReport,
    type ExitCode,
    type InspectReport,
    type PluginList,
    type PluginListing,
} from '../../dist/index.js';

const version: string = VERSION;
const feature: 'plugins' = FEATURE_PLUGINS;

/** A listener: every event has a type, a serial (or null) and the line the command line prints (or null). */
function onEvent(event: CompanionEvent): void {
    switch (event.type) {
        case 'device':
            log(`${event.serial}: ${event.status}`);
            break;
        case 'download': {
            const percent: number = event.percent;
            const done: number = event.doneBytes;
            log(`${event.packageName} ${event.versionName} (${event.versionCode}): ${percent}% of ${event.totalBytes}, ${done}`);
            break;
        }
        case 'install': {
            const source: 'pack' | 'option' | 'index' = event.source;
            log(`${event.serial}: ${event.packageName} ${event.versionCode ?? '?'} from ${source}`);
            break;
        }
        case 'inbox':
            log(`${event.serial}: ${event.route} ${event.bytes} bytes`);
            break;
        case 'task':
            log(`${event.serial}: task ${event.taskId} ${event.state} ${event.phase}`);
            break;
        case 'resolve': {
            const serial: null = event.serial;
            log(`${event.packageName} ${event.versionCode} ${event.embedded ? 'embedded' : 'manifest-only'} ${serial}`);
            break;
        }
        case 'write':
        case 'check':
            log(`${event.type} ${event.file}: ${event.entries} entries`);
            break;
        case 'cancel': {
            // Since 1.2.0: the signal of the options aborted.
            const serial: null = event.serial;
            log(`cancelling ${serial}`);
            break;
        }
        default: {
            const never: never = event;
            return never;
        }
    }
    if (event.message !== null) log(event.message);
}

function log(text: string): void {
    void text;
}

export async function inspectExample(file: string): Promise<boolean> {
    const report: InspectReport = await inspectPackFile(file);
    log(renderText(report));
    return report.result.problems.length === 0 && reportExitCode(report) === EXIT.OK;
}

export async function deployExample(pack: string, serial: string): Promise<ExitCode> {
    const env: CompanionEnvironment = companionEnvironment({ onEvent, adb: 'C:/Android/platform-tools' });
    const options: DeployOptions = {
        pack,
        serials: [serial],
        categories: 'appearance,developer',
        pluginSettings: ['mcp.server'],
        filePolicy: 'skip',
        password: Buffer.from('typed by the user'),
    };
    try {
        const report: DeployReport = await deploy(options, env);
        const device: DeviceReport = report.devices[0];
        const asked: string[] | null = device.apply?.plugins ?? null;
        const ignored: string[] | undefined = device.result?.settings?.ignoredPlugins;
        log(`${asked?.join(',') ?? 'default'} ${ignored?.join(',') ?? '-'}`);
        log(renderDeployText(report));
        return report.summary.failed > 0 ? EXIT.DEPLOY_FAILED : report.summary.incomplete > 0 ? EXIT.DEPLOY_INCOMPLETE : EXIT.OK;
    } catch (error) {
        if (error instanceof PackRejectedError) log(error.problems.map(p => p.code).join(', '));
        return exitCodeOf(error);
    } finally {
        options.password?.fill(0);
    }
}

export async function buildExample(output: string): Promise<BuildReport | null> {
    const options: BuildOptions = {
        output,
        plugins: ['mcp.server', 'pinyin4j@40', { name: 'three.macaw.speech', embed: false }],
        abis: ['arm64-v8a', 'x86_64'],
        settings: 'settings.zip',
        permissions: ['all_files_access', 'accessibility_service'],
        filesDir: 'scripts',
        filePolicy: 'skip',
        name: 'Lab',
        overwrite: true,
    };
    try {
        const report = await build(options, companionEnvironment({ onEvent }));
        log(renderBuildText(report));
        log(`${report.pack.sha256} ${report.plugins.map(p => `${p.packageName}:${p.embedded}`).join(' ')} ${version} ${feature}`);
        return report;
    } catch (error) {
        if (error instanceof BuildRefusedError) log(`${error.message} ${error.hint ?? ''} ${error.problems.length}`);
        return null;
    }
}

// Cancelling (1.2.0): the steps under way finish, the others are `cancelled`; build throws CancelledError.
export async function cancellable(pack: string, output: string, stop: AbortController): Promise<ExitCode> {
    const report = await deploy({ pack, all: true, signal: stop.signal }, companionEnvironment({ onEvent }));
    const left: number = report.summary.cancelled ?? 0;
    const stopped: DeviceReport[] = report.devices.filter(d => d.status === 'cancelled');
    log(`${left} ${stopped.map(d => d.undone.join('; ')).join(' | ')}`);
    try {
        await build({ output, plugins: ['mcp.server'], signal: stop.signal }, companionEnvironment());
    } catch (error) {
        if (error instanceof CancelledError) return EXIT.CANCELLED;
        throw error;
    }
    return report.summary.failed > 0 ? EXIT.DEPLOY_FAILED : left > 0 ? EXIT.CANCELLED : EXIT.OK;
}

// The plugins of the official index for a picker (1.2.0): short names for build, titles, sizes by ABI.
export async function pickPlugins(): Promise<PluginList> {
    const list = await listPlugins(companionEnvironment(), { refresh: true });
    log(renderPluginsText(list));
    const forArm: PluginListing[] = list.plugins.filter(p => p.supportedAbis === null || p.supportedAbis.includes('arm64-v8a'));
    for (const p of forArm) {
        const size = p.assets.find(a => a.abi === 'arm64-v8a' || a.abi === null)?.sizeBytes ?? 0;
        log(`${p.name} ${p.versionName} (${p.versionCode}) ${p.title} ${p.description ?? ''} ${p.iconUrl ?? ''} ${p.requiresHostVersion ?? '-'} ${size}`);
    }
    for (const [from, to] of Object.entries(list.retired)) log(`${from} -> ${to}`);
    return list;
}
