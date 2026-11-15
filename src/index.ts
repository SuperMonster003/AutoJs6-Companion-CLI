/**
 * The library of autojs6-companion: the companion pack format (read, check, write), APK signatures, the adb layer and
 * the official index client. The command line is built on it, and the VSCode extension of AutoJs6 can use it (D7).
 */

export * from './pack/format.js';
export { decodeManifest, decodeManifestBytes, encodeManifest, listedEntries } from './pack/manifest.js';
export type { Blob, DeviceInfo, FileEntry, FilesInfo, HostInfo, ListedEntry, PackManifest, PermissionsInfo, PluginInfo, SettingsInfo } from './pack/manifest.js';
export { extractEntry, inspectFile, inspectSource, storedEntrySource } from './pack/inspector.js';
export type { InspectResult, Problem, SettingsSummary, Warning } from './pack/inspector.js';
export { SettingsArchiveInspector } from './pack/settings-archive.js';
export type { SettingsArchiveResult } from './pack/settings-archive.js';
export { readDirectory, readEntry, readEntryBytes, findEndRecord, decodeName, EntryLimitExceeded, STORED, DEFLATED } from './pack/zip.js';
export type { ZipDirectory, ZipEntry } from './pack/zip.js';
export { writePack } from './pack/writer.js';
export type { EntryContent } from './pack/writer.js';

export { ApkFormatError, checkApkSignature, readApkSigners, V2_BLOCK_ID, V3_BLOCK_ID, V31_BLOCK_ID } from './apk/signing.js';
export type { ApkSigner, ApkSigners, SignatureStatus, SignatureVerdict } from './apk/signing.js';

export { Adb, INSTALL_TIMEOUT_MS, PUSH_TIMEOUT_MS } from './adb/adb.js';
export * from './adb/errors.js';
export { adbCandidates, locateAdb } from './adb/locate.js';
export type { LocateOptions, LocatedAdb } from './adb/locate.js';
export * from './adb/parse.js';
export { DEFAULT_TIMEOUT_MS, ProcessRunner } from './adb/runner.js';
export type { AdbRunner, AdbRunOptions, AdbRunResult } from './adb/runner.js';

export * from './index-client/abi.js';
export * from './index-client/index-client.js';
export * from './index-client/download.js';

export { EXIT, exitCodeOf, UsageError } from './cli/exit-codes.js';
export type { ExitCode } from './cli/exit-codes.js';
export { inspectPackFile, renderJson, renderText, reportExitCode } from './cli/inspect.js';
export type { IndexNote, InspectReport, PackageSignature } from './cli/inspect.js';
export { main, USAGE } from './cli/main.js';
export type { Io } from './cli/main.js';

export { BufferSource, FileSource, SliceSource } from './util/source.js';
export type { RandomAccessSource } from './util/source.js';
export { crc32 } from './util/crc32.js';
export { parseJson, quoteJson } from './util/json.js';
export type { JsonObject, JsonValue } from './util/json.js';
