import { statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AdbNotFoundError } from './errors.js';

export interface LocateOptions {
    /** --adb: the adb executable or the platform-tools directory. When given, nothing else is tried. */
    explicit?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
    /** Whether a path is an existing file (injected by tests). */
    isFile?: (p: string) => boolean;
    /** Whether a path is an existing directory (injected by tests). */
    isDirectory?: (p: string) => boolean;
}

export interface LocatedAdb {
    path: string;
    /** Where it was found: --adb, AUTOJS6_COMPANION_ADB, ANDROID_HOME / ANDROID_SDK_ROOT, PATH, or a default SDK location. */
    source: 'option' | 'env' | 'sdk' | 'path' | 'default';
}

const defaultIsFile = (p: string): boolean => {
    try {
        return statSync(p).isFile();
    } catch {
        return false;
    }
};

const defaultIsDirectory = (p: string): boolean => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

/** Candidate paths in the order they are tried. */
export function adbCandidates(options: LocateOptions = {}): Array<{ path: string; source: LocatedAdb['source'] }> {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const home = options.home ?? os.homedir();
    const isDirectory = options.isDirectory ?? defaultIsDirectory;
    const p = platform === 'win32' ? path.win32 : path.posix;
    const exe = platform === 'win32' ? 'adb.exe' : 'adb';
    const asExecutable = (value: string): string => (isDirectory(value) ? p.join(value, exe) : value);
    if (options.explicit) {
        return [{ path: asExecutable(options.explicit), source: 'option' }];
    }
    const list: Array<{ path: string; source: LocatedAdb['source'] }> = [];
    if (env.AUTOJS6_COMPANION_ADB) {
        list.push({ path: asExecutable(env.AUTOJS6_COMPANION_ADB), source: 'env' });
    }
    for (const name of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
        const root = env[name];
        if (root) list.push({ path: p.join(root, 'platform-tools', exe), source: 'sdk' });
    }
    const pathValue = env.PATH ?? env.Path ?? '';
    const separator = platform === 'win32' ? ';' : ':';
    for (const dir of pathValue.split(separator).filter(Boolean)) {
        list.push({ path: p.join(dir.replace(/^"(.*)"$/, '$1'), exe), source: 'path' });
    }
    if (platform === 'win32') {
        const localAppData = env.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
        list.push({ path: p.join(localAppData, 'Android', 'Sdk', 'platform-tools', exe), source: 'default' });
    } else if (platform === 'darwin') {
        list.push(
            { path: p.join(home, 'Library', 'Android', 'sdk', 'platform-tools', exe), source: 'default' },
            { path: '/opt/homebrew/bin/adb', source: 'default' },
            { path: '/usr/local/bin/adb', source: 'default' },
        );
    } else {
        list.push(
            { path: p.join(home, 'Android', 'Sdk', 'platform-tools', exe), source: 'default' },
            { path: '/usr/bin/adb', source: 'default' },
            { path: '/usr/local/bin/adb', source: 'default' },
            { path: '/opt/android-sdk/platform-tools/adb', source: 'default' },
        );
    }
    const seen = new Set<string>();
    return list.filter(c => {
        const key = platform === 'win32' ? c.path.toLowerCase() : c.path;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** The first existing candidate, or throws [AdbNotFoundError] (exit status 10). */
export function locateAdb(options: LocateOptions = {}): LocatedAdb {
    const isFile = options.isFile ?? defaultIsFile;
    const candidates = adbCandidates(options);
    const found = candidates.find(c => isFile(c.path));
    if (!found) {
        throw new AdbNotFoundError(candidates.map(c => c.path), options.explicit);
    }
    return found;
}
