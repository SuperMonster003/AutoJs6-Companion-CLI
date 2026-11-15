/**
 * ABIs in package file names, as PluginAbiUtils of the app reads them (ABI_TEXT_PATTERNS / assetMatchesAbi), and the
 * choice of a package for a device (PluginIndexRepository.pickAssetByAbiOrFallback): the first ABI of the device that
 * has a package of its own, else the universal package, else the largest one.
 */

const PATTERNS: Array<[string, RegExp]> = [
    ['arm64-v8a', /(arm64[-_]?v8a|aarch64)/i],
    ['armeabi-v7a', /(armeabi[-_]?v7a|armv7a?)/i],
    ['x86_64', /(x86[-_]?64|amd64)/i],
    ['x86', /(?<![a-z0-9])x86(?![-_]?64)/i],
    ['armeabi', /(armeabi(?![-_]?v7a))/i],
    ['mips64', /(mips64)/i],
    ['mips', /(?<![a-z0-9])mips(?!64)/i],
    ['riscv64', /(riscv[-_]?64)/i],
    ['universal', /(universal|noarch|all[-_]?abi(?:s)?|all[-_]?arch(?:es)?)/i],
];

/** The ABIs a file name mentions. */
export function abisInName(name: string): string[] {
    return PATTERNS.filter(([, pattern]) => pattern.test(name)).map(([abi]) => abi);
}

export function normalizeAbi(abi: string): string {
    const token = abi.trim().toLowerCase().replace(/_/g, '-');
    if (token === 'arm64' || token === 'aarch64' || token.includes('arm64-v8a')) return 'arm64-v8a';
    if (token === 'armv7' || token === 'armv7a' || token.includes('armeabi-v7a')) return 'armeabi-v7a';
    if (token === 'x86-64' || token === 'amd64' || token === 'x64') return 'x86_64';
    if (token === 'x86' || token === 'i686' || token === 'i386') return 'x86';
    return abi.trim().toLowerCase();
}

export function nameMatchesAbi(name: string, abi: string): boolean {
    return abisInName(name).includes(normalizeAbi(abi));
}

/** Whether the files are per ABI (some file name mentions an ABI other than universal). */
export function isPerAbi(names: readonly string[]): boolean {
    return names.some(n => abisInName(n).some(a => a !== 'universal'));
}

/** Picks the file for a device whose ABIs are [deviceAbis] (in order of preference). */
export function pickByAbi<T extends { name: string; sizeBytes: number }>(files: readonly T[], deviceAbis: readonly string[]): T | undefined {
    if (files.length === 0) return undefined;
    for (const abi of deviceAbis) {
        const match = files.find(f => nameMatchesAbi(f.name, abi));
        if (match) return match;
    }
    const universal = files.find(f => /universal/i.test(f.name));
    if (universal) return universal;
    return [...files].sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
}
