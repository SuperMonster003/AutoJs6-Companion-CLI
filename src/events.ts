/**
 * Progress events of deploy and build (ROADMAP P9.2), for callers of the library such as the VSCode extension: each
 * event has a `type`, the device it is about (`serial`, null for work shared by all devices or for build) and a
 * `message`, the English line the command line prints for it (null for events the command line does not print).
 * Events only grow in minor versions: new types and new fields may come, existing ones keep their meaning. They hold
 * ids, versions, sizes and states only, never a setting value or the password (R4).
 */

/** Fields every event has. */
export interface EventBase {
    /** The device (adb serial), or null. */
    serial: string | null;
    /** The line the command line prints, or null. */
    message: string | null;
}

/** deploy: a device starts, or ends with its status (`cancelled` since 1.2.0, only after a cancel was asked for). */
export interface DeviceEvent extends EventBase {
    type: 'device';
    serial: string;
    status: 'started' | 'done' | 'incomplete' | 'failed' | 'planned' | 'cancelled';
}

/**
 * deploy and build: the caller asked to cancel (the `signal` of the options, since 1.2.0); sent once. deploy: the steps
 * under way finish (an adb install, a task already started on a device), the steps not begun are left out. build: a
 * download under way stops and the pack is not written, unless it is being written already.
 */
export interface CancelEvent extends EventBase {
    type: 'cancel';
    serial: null;
}

/** deploy and build: a package of the official index is downloaded (or found in the package store). */
export interface DownloadEvent extends EventBase {
    type: 'download';
    packageName: string;
    versionCode: number;
    versionName: string;
    doneBytes: number;
    totalBytes: number;
    /** 0 - 100, whole numbers; an event comes when it grows. */
    percent: number;
}

/** deploy: adb installs AutoJs6 or a plugin. */
export interface InstallEvent extends EventBase {
    type: 'install';
    serial: string;
    packageName: string;
    versionCode: number | null;
    versionName: string | null;
    /** Where the package comes from: the pack, --host-apk, or the official index. */
    source: 'pack' | 'option' | 'index';
}

/** deploy: the slim pack goes into the inbox of AutoJs6. */
export interface InboxEvent extends EventBase {
    type: 'inbox';
    serial: string;
    route: 'write' | 'push';
    bytes: number;
}

/** deploy: the task of the unattended entry started, or reached another phase. */
export interface TaskEvent extends EventBase {
    type: 'task';
    serial: string;
    taskId: string;
    state: string;
    phase: string;
}

/** build: a plugin of the list was found in the official index. */
export interface ResolveEvent extends EventBase {
    type: 'resolve';
    serial: null;
    packageName: string;
    versionCode: number;
    versionName: string;
    /** false for a manifest-only plugin (D3). */
    embedded: boolean;
}

/** build: the pack is written, then checked as inspect checks it. */
export interface WriteEvent extends EventBase {
    type: 'write' | 'check';
    serial: null;
    file: string;
    entries: number;
}

export type CompanionEvent = DeviceEvent | DownloadEvent | InstallEvent | InboxEvent | TaskEvent | ResolveEvent | WriteEvent | CancelEvent;

/** A listener of events; an exception it throws is ignored, so a listener never stops a deployment or a build. */
export type EventListener = (event: CompanionEvent) => void;

/** The messages of the cancel event (the command line prints them on stderr). */
export const CANCEL_MESSAGES = {
    deploy: 'cancelling: the steps under way finish, the others are left out',
    build: 'cancelling: a download under way stops; the pack is not written unless it is being written already',
} as const;

/**
 * Sends the cancel event with [message] to [listener] once when [signal] aborts (at once when it has aborted already);
 * returns the function that stops watching.
 */
export function watchCancel(signal: AbortSignal | undefined, listener: EventListener | undefined, message: string): () => void {
    if (!signal) return () => undefined;
    const send = (): void => emitEvent(listener, { type: 'cancel', serial: null, message });
    if (signal.aborted) {
        send();
        return () => undefined;
    }
    signal.addEventListener('abort', send, { once: true });
    return () => signal.removeEventListener('abort', send);
}

/** Calls [listener] with [event], ignoring what it throws. */
export function emitEvent(listener: EventListener | undefined, event: CompanionEvent): void {
    if (!listener) return;
    try {
        listener(event);
    } catch {
        // A listener never stops the work.
    }
}
