import { Adb } from './adb/adb.js';
import type { BuildEnvironment } from './build/build.js';
import type { DeployEnvironment } from './deploy/deploy.js';
import type { EventListener } from './events.js';
import { defaultCacheDir, IndexClient } from './index-client/index-client.js';
import { VERSION } from './version.js';

/**
 * The environment of deploy and build for callers of the library (P9.2), as the command line makes it: adb located
 * on first use (`adb` option, AUTOJS6_COMPANION_ADB, the Android SDK, PATH), one official index client created on
 * first use, the package store of AUTOJS6_COMPANION_CACHE or the user cache directory.
 */

export interface EnvironmentOptions {
    /** The adb executable or its platform-tools directory (as --adb). */
    adb?: string;
    /** Environment variables to read (default process.env). */
    env?: NodeJS.ProcessEnv;
    onEvent?: EventListener;
    /** Progress lines by device, as the command line prints them. */
    progress?: (serial: string, text: string) => void;
}

export type CompanionEnvironment = DeployEnvironment & BuildEnvironment;

/** An environment for deploy and build; adb is located when deploy first uses it (AdbNotFoundError when there is none). */
export function companionEnvironment(options: EnvironmentOptions = {}): CompanionEnvironment {
    const env = options.env ?? process.env;
    let adb: Adb | undefined;
    let index: IndexClient | undefined;
    const cacheDir = defaultCacheDir(env);
    return {
        get adb(): Adb {
            adb ??= Adb.locate({ explicit: options.adb, env });
            return adb;
        },
        index: () => (index ??= new IndexClient({ cacheDir, userAgent: `autojs6-companion/${VERSION}` })),
        cacheDir,
        version: VERSION,
        onEvent: options.onEvent,
        progress: options.progress,
    };
}
