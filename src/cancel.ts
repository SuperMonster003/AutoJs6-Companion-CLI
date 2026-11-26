/**
 * Cancellation of deploy and build (ROADMAP P11.3, T51, since 1.2.0): the caller aborts the `signal` of the options.
 * The checks sit between steps; a step under way finishes, except a download, which stops and leaves no file.
 */

/** build was cancelled: no pack was written (exit status 32). */
export class CancelledError extends Error {
    constructor(message = 'cancelled; nothing was written') {
        super(message);
        this.name = 'CancelledError';
    }
}

/** Whether the caller asked to cancel. */
export function cancelRequested(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
}
