import { shortName } from '../deploy/deploy.js';
import { RETIRED_PACKAGES } from '../deploy/retired.js';
import { abisInName } from '../index-client/abi.js';
import type { IndexClient } from '../index-client/index-client.js';

/**
 * The plugins of the official index (P11.1, T50): what `plugins` prints and what an IDE offers for `build --plugin`.
 * Names, versions, sizes and addresses only.
 */

export interface PluginAsset {
    /** The ABI the file is for; null for a file that does not name one (universal, or for every ABI). */
    abi: string | null;
    name: string;
    sizeBytes: number;
}

export interface PluginListing {
    /** The short name, as build --plugin takes it (the package name without the official prefix). */
    name: string;
    packageName: string;
    title: string;
    /** The English description of the index; null when it has none. */
    description: string | null;
    iconUrl: string | null;
    versionName: string;
    versionCode: number;
    requiresHostVersion: number | null;
    /** ABIs with native code; null for a plugin without native code. */
    supportedAbis: string[] | null;
    assets: PluginAsset[];
}

export interface PluginList {
    /** The latest release of each plugin, by short name (ascending). */
    plugins: PluginListing[];
    /** Retired short names and the short names that replace them (the snapshot and the index's list), by old name. */
    retired: Record<string, string>;
}

export interface PluginsEnvironment {
    index: () => Pick<IndexClient, 'latestReleases' | 'retiredPackages'>;
}

export interface PluginsOptions {
    /** Read the index again instead of the cached copy (--refresh). */
    refresh?: boolean;
}

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function assetAbi(name: string): string | null {
    return abisInName(name).find(abi => abi !== 'universal') ?? null;
}

/** The plugins of the official index (IndexUnavailableError when it is unreachable and nothing is cached). */
export async function listPlugins(env: PluginsEnvironment, options: PluginsOptions = {}): Promise<PluginList> {
    const index = env.index();
    const refresh = options.refresh ?? false;
    const latest = await index.latestReleases({ refresh });
    const retiredPackages = new Map([...RETIRED_PACKAGES, ...(await index.retiredPackages({ refresh }).catch(() => new Map<string, string>()))]);
    const plugins: PluginListing[] = [...latest.values()].map(r => ({
        name: shortName(r.packageName),
        packageName: r.packageName,
        title: r.title,
        description: r.description ?? null,
        iconUrl: r.iconUrl ?? null,
        versionName: r.versionName,
        versionCode: r.versionCode,
        requiresHostVersion: r.requiresHostVersion,
        supportedAbis: r.supportedAbis,
        assets: r.assets.map(a => ({ abi: assetAbi(a.name), name: a.name, sizeBytes: a.sizeBytes })),
    }));
    plugins.sort((a, b) => byCodeUnits(a.name, b.name));
    const retired: Record<string, string> = {};
    for (const [from, to] of [...retiredPackages].sort((a, b) => byCodeUnits(shortName(a[0]), shortName(b[0])))) {
        retired[shortName(from)] = shortName(to);
    }
    return { plugins, retired };
}
