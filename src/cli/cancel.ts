import { createInterface } from 'node:readline';

/**
 * Cancelling deploy and build from the command line (P11.3, T51, since 1.2.0): the first Ctrl+C asks the library to
 * cancel (the steps under way finish), the second ends the process at once; with --events a line `cancel` on the
 * standard input asks to cancel too (the end of the standard input does not).
 */

/** The hooks of the process; cli.ts gives the real ones. Without them (tests, library callers of main) nothing is watched. */
export interface CancelIo {
    /** Calls [handler] on each Ctrl+C (SIGINT) and returns the function that stops it. */
    onInterrupt?: (handler: () => void) => () => void;
    /** The standard input, read for `cancel` lines with --events. */
    stdin?: NodeJS.ReadableStream;
    /** Ends the process at once (the second Ctrl+C). */
    exit?: (code: number) => void;
}

/** The exit status of the second Ctrl+C: the convention of shells (128 + SIGINT), not one of the statuses of T25. */
export const INTERRUPTED_EXIT = 130;

/** The line of the standard input that asks to cancel (with --events). */
export const CANCEL_LINE = 'cancel';

export interface Cancelling {
    /** Aborted when a cancel was asked for; given to deploy or build. */
    readonly signal: AbortSignal;
    /** Stops watching Ctrl+C and the standard input. */
    stop(): void;
}

/** Watches Ctrl+C, and the standard input when [readInput] (--events), until stop. */
export function startCancelling(io: CancelIo & { stderr: (text: string) => void }, readInput: boolean): Cancelling {
    const controller = new AbortController();
    const stops: (() => void)[] = [];
    if (io.onInterrupt) {
        stops.push(
            io.onInterrupt(() => {
                if (!controller.signal.aborted) {
                    // The cancel event of the library prints what happens now.
                    controller.abort();
                    io.stderr('Press Ctrl+C again to stop at once.\n');
                } else {
                    io.stderr('autojs6-companion: stopped at once\n');
                    io.exit?.(INTERRUPTED_EXIT);
                }
            }),
        );
    }
    if (readInput && io.stdin) {
        const input = io.stdin;
        const lines = createInterface({ input, crlfDelay: Infinity });
        lines.on('line', line => {
            if (line.trim() === CANCEL_LINE) controller.abort();
        });
        stops.push(() => {
            // Closing stops reading, so a standard input left open by the caller (an IDE) does not keep the process
            // alive (test/build.test.mjs runs the real process); unref in case a stream keeps its handle anyway.
            lines.close();
            (input as { unref?: () => void }).unref?.();
        });
    }
    return {
        signal: controller.signal,
        stop: () => {
            for (const stop of stops.splice(0)) stop();
        },
    };
}
