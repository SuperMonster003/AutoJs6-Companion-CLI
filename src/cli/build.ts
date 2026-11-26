import { readFile } from 'node:fs/promises';
import { build, parsePluginList, parsePluginSpec, type BuildPluginSpec } from '../build/build.js';
import { buildJsonObject, renderBuildJson, renderBuildText } from '../build/render.js';
import { defaultCacheDir, IndexClient } from '../index-client/index-client.js';
import { startCancelling, type CancelIo } from './cancel.js';
import { EventStream } from './events-stream.js';
import { EXIT, UsageError, type ExitCode } from './exit-codes.js';

/** The build command line (P9.1): options to [build], progress lines on stderr, the summary or JSON. */

export interface BuildCliValues {
    plugin?: string[];
    'plugins-file'?: string;
    'manifest-only'?: boolean;
    abi?: string;
    settings?: string;
    permissions?: string;
    'files-dir'?: string;
    files?: string;
    'host-apk'?: string;
    name?: string;
    force?: boolean;
    json?: boolean;
    /** The progress and the result as JSON lines on stdout (P11.2, since 1.2.0). */
    events?: boolean;
}

export interface BuildIo extends CancelIo {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    env: NodeJS.ProcessEnv;
    version: string;
    index?: IndexClient;
    now?: () => number;
    /** For tests: pack.json createdAt. */
    createdAt?: Date;
}

/** Runs build. With --events the lines go to [stream] (see runDeploy), or to one made on io.stdout. */
export async function runBuild(output: string, values: BuildCliValues, io: BuildIo, stream?: EventStream): Promise<ExitCode> {
    const events = values.events ? (stream ?? new EventStream(io.stdout, io.version, 'build')) : undefined;
    events?.start();
    if (values.files !== undefined && values.files !== 'skip' && values.files !== 'overwrite') throw new UsageError('--files takes skip or overwrite');
    if (values.files !== undefined && values['files-dir'] === undefined) throw new UsageError('--files is the policy of --files-dir; give --files-dir too');
    const plugins: BuildPluginSpec[] = [];
    for (const value of values.plugin ?? []) {
        for (const part of value.split(',')) plugins.push(parsePluginSpec(part));
    }
    if (values['plugins-file'] !== undefined) plugins.push(...parsePluginList(await readFile(values['plugins-file'], 'utf8')));
    let index: IndexClient | undefined = io.index;
    // From here Ctrl+C (and `cancel` on the standard input with --events) asks to cancel (P11.3).
    const cancelling = startCancelling(io, events !== undefined);
    let report;
    try {
        report = await build(
            {
                output,
                plugins,
                manifestOnly: values['manifest-only'],
                abis: values.abi?.split(',').map(a => a.trim()),
                settings: values.settings,
                permissions: values.permissions,
                filesDir: values['files-dir'],
                filePolicy: values.files as 'skip' | 'overwrite' | undefined,
                hostApk: values['host-apk'],
                name: values.name,
                overwrite: values.force,
                createdAt: io.createdAt,
                signal: cancelling.signal,
            },
            {
                index: () => (index ??= new IndexClient({ cacheDir: defaultCacheDir(io.env), userAgent: `autojs6-companion/${io.version}` })),
                cacheDir: defaultCacheDir(io.env),
                version: io.version,
                now: io.now,
                onEvent: event => {
                    if (event.message !== null) io.stderr(`${event.message}\n`);
                    events?.event(event);
                },
            },
        );
    } finally {
        cancelling.stop();
    }
    if (events) events.result(EXIT.OK, buildJsonObject(report, { version: io.version }));
    else io.stdout(values.json ? renderBuildJson(report, { version: io.version }) : renderBuildText(report));
    return EXIT.OK;
}
