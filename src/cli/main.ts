import { parseArgs } from 'node:util';
import { BuildRefusedError } from '../build/build.js';
import { PackRejectedError } from '../deploy/deploy.js';
import { defaultCacheDir, IndexClient } from '../index-client/index-client.js';
import { runBuild, type BuildCliValues } from './build.js';
import { runDeploy, type DeployCliValues, type DeployIo } from './deploy.js';
import { EventStream } from './events-stream.js';
import { EXIT, exitCodeOf, UsageError, type ExitCode } from './exit-codes.js';
import { inspectPackFile, renderJson, renderText, reportExitCode } from './inspect.js';
import { runPlugins } from './plugins.js';

export const USAGE = `Usage: autojs6-companion <command> [options]

Commands:
  inspect <pack>          Summarize and check a companion pack (.aj6pack)
  deploy <pack>           Deploy a companion pack to devices over adb: AutoJs6, plugins,
                          permissions, settings and files, with no tap on the device
  build <pack>            Make a companion pack: plugins of the official index, settings,
                          permissions, files and AutoJs6
  plugins                 List the plugins of the official index (names for build --plugin)

Options of inspect:
  --index                 Compare the plugins with the official index (latest versions, retired names)

Options of deploy:
  -s, --serial <serial>   The device (repeat for several devices; they are deployed in parallel)
  --all                   Every connected device that is ready
  --host-apk <apk>        The AutoJs6 package to install (instead of the one in the pack)
  --latest                Install the latest version of each plugin from the official index
  --offline               Never use the official index (manifest-only plugins are left out)
  --no-plugins            Do not install plugins
  --no-settings           Do not import settings
  --no-permissions        Do not grant the permissions of the pack (storage is still granted for files)
  --no-files              Do not write the files of the pack
  --categories <ids>      Setting categories to import, e.g. appearance,developer (default: those the
                          import wizard ticks)
  --plugin-settings <names>  Plugins whose settings to import, e.g. mcp.server (default: those the
                          import wizard ticks)
  --no-plugin-settings    Import no plugin settings
  --files skip|overwrite  Files that exist with other content: skip or overwrite (old ones go to the trash)
  --password              Ask for the password of sealed settings (not shown while typed); or set
                          AUTOJS6_COMPANION_PASSWORD
  --dry-run               Show the plan for each device and change nothing
  --adb <path>            The adb executable (or its platform-tools directory)

Options of build:
  --plugin <name[@code]>  A plugin of the official index, e.g. mcp.server or pinyin4j@40 (repeat, or
                          separate with commas; the latest version without @code)
  --plugins-file <file>   A list of plugins: one per line, name[@code] [manifest-only], # comments
  --abi <abis>            The ABIs of the embedded plugins, e.g. arm64-v8a or x86_64,arm64-v8a
                          (default arm64-v8a)
  --manifest-only         List the plugins without their packages (the device downloads them)
  --settings <file>       A settings archive exported on a device (.zip), or a pack to take it from
  --permissions <ids|file>  Permissions to ask for: ids such as all_files_access,accessibility_service,
                          or a pack or JSON file with a permission profile
  --files-dir <dir>       A directory whose files go to the working directory of AutoJs6
  --files skip|overwrite  What the pack suggests for files that exist with other content (default skip)
  --host-apk <apk>        An AutoJs6 package to embed
  --name <name>           The name of the pack shown on the device
  --force                 Replace the pack when it exists

Options of plugins:
  --refresh               Read the official index again instead of the cached copy (up to an hour old)

Options:
  --json                  Print the result as JSON (inspect, deploy, build, plugins)
  --events                Print the progress and the result as JSON lines (deploy, build); the password
                          then comes from AUTOJS6_COMPANION_PASSWORD, and a line cancel on the standard
                          input cancels like Ctrl+C
  -h, --help              Show this help
  -v, --version           Show the version

Exit status: 0 done, 1 a check failed (the pack, a package, an input of build), 2 usage, 3 file not readable, 10 - 15 adb and devices,
20 index unreachable, 21 download failed, 30 deploy failed on a device, 31 deploy left items undone, 32 cancelled.
Ctrl+C cancels deploy and build: the steps under way finish (a download stops), the others are left out;
a second Ctrl+C stops at once.
Setting values and passwords are never printed.
`;

export interface Io extends Omit<DeployIo, 'index'> {
    /** For tests: the index client used by --index, deploy and build. */
    index?: IndexClient;
    /** For tests: createdAt of the packs build writes. */
    createdAt?: Date;
}

const DEPLOY_OPTIONS = [
    'serial',
    'all',
    'host-apk',
    'latest',
    'offline',
    'no-plugins',
    'no-settings',
    'no-permissions',
    'no-files',
    'categories',
    'plugin-settings',
    'no-plugin-settings',
    'files',
    'password',
    'dry-run',
    'adb',
    'events',
] as const;
const INSPECT_OPTIONS = ['index'] as const;
const BUILD_OPTIONS = ['plugin', 'plugins-file', 'manifest-only', 'abi', 'settings', 'permissions', 'files-dir', 'host-apk', 'files', 'name', 'force', 'events'] as const;
const PLUGINS_OPTIONS = ['refresh'] as const;
/** The options each command takes (besides --json, --help and --version). */
const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
    inspect: INSPECT_OPTIONS,
    deploy: DEPLOY_OPTIONS,
    build: BUILD_OPTIONS,
    plugins: PLUGINS_OPTIONS,
};
const ALL_OPTIONS = [...new Set([...INSPECT_OPTIONS, ...DEPLOY_OPTIONS, ...BUILD_OPTIONS, ...PLUGINS_OPTIONS])];

const OPTIONS = {
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
    json: { type: 'boolean' },
    events: { type: 'boolean' },
    index: { type: 'boolean' },
    serial: { type: 'string', short: 's', multiple: true },
    all: { type: 'boolean' },
    'host-apk': { type: 'string' },
    latest: { type: 'boolean' },
    offline: { type: 'boolean' },
    'no-plugins': { type: 'boolean' },
    'no-settings': { type: 'boolean' },
    'no-permissions': { type: 'boolean' },
    'no-files': { type: 'boolean' },
    categories: { type: 'string' },
    'plugin-settings': { type: 'string' },
    'no-plugin-settings': { type: 'boolean' },
    files: { type: 'string' },
    password: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    adb: { type: 'string' },
    plugin: { type: 'string', multiple: true },
    'plugins-file': { type: 'string' },
    'manifest-only': { type: 'boolean' },
    abi: { type: 'string' },
    settings: { type: 'string' },
    permissions: { type: 'string' },
    'files-dir': { type: 'string' },
    name: { type: 'string' },
    force: { type: 'boolean' },
    refresh: { type: 'boolean' },
} as const;

/**
 * The progress stream when [argv] asks for one (deploy or build with --events, P11.2). Read leniently, so that a
 * usage error of the same command line still ends the stream with its error line.
 */
function eventStreamOf(argv: string[], io: Io): EventStream | undefined {
    let loose;
    try {
        loose = parseArgs({ args: argv, allowPositionals: true, strict: false, options: OPTIONS });
    } catch {
        return undefined;
    }
    const command = loose.positionals[0];
    if (loose.values.events !== true || loose.values.help === true || loose.values.version === true) return undefined;
    return command === 'deploy' || command === 'build' ? new EventStream(io.stdout, io.version, command) : undefined;
}

/** Runs the command line with [argv] (without the node and script paths) and returns the exit status. */
export async function main(argv: string[], io: Io): Promise<ExitCode> {
    const stream = eventStreamOf(argv, io);
    try {
        return await run(argv, io, stream);
    } catch (error) {
        const code = exitCodeOf(error);
        stream?.error(code, code === EXIT.INTERNAL ? `internal error: ${(error as Error)?.message ?? String(error)}` : (error as Error).message);
        if (code === EXIT.INTERNAL) {
            io.stderr(`autojs6-companion: internal error: ${(error as Error)?.stack ?? String(error)}\n`);
        } else {
            io.stderr(`autojs6-companion: ${(error as Error).message}\n`);
            if (error instanceof PackRejectedError) {
                for (const p of error.problems) io.stderr(`  FAIL ${p.code}: ${p.message}\n`);
                io.stderr('  Run autojs6-companion inspect for the details.\n');
            }
            if (error instanceof BuildRefusedError) {
                for (const p of error.problems.slice(0, 20)) io.stderr(`  FAIL ${p}\n`);
                if (error.problems.length > 20) io.stderr(`  ... and ${error.problems.length - 20} more\n`);
            }
            const hint = (error as { hint?: string }).hint;
            if (hint) io.stderr(`  ${hint}\n`);
            if (code === EXIT.USAGE) io.stderr('Run autojs6-companion --help for the usage.\n');
        }
        return code;
    }
}

async function run(argv: string[], io: Io, stream: EventStream | undefined): Promise<ExitCode> {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            strict: true,
            options: OPTIONS,
        });
    } catch (error) {
        throw new UsageError((error as Error).message);
    }
    const { values, positionals } = parsed;
    if (values.help) {
        io.stdout(USAGE);
        return EXIT.OK;
    }
    if (values.version) {
        io.stdout(`${io.version}\n`);
        return EXIT.OK;
    }
    const [command, ...rest] = positionals;
    if (command === undefined) {
        throw new UsageError('a command is missing');
    }
    const own = COMMAND_OPTIONS[command];
    if (own === undefined) {
        throw new UsageError(`unknown command ${command}`);
    }
    const foreign = ALL_OPTIONS.filter(name => !own.includes(name) && (values as Record<string, unknown>)[name] !== undefined);
    if (foreign.length > 0) {
        throw new UsageError(`${command} does not take --${foreign[0]}`);
    }
    if (command === 'plugins') {
        if (rest.length > 0) throw new UsageError('plugins takes no arguments');
        return runPlugins(values, io);
    }
    if (rest.length !== 1) {
        throw new UsageError(rest.length === 0 ? `${command} needs the path of a pack` : `${command} takes one pack${command === 'build' ? ' (give plugins with --plugin)' : ''}`);
    }
    if (command === 'deploy') {
        return runDeploy(rest[0], values as DeployCliValues, io, stream);
    }
    if (command === 'build') {
        return runBuild(rest[0], values as BuildCliValues, io, stream);
    }
    const index = values.index ? (io.index ?? new IndexClient({ cacheDir: defaultCacheDir(io.env), userAgent: `autojs6-companion/${io.version}` })) : undefined;
    const report = await inspectPackFile(rest[0], { index });
    io.stdout(values.json ? renderJson(report) : renderText(report));
    return reportExitCode(report);
}
