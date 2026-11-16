import { createRequire } from 'node:module';

/** The version of autojs6-companion (package.json), for callers of the library and the command line. */
export const VERSION: string = (createRequire(import.meta.url)('../package.json') as { version: string }).version;
