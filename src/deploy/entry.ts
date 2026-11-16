import type { Adb } from '../adb/adb.js';
import { AdbCommandError } from '../adb/errors.js';
import type { ContentCallExtra } from '../adb/parse.js';

/**
 * The client side of the unattended entry of AutoJs6 (host docs/dev/companion-unattended-contract-v1.md, T13 / T26):
 * `adb shell content call --uri content://<host>.companion --method info|apply|status|cancel`. The answer is a Bundle
 * with the one key `json` holding a line of ASCII JSON whose first fields are `contract`, `ok` and `code`.
 */

export const HOST_PACKAGE = 'org.autojs.autojs6';
export const ENTRY_AUTHORITY = `${HOST_PACKAGE}.companion`;
export const CONTRACT_VERSION = 1;

/** Result codes of the contract (section 3). Unknown codes are failures. */
export type EntryCode =
    | 'OK'
    | 'STARTED'
    | 'BUSY'
    | 'NOT_FOUND'
    | 'INVALID_PACK'
    | 'BAD_ARGUMENT'
    | 'UNKNOWN_METHOD'
    | 'NO_TASK'
    | 'PASSWORD_FILE_MISSING'
    | 'PASSWORD_EMPTY'
    | 'PASSWORD_WRONG'
    | 'INTERRUPTED'
    | 'CANCELLED'
    | 'INTERNAL_ERROR'
    | (string & {});

export interface EntryAnswer {
    contract: number;
    ok: boolean;
    code: EntryCode;
    detail?: string | null;
    [field: string]: unknown;
}

export interface InboxFile {
    name: string;
    size: number;
    /** `write`: the private inbox (content write); `push`: the inbox in shared storage (adb push). */
    route: 'write' | 'push';
}

export interface InfoAnswer extends EntryAnswer {
    host: { packageName: string; versionName: string; versionCode: number; sdk: number };
    inbox: string | null;
    inboxReady: boolean;
    inboxUri: string;
    inboxFiles: InboxFile[];
    caller: { uid: number };
    task: { id: string; state: string; phase: string } | null;
    /**
     * What the host adds to contract 1 (T44), for example `plugins` (the plugins extra of apply, Q38 B); absent on
     * hosts before it, read as none.
     */
    features?: string[];
}

/** The feature of the plugins extra of apply (Q38 B, T44). */
export const FEATURE_PLUGINS = 'plugins';

export type TaskState = 'running' | 'done' | 'failed' | 'cancelled';

/** The task record (section 6). [result] is passed on as the host writes it (it holds no setting value, R4). */
export interface TaskRecord {
    id: string;
    state: TaskState;
    phase: string;
    code: EntryCode | null;
    detail: string | null;
    createdAt: number;
    updatedAt: number;
    request?: Record<string, unknown>;
    progress?: Record<string, { phase: string; done: number; total: number }>;
    result: TaskResult | null;
}

export interface TaskResult {
    clean: boolean;
    retryable: boolean;
    cancelled: boolean;
    plugins: Array<{
        packageName: string;
        action: string;
        reason: string;
        outcome: string;
        packVersionCode: number;
        installedVersionCode: number | null;
        ready: boolean | null;
        enabled: boolean | null;
        replacement: string | null;
    }>;
    permissions: {
        state: string;
        entries: Array<{ id: string; before: boolean; after: boolean }>;
        missing: string[];
        unsupported: string[];
        accessibility: string;
    };
    settings: {
        state: string;
        categories: string[];
        plugins: string[];
        locked: string[];
        lockedPlugins: string[];
        ignoredCategories: string[];
        /** Plugins of the plugins extra the archive does not have or has locked (Q38 B; absent on older hosts). */
        ignoredPlugins?: string[];
        leftOut: string[];
        leftOutPlugins: string[];
        password: string;
        imported: Record<string, unknown> | null;
        undoAvailable: boolean;
    };
    files: Array<{ path: string; outcome: string; failure: string | null; trashed: boolean }>;
    welcomeMarked: boolean;
    [field: string]: unknown;
}

/** The entry could not be used: the host is missing, too old, or the call did not come from the shell. */
export class EntryUnavailableError extends AdbCommandError {
    constructor(serial: string, output: string) {
        super(
            /Could not find provider|Unknown authority|unknown authority/i.test(output)
                ? `AutoJs6 on ${serial} has no unattended entry`
                : /SecurityException/.test(output)
                  ? `the unattended entry of AutoJs6 on ${serial} refused the call`
                  : `the unattended entry of AutoJs6 on ${serial} did not answer`,
            output,
            /Could not find provider|Unknown authority/i.test(output)
                ? 'It needs AutoJs6 6.8.1 or later (the app, not a packaged script app); install it with --host-apk.'
                : undefined,
        );
        this.name = 'EntryUnavailableError';
    }
}

/** The answer of the entry did not follow the contract (another contract version, not JSON). */
export class EntryContractError extends AdbCommandError {
    constructor(serial: string, message: string) {
        super(`the unattended entry of AutoJs6 on ${serial} answered unexpectedly: ${message}`, '', 'Use AutoJs6 and autojs6-companion versions released together.');
        this.name = 'EntryContractError';
    }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Calls of the entry on one device. */
export class EntryClient {
    constructor(
        readonly adb: Adb,
        readonly serial: string,
        readonly authority = ENTRY_AUTHORITY,
        private readonly delay: (ms: number) => Promise<void> = sleep,
    ) {}

    /** One call; throws [EntryUnavailableError] when the output is not a Bundle with `json` (T26). */
    async call(method: string, arg?: string, extras: ContentCallExtra[] = []): Promise<EntryAnswer> {
        const result = await this.adb.contentCall(this.serial, this.authority, method, arg, extras);
        if (!result.ok) {
            throw new EntryUnavailableError(this.serial, `${result.exception}: ${result.message}`);
        }
        const json = result.bundle?.json;
        if (json === undefined) {
            throw new EntryUnavailableError(this.serial, 'the answer has no json key');
        }
        let answer: EntryAnswer;
        try {
            answer = JSON.parse(json) as EntryAnswer;
        } catch (error) {
            throw new EntryContractError(this.serial, `not JSON (${(error as Error).message})`);
        }
        if (typeof answer !== 'object' || answer === null || typeof answer.code !== 'string') {
            throw new EntryContractError(this.serial, 'no result code');
        }
        if (answer.contract !== CONTRACT_VERSION) {
            throw new EntryContractError(this.serial, `contract ${String(answer.contract)}, this tool knows ${CONTRACT_VERSION}`);
        }
        return answer;
    }

    /**
     * `info`, called again (3 attempts, 2 s apart) when it fails: the first start of a freshly installed AutoJs6 can
     * outlast the time Android gives a provider to be published (contract section 1).
     */
    async info(attempts = 3): Promise<InfoAnswer> {
        let last: unknown;
        for (let i = 0; i < attempts; i++) {
            if (i > 0) await this.delay(2000);
            try {
                const answer = await this.call('info');
                if (!answer.ok) throw new EntryContractError(this.serial, `info answered ${answer.code}`);
                return answer as InfoAnswer;
            } catch (error) {
                if (!(error instanceof EntryUnavailableError)) throw error;
                last = error;
            }
        }
        throw last;
    }

    /**
     * `apply` of the pack [pack] in the inbox; [extras.plugins] (Q38 B) is a list of package names separated by
     * commas, an empty string for no plugin settings: only for hosts whose `info` lists the feature `plugins`.
     */
    async apply(pack: string, extras: { sections?: string; categories?: string; filePolicy?: string; passwordFile?: string; plugins?: string }): Promise<EntryAnswer> {
        const list: ContentCallExtra[] = [];
        for (const key of ['sections', 'categories', 'filePolicy', 'passwordFile', 'plugins'] as const) {
            const value = extras[key];
            if (value !== undefined) list.push({ key, type: 'string', value });
        }
        return this.call('apply', pack, list);
    }

    /** `status` with long polling ([waitMs], at most 30000). */
    async status(taskId?: string, waitMs = 0): Promise<EntryAnswer & { task?: TaskRecord }> {
        return this.call('status', taskId, waitMs > 0 ? [{ key: 'wait', type: 'int', value: Math.min(30000, Math.round(waitMs)) }] : []);
    }

    async cancel(taskId: string): Promise<EntryAnswer> {
        return this.call('cancel', taskId);
    }

    /**
     * Polls `status` of [taskId] with long polling until the task ends or [timeoutMs] passed; [onTask] sees every
     * record. A call that fails (the process of AutoJs6 restarting) is tried again up to 5 times in a row.
     */
    async waitTask(taskId: string, options: { timeoutMs: number; pollMs?: number; onTask?: (task: TaskRecord) => void; now?: () => number }): Promise<TaskRecord> {
        const now = options.now ?? Date.now;
        const deadline = now() + options.timeoutMs;
        let failures = 0;
        let last: TaskRecord | undefined;
        while (true) {
            const remaining = deadline - now();
            if (remaining <= 0) {
                throw new AdbCommandError(
                    `the task ${taskId} on ${this.serial} did not end in ${Math.round(options.timeoutMs / 60000)} min (last phase ${last?.phase ?? 'unknown'})`,
                    '',
                    'It may still be running: check it on the device, or run deploy again later (finished parts are skipped).',
                );
            }
            let answer: EntryAnswer & { task?: TaskRecord };
            try {
                answer = await this.status(taskId, Math.min(options.pollMs ?? 15000, Math.max(1000, remaining)));
                failures = 0;
            } catch (error) {
                if (!(error instanceof EntryUnavailableError) || ++failures > 5) throw error;
                await this.delay(2000);
                continue;
            }
            if (!answer.ok || !answer.task) {
                throw new EntryContractError(this.serial, `status answered ${answer.code}${answer.detail ? ` (${answer.detail})` : ''}`);
            }
            last = answer.task;
            options.onTask?.(last);
            if (last.state !== 'running') return last;
        }
    }
}
