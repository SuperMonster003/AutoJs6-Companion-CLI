import { parseArgs } from 'node:util';
import { defaultCacheDir, IndexClient } from '../index-client/index-client.js';
import { EXIT, exitCodeOf, UsageError, type ExitCode } from './exit-codes.js';
import { inspectPackFile, renderJson, renderText, reportExitCode } from './inspect.js';

export const USAGE = `Usage: autojs6-companion <command> [options]

Commands:
  inspect <pack>      Summarize and check a companion pack (.aj6pack)

Options of inspect:
  --json              Print the result as JSON
  --index             Compare the plugins with the official index (latest versions, retired names)

Options:
  -h, --help          Show this help
  -v, --version       Show the version

Exit status: 0 passed, 1 the pack has problems, 2 usage, 3 file not readable, 20 index unreachable.
Setting values are never printed.
`;

export interface Io {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    env: NodeJS.ProcessEnv;
    version: string;
    /** For tests: the index client used by --index. */
    index?: IndexClient;
}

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
    if (command !== 'inspect') {
        throw new UsageError(`unknown command ${command}`);
    }
    if (rest.length !== 1) {
        throw new UsageError(rest.length === 0 ? 'inspect needs the path of a pack' : 'inspect takes one pack');
    }
    const index = values.index ? (io.index ?? new IndexClient({ cacheDir: defaultCacheDir(io.env), userAgent: `autojs6-companion/${io.version}` })) : undefined;
    const report = await inspectPackFile(rest[0], { index });
    io.stdout(values.json ? renderJson(report) : renderText(report));
    return reportExitCode(report);
}
