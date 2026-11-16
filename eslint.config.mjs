// Flat config: the recommended rules of ESLint and typescript-eslint. Type checking itself is `tsc --noEmit` (npm run lint).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// The globals of Node.js the tests and scripts use (no extra package for the list).
const node = Object.fromEntries(
    ['AbortController', 'AbortSignal', 'Buffer', 'TextDecoder', 'TextEncoder', 'URL', 'Response', 'clearTimeout', 'console', 'fetch', 'process', 'setImmediate', 'setTimeout', 'structuredClone'].map(n => [n, 'readonly']),
);

export default tseslint.config(
    { ignores: ['dist/', 'node_modules/', 'test/fixtures/', '.python/', '.bak/', '.cache/'] },
    js.configs.recommended,
    {
        files: ['src/**/*.ts', 'test/types/**/*.ts'],
        extends: [tseslint.configs.recommended],
        rules: {
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
            // Control characters are what the zip and JSON checks look for.
            'no-control-regex': 'off',
        },
    },
    {
        files: ['**/*.mjs'],
        languageOptions: { globals: node },
        rules: {
            'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
            'no-control-regex': 'off',
        },
    },
);
