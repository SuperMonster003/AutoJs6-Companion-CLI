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
}).then(
    code => {
        process.exitCode = code;
    },
    error => {
        process.stderr.write(`autojs6-companion: ${String(error)}\n`);
        process.exitCode = 70;
    },
);
