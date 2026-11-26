import type { CompanionEvent } from '../events.js';

/**
 * The progress stream of `--events` (ROADMAP P11.2, T49), for IDEs that run the command line: stdout gets one JSON
 * object per line, each written as soon as it is known. The first line is `start`, then the events of the library as
 * they are (CompanionEvent), and the last line is `result` (with the report `--json` prints) or `error` (a failure
 * without a report: usage, a refused pack, no adb). Lines only grow in minor versions: new types and new fields may
 * come. Like the events, they hold ids, versions, sizes and states only, never a setting value or the password (R4).
 */

/** The version of the line format; it changes only if a line changes its meaning. */
export const EVENT_STREAM_SCHEMA = 1;

/** The first line. */
export interface StreamStartLine {
    type: 'start';
    schema: typeof EVENT_STREAM_SCHEMA;
    /** The version of autojs6-companion. */
    version: string;
    command: 'deploy' | 'build';
    /** deploy: the chosen devices (empty when the command ends before they are chosen); build: empty. */
    serials: string[];
}

/** The last line of a command that has a report. */
export interface StreamResultLine {
    type: 'result';
    exitCode: number;
    /** The object `--json` prints (tool, version, command, the report, exitCode). */
    report: Record<string, unknown>;
}

/** The last line of a command that ends without a report. */
export interface StreamErrorLine {
    type: 'error';
    exitCode: number;
    /** The English message the command line prints on stderr. */
    message: string;
}

export type StreamLine = StreamStartLine | CompanionEvent | StreamResultLine | StreamErrorLine;

/** Writes the lines of one command; the start line comes once, before any other line. */
export class EventStream {
    private serials: string[] = [];
    private started = false;
    private ended = false;

    constructor(
        private readonly write: (text: string) => void,
        private readonly version: string,
        readonly command: 'deploy' | 'build',
    ) {}

    private line(value: StreamLine): void {
        if (this.ended) return;
        this.write(JSON.stringify(value) + '\n');
    }

    /** Writes the start line now (if it is not written yet). */
    start(): void {
        if (this.started) return;
        this.started = true;
        this.line({ type: 'start', schema: EVENT_STREAM_SCHEMA, version: this.version, command: this.command, serials: [...this.serials] });
    }

    /** deploy: the devices are chosen; the start line names them and is written at once. */
    devices(serials: readonly string[]): void {
        if (!this.started) this.serials = [...serials];
        this.start();
    }

    event(event: CompanionEvent): void {
        this.start();
        this.line(event);
    }

    result(exitCode: number, report: Record<string, unknown>): void {
        this.start();
        this.line({ type: 'result', exitCode, report });
        this.ended = true;
    }

    error(exitCode: number, message: string): void {
        this.start();
        this.line({ type: 'error', exitCode, message });
        this.ended = true;
    }

    /** Whether the last line (result or error) is written. */
    get done(): boolean {
        return this.ended;
    }
}
