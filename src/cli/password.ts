/**
 * The password of sealed settings (D9): from the environment variable AUTOJS6_COMPANION_PASSWORD, or typed on the
 * terminal without echo (--password). Never an argument (it would stay in the shell history and in `ps`, R4).
 */

export const PASSWORD_ENV = 'AUTOJS6_COMPANION_PASSWORD';

/** Reads a line from a terminal without echoing it. Ctrl+C or Ctrl+D before Enter abort (rejects). */
export function readHiddenLine(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
    return new Promise((resolve, reject) => {
        if (!input.isTTY || typeof input.setRawMode !== 'function') {
            reject(new Error('no terminal to type the password in'));
            return;
        }
        output.write(prompt);
        const chars: string[] = [];
        const wasRaw = input.isRaw;
        input.setRawMode(true);
        input.resume();
        input.setEncoding('utf8');
        const done = (error: Error | null): void => {
            input.removeListener('data', onData);
            input.setRawMode(wasRaw);
            input.pause();
            output.write('\n');
            if (error) {
                chars.fill('');
                reject(error);
            } else {
                const value = chars.join('');
                chars.fill('');
                resolve(value);
            }
        };
        const onData = (data: string): void => {
            for (const c of data) {
                if (c === '\r' || c === '\n') {
                    done(null);
                    return;
                }
                if (c === '\u0003' || c === '\u0004') {
                    done(new Error('the password was not typed'));
                    return;
                }
                if (c === '\u007f' || c === '\b') {
                    chars.pop();
                } else if (c >= ' ') {
                    chars.push(c);
                }
            }
        };
        input.on('data', onData);
    });
}
