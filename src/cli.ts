#!/usr/bin/env node
import { createRequire } from 'node:module';
import { main } from './cli/main.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

main(process.argv.slice(2), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
    env: process.env,
    version,
    // deploy and build: Ctrl+C and, with --events, `cancel` on the standard input cancel (P11.3).
    onInterrupt: handler => {
        process.on('SIGINT', handler);
        return () => process.off('SIGINT', handler);
    },
    stdin: process.stdin,
    exit: code => process.exit(code),
}).then(
    code => {
        process.exitCode = code;
    },
    error => {
        process.stderr.write(`autojs6-companion: ${String(error)}\n`);
        process.exitCode = 70;
    },
);
