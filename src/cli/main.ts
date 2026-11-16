import { parseArgs } from 'node:util';
import { PackRejectedError } from '../deploy/deploy.js';
import { defaultCacheDir, IndexClient } from '../index-client/index-client.js';
import { runDeploy, type DeployCliValues, type DeployIo } from './deploy.js';
import { EXIT, exitCodeOf, UsageError, type ExitCode } from './exit-codes.js';
import { inspectPackFile, renderJson, renderText, reportExitCode } from './inspect.js';

export const USAGE = `Usage: autojs6-companion <command> [options]

Commands:
  inspect <pack>          Summarize and check a companion pack (.aj6pack)
  deploy <pack>           Deploy a companion pack to devices over adb: AutoJs6, plugins,
                          permissions, settings and files, with no tap on the device

Options of inspect:
  --json                  Print the result as JSON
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
  --files skip|overwrite  Files that exist with other content: skip or overwrite (old ones go to the trash)
  --password              Ask for the password of sealed settings (not shown while typed); or set
                          AUTOJS6_COMPANION_PASSWORD
  --dry-run               Show the plan for each device and change nothing
  --json                  Print the result as JSON
  --adb <path>            The adb executable (or its platform-tools directory)

Options:
  -h, --help              Show this help
  -v, --version           Show the version

Exit status: 0 done, 1 the pack has problems, 2 usage, 3 file not readable, 10 - 15 adb and devices,
20 index unreachable, 21 download failed, 30 deploy failed on a device, 31 deploy left items undone.
Setting values and passwords are never printed.
`;

export interface Io extends Omit<DeployIo, 'index'> {
    /** For tests: the index client used by --index and deploy. */
    index?: IndexClient;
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
    'files',
    'password',
    'dry-run',
    'adb',
] as const;
const INSPECT_OPTIONS = ['index'] as const;

/** Runs the command line with [argv] (without the node and script paths) and returns the exit status. */
export async function main(argv: string[], io: Io): Promise<ExitCode> {
    try {
        return await run(argv, io);
    } catch (error) {
        const code = exitCodeOf(error);
        if (code === EXIT.INTERNAL) {
            io.stderr(`autojs6-companion: internal error: ${(error as Error)?.stack ?? String(error)}\n`);
        } else {
            io.stderr(`autojs6-companion: ${(error as Error).message}\n`);
            if (error instanceof PackRejectedError) {
                for (const p of error.problems) io.stderr(`  FAIL ${p.code}: ${p.message}\n`);
                io.stderr('  Run autojs6-companion inspect for the details.\n');
            }
            const hint = (error as { hint?: string }).hint;
            if (hint) io.stderr(`  ${hint}\n`);
            if (code === EXIT.USAGE) io.stderr('Run autojs6-companion --help for the usage.\n');
        }
        return code;
    }
}

async function run(argv: string[], io: Io): Promise<ExitCode> {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            strict: true,
            options: {
                help: { type: 'boolean', short: 'h' },
                version: { type: 'boolean', short: 'v' },
                json: { type: 'boolean' },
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
                files: { type: 'string' },
                password: { type: 'boolean' },
                'dry-run': { type: 'boolean' },
                adb: { type: 'string' },
            },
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
    if (command !== 'inspect' && command !== 'deploy') {
        throw new UsageError(`unknown command ${command}`);
    }
    const foreign = (command === 'inspect' ? DEPLOY_OPTIONS : INSPECT_OPTIONS).filter(name => values[name] !== undefined);
    if (foreign.length > 0) {
        throw new UsageError(`${command} does not take --${foreign[0]}`);
    }
    if (rest.length !== 1) {
        throw new UsageError(rest.length === 0 ? `${command} needs the path of a pack` : `${command} takes one pack`);
    }
    if (command === 'deploy') {
        return runDeploy(rest[0], values as DeployCliValues, io);
    }
    const index = values.index ? (io.index ?? new IndexClient({ cacheDir: defaultCacheDir(io.env), userAgent: `autojs6-companion/${io.version}` })) : undefined;
    const report = await inspectPackFile(rest[0], { index });
    io.stdout(values.json ? renderJson(report) : renderText(report));
    return reportExitCode(report);
}
