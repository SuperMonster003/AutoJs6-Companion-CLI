import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isJsonObject, parseJson, type JsonObject, type JsonValue } from '../util/json.js';
import { pickByAbi } from './abi.js';

/**
 * The official plugin index (repository AutoJs6-Official-Plugins-Index) as the app reads it (P7.6):
 *  - index files come from raw.githubusercontent.com, then the jsDelivr mirrors cdn.jsdelivr.net and
 *    fastly.jsdelivr.net (GitHubFileLocation of the app); a host that failed as a whole (DNS, timeout, TLS,
 *    connection) is tried last for the rest of the session (PluginIndexMirrorSession);
 *  - `release-manifests/<package>/<versionCode>.json` describes every published version (old ones are kept), with the
 *    files of each ABI, their SHA-256 and size; a file is downloaded from the GitHub release of its repository:
 *    `https://github.com/<owner>/<repository>/releases/download/<releaseTag>/<name>`, the browser_download_url of the
 *    aggregated index;
 *  - `plugins.official.generated.json` (schemaVersion 2) holds the latest release of each plugin ("latest");
 *  - `retired-packages.json` maps retired package names to their replacements (Q18 A: a hint only).
 * Index files are cached on disk: release manifests for good (a published version does not change), the aggregated
 * index and the retired names for [IndexClientOptions.maxAgeMs]; a stale copy is used when the network fails.
 */

export const OFFICIAL_INDEX = { owner: 'SuperMonster003', repo: 'AutoJs6-Official-Plugins-Index', branch: 'main' } as const;
export const GENERATED_INDEX_PATH = 'plugins.official.generated.json';
export const RETIRED_PACKAGES_PATH = 'retired-packages.json';

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'follow' }) => Promise<Response>;

export interface IndexClientOptions {
    /** Where index files and packages are cached (default: the user cache directory, see [defaultCacheDir]). */
    cacheDir: string;
    fetch?: FetchLike;
    /** The URLs to try for an index file, in order (default: the three hosts of the app; tests use a local server). */
    indexUrls?: (filePath: string) => string[];
    /** Age after which the aggregated index and the retired names are fetched again (default 1 hour). */
    maxAgeMs?: number;
    userAgent?: string;
    now?: () => number;
    /** Timeout of one request for an index file. */
    timeoutMs?: number;
}

export interface ReleaseArtifact {
    name: string;
    sha256: string;
    sizeBytes: number;
}

export interface ReleaseManifest {
    owner: string;
    repository: string;
    releaseTag: string;
    sourceCommit: string;
    packageName: string;
    versionName: string;
    versionCode: number;
    /** ABIs with native code; null for packages without native code. */
    supportedAbis: string[] | null;
    signerSha256: string[];
    artifacts: ReleaseArtifact[];
}

export interface DownloadTarget {
    packageName: string;
    versionCode: number;
    versionName: string;
    name: string;
    url: string;
    sha256: string;
    sizeBytes: number;
    signerSha256: string[];
}

export interface LatestRelease {
    packageName: string;
    title: string;
    versionCode: number;
    versionName: string;
    requiresHostVersion: number | null;
    supportedAbis: string[] | null;
    assets: DownloadTarget[];
    /** The English description of the index (1.2.0); null when it has none. */
    description?: string | null;
    /** The address of the icon (1.2.0); null when the index has none. */
    iconUrl?: string | null;
}

export type FailureKind = 'DNS' | 'TIMEOUT' | 'TLS' | 'CONNECTION' | 'HTTP' | 'CONTENT' | 'OTHER';

const HOST_WIDE: ReadonlySet<FailureKind> = new Set(['DNS', 'TIMEOUT', 'TLS', 'CONNECTION']);

export interface FetchAttempt {
    url: string;
    host: string;
    kind: FailureKind;
    reason: string;
    status?: number;
}

export class HttpStatusError extends Error {
    constructor(readonly status: number, readonly url: string) {
        super(`HTTP ${status} from ${url}`);
        this.name = 'HttpStatusError';
    }
}

export class IndexContentError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'IndexContentError';
    }
}

/** Every URL of an index file failed (exit status 20 of the command line). */
export class IndexUnavailableError extends Error {
    constructor(readonly filePath: string, readonly attempts: FetchAttempt[]) {
        super(`the official index is unreachable for ${filePath}: ${summarize(attempts)}`);
        this.name = 'IndexUnavailableError';
    }
}

function summarize(attempts: FetchAttempt[]): string {
    const groups = new Map<string, string[]>();
    for (const a of attempts) {
        const hosts = groups.get(a.reason) ?? [];
        if (!hosts.includes(a.host)) hosts.push(a.host);
        groups.set(a.reason, hosts);
    }
    return [...groups].map(([reason, hosts]) => `${reason}: ${hosts.join(', ')}`).join('; ');
}

/** The kind of a failed request (NetworkFailureKind.of of the app). */
export function failureKind(error: unknown): FailureKind {
    if (error instanceof HttpStatusError) return 'HTTP';
    if (error instanceof IndexContentError) return 'CONTENT';
    const codes: string[] = [];
    for (let e: unknown = error, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
        const code = (e as { code?: unknown }).code;
        if (typeof code === 'string') codes.push(code);
        if ((e as { name?: string }).name === 'TimeoutError' || (e as { name?: string }).name === 'AbortError') codes.push('TIMEOUT');
    }
    if (codes.some(c => c === 'ENOTFOUND' || c === 'EAI_AGAIN')) return 'DNS';
    if (codes.some(c => c === 'TIMEOUT' || c === 'ETIMEDOUT' || c === 'UND_ERR_CONNECT_TIMEOUT' || c === 'UND_ERR_HEADERS_TIMEOUT')) return 'TIMEOUT';
    if (codes.some(c => c.startsWith('ERR_TLS') || c.startsWith('ERR_SSL') || c.includes('CERT') || c === 'EPROTO')) return 'TLS';
    if (codes.some(c => ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'].includes(c))) return 'CONNECTION';
    return 'OTHER';
}

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url.split('/')[0];
    }
}

/** The URLs of an index file, in the order of the app (GitHubFileLocation.candidateUrls). */
export function officialIndexUrls(filePath: string): string[] {
    const { owner, repo, branch } = OFFICIAL_INDEX;
    const safe = filePath.replace(/^\/+/, '');
    return [
        `https://raw.githubusercontent.com/${owner}/${repo}/refs/heads/${branch}/${safe}`,
        `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${safe}`,
        `https://fastly.jsdelivr.net/gh/${owner}/${repo}@${branch}/${safe}`,
    ];
}

/** The download URL of a file of a release (the browser_download_url of the aggregated index). */
export function releaseDownloadUrl(manifest: Pick<ReleaseManifest, 'owner' | 'repository' | 'releaseTag'>, name: string): string {
    const part = encodeURIComponent;
    return `https://github.com/${part(manifest.owner)}/${part(manifest.repository)}/releases/download/${part(manifest.releaseTag)}/${part(name)}`;
}

const SHA_256 = /^[0-9a-f]{64}$/;
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

function str(o: JsonObject, key: string, where: string, pattern?: RegExp): string {
    const v = o[key];
    if (typeof v !== 'string' || (pattern && !pattern.test(v))) {
        throw new IndexContentError(`${where}: ${key} is not valid`);
    }
    return v;
}

function int(o: JsonObject, key: string, where: string): number {
    const v = o[key];
    if (typeof v !== 'bigint' || v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new IndexContentError(`${where}: ${key} is not an integer`);
    }
    return Number(v);
}

function strings(v: JsonValue | undefined, where: string, pattern?: RegExp): string[] {
    if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && (!pattern || pattern.test(x)))) {
        throw new IndexContentError(`${where} is not a list of names`);
    }
    return v as string[];
}

/** Checks a release manifest (schemaVersion 1) for the package and version it was asked for. */
export function parseReleaseManifest(text: string, packageName: string, versionCode: number): ReleaseManifest {
    let doc: JsonValue;
    try {
        doc = parseJson(text, { duplicateKeys: 'last' });
    } catch (error) {
        throw new IndexContentError(`release manifest of ${packageName} ${versionCode}: ${(error as Error).message}`);
    }
    const where = `release manifest of ${packageName} ${versionCode}`;
    if (!isJsonObject(doc) || doc.schemaVersion !== 1n) {
        throw new IndexContentError(`${where}: not a release manifest of schemaVersion 1`);
    }
    const manifest: ReleaseManifest = {
        owner: str(doc, 'owner', where, SAFE_NAME),
        repository: str(doc, 'repository', where, SAFE_NAME),
        releaseTag: str(doc, 'releaseTag', where, SAFE_NAME),
        sourceCommit: typeof doc.sourceCommit === 'string' ? doc.sourceCommit : '',
        packageName: str(doc, 'packageName', where, PACKAGE_NAME),
        versionName: str(doc, 'versionName', where),
        versionCode: int(doc, 'versionCode', where),
        supportedAbis: doc.supportedAbis === undefined || doc.supportedAbis === null ? null : strings(doc.supportedAbis, `${where}: supportedAbis`),
        signerSha256: strings(doc.signerSha256, `${where}: signerSha256`, SHA_256),
        artifacts: [],
    };
    if (manifest.packageName !== packageName || manifest.versionCode !== versionCode) {
        throw new IndexContentError(`${where}: it describes ${manifest.packageName} ${manifest.versionCode}`);
    }
    if (!Array.isArray(doc.artifacts) || doc.artifacts.length === 0) {
        throw new IndexContentError(`${where}: no artifacts`);
    }
    for (const a of doc.artifacts) {
        if (!isJsonObject(a)) throw new IndexContentError(`${where}: an artifact is not an object`);
        manifest.artifacts.push({ name: str(a, 'name', where, SAFE_NAME), sha256: str(a, 'sha256', where, SHA_256), sizeBytes: int(a, 'sizeBytes', where) });
    }
    return manifest;
}

/** The download of [artifact] of a release manifest. */
export function downloadTarget(manifest: ReleaseManifest, artifact: ReleaseArtifact): DownloadTarget {
    return {
        packageName: manifest.packageName,
        versionCode: manifest.versionCode,
        versionName: manifest.versionName,
        name: artifact.name,
        url: releaseDownloadUrl(manifest, artifact.name),
        sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes,
        signerSha256: manifest.signerSha256,
    };
}

function englishDescription(item: JsonObject): string | null {
    if (typeof item.description === 'string' && item.description !== '') return item.description;
    const localized = item.localizedDescriptions;
    const en = isJsonObject(localized) ? localized['values-en'] : undefined;
    return typeof en === 'string' && en !== '' ? en : null;
}

/** The latest releases of the aggregated index by package name. */
export function parseGeneratedIndex(text: string): Map<string, LatestRelease> {
    let doc: JsonValue;
    try {
        doc = parseJson(text, { duplicateKeys: 'last' });
    } catch (error) {
        throw new IndexContentError(`${GENERATED_INDEX_PATH}: ${(error as Error).message}`);
    }
    if (!isJsonObject(doc) || doc.schemaVersion !== 2n || !Array.isArray(doc.items)) {
        throw new IndexContentError(`${GENERATED_INDEX_PATH}: not an index of schemaVersion 2`);
    }
    const result = new Map<string, LatestRelease>();
    for (const item of doc.items) {
        if (!isJsonObject(item) || typeof item.packageName !== 'string' || !Array.isArray(item.releases)) continue;
        const releases = item.releases.filter(isJsonObject).filter(r => r.prerelease !== true && typeof r.versionCode === 'bigint');
        releases.sort((a, b) => Number((b.versionCode as bigint) - (a.versionCode as bigint)));
        const release = releases[0];
        if (!release) continue;
        const assets: DownloadTarget[] = [];
        for (const a of Array.isArray(release.assets) ? release.assets : []) {
            if (!isJsonObject(a) || typeof a.name !== 'string' || typeof a.browser_download_url !== 'string') continue;
            const sha256 = typeof a.sha256 === 'string' && SHA_256.test(a.sha256) ? a.sha256 : null;
            if (sha256 === null || typeof a.size !== 'bigint') continue;
            assets.push({
                packageName: item.packageName,
                versionCode: Number(release.versionCode),
                versionName: typeof release.versionName === 'string' ? release.versionName : '',
                name: a.name,
                url: a.browser_download_url,
                sha256,
                sizeBytes: Number(a.size),
                signerSha256: Array.isArray(a.signerSha256) ? a.signerSha256.filter((s): s is string => typeof s === 'string') : [],
            });
        }
        result.set(item.packageName, {
            packageName: item.packageName,
            title: typeof item.title === 'string' ? item.title : item.packageName,
            versionCode: Number(release.versionCode),
            versionName: typeof release.versionName === 'string' ? release.versionName : '',
            requiresHostVersion: typeof item.requiresHostVersion === 'bigint' ? Number(item.requiresHostVersion) : null,
            supportedAbis: Array.isArray(item.supportedAbis) ? item.supportedAbis.filter((s): s is string => typeof s === 'string') : null,
            assets,
            description: englishDescription(item),
            iconUrl: typeof item.iconUrl === 'string' && item.iconUrl !== '' ? item.iconUrl : null,
        });
    }
    return result;
}

export function parseRetiredPackages(text: string): Map<string, string> {
    const doc = parseJson(text, { duplicateKeys: 'last' });
    const replacements = isJsonObject(doc) ? doc.replacements : undefined;
    if (!isJsonObject(replacements)) {
        throw new IndexContentError(`${RETIRED_PACKAGES_PATH}: no replacements`);
    }
    return new Map(Object.entries(replacements).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** The cache directory of the user: %LOCALAPPDATA%, ~/Library/Caches or $XDG_CACHE_HOME (AUTOJS6_COMPANION_CACHE wins). */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = env.HOME ?? env.USERPROFILE ?? '.'): string {
    if (env.AUTOJS6_COMPANION_CACHE) return env.AUTOJS6_COMPANION_CACHE;
    if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'), 'autojs6-companion', 'Cache');
    if (platform === 'darwin') return path.posix.join(home, 'Library', 'Caches', 'autojs6-companion');
    return path.posix.join(env.XDG_CACHE_HOME ?? path.posix.join(home, '.cache'), 'autojs6-companion');
}

export class IndexClient {
    private readonly fetchImpl: FetchLike;
    private readonly failedHosts = new Set<string>();
    private readonly maxAgeMs: number;
    private readonly now: () => number;
    readonly userAgent: string;
    /** Requests that failed and were followed by another URL (for diagnostics). */
    readonly fallbacks: FetchAttempt[] = [];

    constructor(readonly options: IndexClientOptions) {
        this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
        this.maxAgeMs = options.maxAgeMs ?? 60 * 60 * 1000;
        this.now = options.now ?? Date.now;
        this.userAgent = options.userAgent ?? 'autojs6-companion';
    }

    get fetch(): FetchLike {
        return this.fetchImpl;
    }

    private urls(filePath: string): string[] {
        const urls = (this.options.indexUrls ?? officialIndexUrls)(filePath);
        // Hosts that failed as a whole go last (PluginIndexMirrorSession.orderedUrls).
        return [...urls.filter(u => !this.failedHosts.has(hostOf(u))), ...urls.filter(u => this.failedHosts.has(hostOf(u)))];
    }

    /** Fetches an index file through the mirrors. Returns null when every URL answered 404. */
    async fetchIndexFile(filePath: string): Promise<{ text: string; url: string } | null> {
        const attempts: FetchAttempt[] = [];
        for (const url of this.urls(filePath)) {
            try {
                const response = await this.fetchImpl(url, {
                    headers: { 'User-Agent': this.userAgent, Accept: 'application/json, text/plain, */*' },
                    redirect: 'follow',
                    signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
                });
                if (response.status !== 200) {
                    await response.body?.cancel().catch(() => undefined);
                    throw new HttpStatusError(response.status, url);
                }
                return { text: await response.text(), url };
            } catch (error) {
                const kind = failureKind(error);
                const status = error instanceof HttpStatusError ? error.status : undefined;
                const attempt: FetchAttempt = { url, host: hostOf(url), kind, status, reason: status !== undefined ? `HTTP ${status}` : kind };
                attempts.push(attempt);
                if (HOST_WIDE.has(kind)) this.failedHosts.add(attempt.host);
                this.fallbacks.push(attempt);
            }
        }
        if (attempts.length > 0 && attempts.every(a => a.status === 404)) {
            return null;
        }
        throw new IndexUnavailableError(filePath, attempts);
    }

    private cachePath(filePath: string): string {
        return path.join(this.options.cacheDir, 'index', ...filePath.split('/'));
    }

    private async readCache(filePath: string): Promise<{ text: string; fetchedAt: number } | null> {
        try {
            const [text, meta] = await Promise.all([readFile(this.cachePath(filePath), 'utf8'), readFile(`${this.cachePath(filePath)}.meta`, 'utf8')]);
            const fetchedAt = Number(JSON.parse(meta).fetchedAt);
            return Number.isFinite(fetchedAt) ? { text, fetchedAt } : null;
        } catch {
            return null;
        }
    }

    private async writeCache(filePath: string, text: string): Promise<void> {
        const target = this.cachePath(filePath);
        await mkdir(path.dirname(target), { recursive: true });
        const temp = `${target}.${process.pid}.tmp`;
        await writeFile(temp, text, 'utf8');
        await rename(temp, target);
        await writeFile(`${target}.meta`, JSON.stringify({ fetchedAt: this.now() }), 'utf8');
    }

    /** A cached index file younger than the maximum age, else fetched; a stale copy when the network fails. */
    private async cached(filePath: string, refresh: boolean): Promise<string> {
        const cache = await this.readCache(filePath);
        if (cache && !refresh && this.now() - cache.fetchedAt < this.maxAgeMs) {
            return cache.text;
        }
        try {
            const fetched = await this.fetchIndexFile(filePath);
            if (fetched === null) {
                throw new IndexUnavailableError(filePath, []);
            }
            await this.writeCache(filePath, fetched.text);
            return fetched.text;
        } catch (error) {
            if (cache && error instanceof IndexUnavailableError) {
                return cache.text;
            }
            throw error;
        }
    }

    /** The release manifest of a version, or null when the index has no such version. */
    async releaseManifest(packageName: string, versionCode: number): Promise<ReleaseManifest | null> {
        if (!PACKAGE_NAME.test(packageName) || !Number.isSafeInteger(versionCode) || versionCode < 1) {
            throw new Error(`not a package version: ${packageName} ${versionCode}`);
        }
        const filePath = `release-manifests/${packageName}/${versionCode}.json`;
        const cache = await this.readCache(filePath);
        if (cache) {
            try {
                return parseReleaseManifest(cache.text, packageName, versionCode);
            } catch {
                await rm(this.cachePath(filePath), { force: true });
            }
        }
        const fetched = await this.fetchIndexFile(filePath);
        if (fetched === null) {
            return null;
        }
        const manifest = parseReleaseManifest(fetched.text, packageName, versionCode);
        await this.writeCache(filePath, fetched.text);
        return manifest;
    }

    /** The latest release of every plugin of the aggregated index. */
    async latestReleases(options: { refresh?: boolean } = {}): Promise<Map<string, LatestRelease>> {
        return parseGeneratedIndex(await this.cached(GENERATED_INDEX_PATH, options.refresh ?? false));
    }

    /** The latest release of a plugin, or null when the index does not list it. */
    async latest(packageName: string, options: { refresh?: boolean } = {}): Promise<LatestRelease | null> {
        return (await this.latestReleases(options)).get(packageName) ?? null;
    }

    /** Retired package names and their replacements (Q18 A: shown as a hint, planned like any other). */
    async retiredPackages(options: { refresh?: boolean } = {}): Promise<Map<string, string>> {
        return parseRetiredPackages(await this.cached(RETIRED_PACKAGES_PATH, options.refresh ?? false));
    }

    /**
     * The file to download for a version and a device: its release manifest, and the file of the first ABI of
     * [deviceAbis] that has one, else the universal file, else the largest one. Null when the version is not in the
     * index.
     */
    async resolve(packageName: string, versionCode: number, deviceAbis: readonly string[]): Promise<{ manifest: ReleaseManifest; target: DownloadTarget } | null> {
        const manifest = await this.releaseManifest(packageName, versionCode);
        if (manifest === null) {
            return null;
        }
        const artifact = pickByAbi(manifest.artifacts, deviceAbis)!;
        return { manifest, target: downloadTarget(manifest, artifact) };
    }
}
