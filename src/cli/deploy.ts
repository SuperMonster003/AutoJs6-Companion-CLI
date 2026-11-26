import { Adb } from '../adb/adb.js';
import { deploy, type DeployReport } from '../deploy/deploy.js';
import { deployJsonObject, renderDeployJson, renderDeployText } from '../deploy/render.js';
import { defaultCacheDir, IndexClient } from '../index-client/index-client.js';
import { startCancelling, type CancelIo } from './cancel.js';
import { EventStream } from './events-stream.js';
import { EXIT, UsageError, type ExitCode } from './exit-codes.js';
import { PASSWORD_ENV, readHiddenLine } from './password.js';

/** The deploy command line (P7.5): options to [deploy], the password (D9), the summary or JSON, the exit status. */

export interface DeployCliValues {
    serial?: string[];
    all?: boolean;
    'host-apk'?: string;
    latest?: boolean;
    offline?: boolean;
    'no-plugins'?: boolean;
    'no-settings'?: boolean;
    'no-permissions'?: boolean;
    'no-files'?: boolean;
    categories?: string;
    'plugin-settings'?: string;
    'no-plugin-settings'?: boolean;
    files?: string;
    password?: boolean;
    'dry-run'?: boolean;
    json?: boolean;
    /** The progress and the result as JSON lines on stdout (P11.2, since 1.2.0). */
    events?: boolean;
    adb?: string;
}

export interface DeployIo extends CancelIo {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    env: NodeJS.ProcessEnv;
    version: string;
    index?: IndexClient;
    /** For tests: the adb to use instead of locating one. */
    adb?: Adb;
    /** For tests: reads the password instead of the terminal. */
    readPassword?: (prompt: string) => Promise<string>;
    now?: () => number;
    delay?: (ms: number) => Promise<void>;
    nonce?: () => string;
    statusWaitMs?: number;
    inboxPollMs?: number;
}

/** Names of --plugin-settings: package names or their short form, separated by commas. */
const PLUGIN_LIST = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*(,[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*)*$/;

const CATEGORY_LIST = /^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$/;

/**
 * The exit status of a deployment: 30 when a device failed; 32 when items were left out because of a cancel (P11.3);
 * 31 when items were left undone; else 0.
 */
export function deployExitCode(report: DeployReport): ExitCode {
    if (report.summary.failed > 0) return EXIT.DEPLOY_FAILED;
    if ((report.summary.cancelled ?? 0) > 0) return EXIT.CANCELLED;
    if (report.summary.incomplete > 0) return EXIT.DEPLOY_INCOMPLETE;
    return EXIT.OK;
}

/**
 * Runs deploy. With --events the lines go to [stream] (main passes the one that also gets the error line of a
 * failure without a report), or to one made on io.stdout.
 */
export async function runDeploy(pack: string, values: DeployCliValues, io: DeployIo, stream?: EventStream): Promise<ExitCode> {
    const events = values.events ? (stream ?? new EventStream(io.stdout, io.version, 'deploy')) : undefined;
    if (values.serial?.length && values.all) throw new UsageError('give --serial or --all, not both');
    if (values.offline && values.latest) throw new UsageError('--latest needs the official index; it cannot go with --offline');
    if (values.files !== undefined && values.files !== 'skip' && values.files !== 'overwrite') throw new UsageError('--files takes skip or overwrite');
    if (values.categories !== undefined && !CATEGORY_LIST.test(values.categories)) {
        throw new UsageError('--categories takes setting category ids separated by commas, e.g. appearance,developer');
    }
    if (values['no-files'] && values.files !== undefined) throw new UsageError('--files cannot go with --no-files');
    if (values['plugin-settings'] !== undefined && values['no-plugin-settings']) throw new UsageError('give --plugin-settings or --no-plugin-settings, not both');
    if (values['plugin-settings'] !== undefined && !PLUGIN_LIST.test(values['plugin-settings'])) {
        throw new UsageError('--plugin-settings takes plugin package names separated by commas, e.g. mcp.server,three.macaw.speech');
    }
    if (values['no-settings'] && (values.categories !== undefined || values.password || values['plugin-settings'] !== undefined || values['no-plugin-settings'])) {
        throw new UsageError('--categories, --plugin-settings, --no-plugin-settings and --password are for settings; they cannot go with --no-settings');
    }

    let password: Buffer | null = null;
    const fromEnv = io.env[PASSWORD_ENV];
    if (fromEnv) {
        password = Buffer.from(fromEnv, 'utf8');
    } else if (values.password && !values['dry-run']) {
        if (events) throw new UsageError(`--password reads the terminal; with --events set ${PASSWORD_ENV} instead`);
        const read = io.readPassword ?? ((prompt: string) => readHiddenLine(prompt));
        let typed: string;
        try {
            typed = await read('Password of the pack (not shown): ');
        } catch (error) {
            throw new UsageError(`${(error as Error).message}; set ${PASSWORD_ENV} instead`);
        }
        if (typed.length === 0) throw new UsageError('the password is empty');
        password = Buffer.from(typed, 'utf8');
    }

    const located = io.adb ?? Adb.locate({ explicit: values.adb, env: io.env });
    // With --events the start line names the devices as soon as they are chosen.
    const adb = events ? withChosenDevices(located, serials => events.devices(serials)) : located;
    let index: IndexClient | undefined = io.index;
    const json = values.json === true;
    // From here Ctrl+C (and `cancel` on the standard input with --events) asks to cancel (P11.3).
    const cancelling = startCancelling(io, events !== undefined);
    try {
        const report = await deploy(
            {
                pack,
                serials: values.serial,
                all: values.all,
                hostApk: values['host-apk'],
                latest: values.latest,
                offline: values.offline,
                plugins: !values['no-plugins'],
                settings: !values['no-settings'],
                permissions: !values['no-permissions'],
                files: !values['no-files'],
                categories: values.categories,
                pluginSettings: values['no-plugin-settings'] ? [] : values['plugin-settings']?.split(','),
                filePolicy: values.files as 'skip' | 'overwrite' | undefined,
                password: password ?? (values.password && values['dry-run'] ? Buffer.from('-') : null),
                dryRun: values['dry-run'],
                signal: cancelling.signal,
            },
            {
                adb,
                index: () => (index ??= new IndexClient({ cacheDir: defaultCacheDir(io.env), userAgent: `autojs6-companion/${io.version}` })),
                cacheDir: defaultCacheDir(io.env),
                progress: (serial, text) => io.stderr(`${serial}: ${text}\n`),
                onEvent: event => {
                    if (event.type === 'cancel') io.stderr(`${event.message}\n`);
                    events?.event(event);
                },
                now: io.now,
                delay: io.delay,
                nonce: io.nonce,
                statusWaitMs: io.statusWaitMs,
                inboxPollMs: io.inboxPollMs,
            },
        );
        const code = deployExitCode(report);
        if (events) events.result(code, deployJsonObject(report, { version: io.version, exitCode: code }));
        else io.stdout(json ? renderDeployJson(report, { version: io.version, exitCode: code }) : renderDeployText(report));
        return code;
    } finally {
        cancelling.stop();
        password?.fill(0);
    }
}

/** [adb] that tells [chosen] the serials of the devices select returns. */
function withChosenDevices(adb: Adb, chosen: (serials: string[]) => void): Adb {
    const wrapped = Object.create(adb) as Adb;
    wrapped.select = async options => {
        const devices = await adb.select(options);
        chosen(devices.map(d => d.serial));
        return devices;
    };
    return wrapped;
}
