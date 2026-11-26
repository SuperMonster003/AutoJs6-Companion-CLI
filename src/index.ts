/**
 * The library of autojs6-companion: the companion pack format (read, check, write), APK signatures, the adb layer,
 * the official index client, deploy and build. The command line is built on it, and the VSCode extension of AutoJs6
 * uses it (D7, P9.2). The entry points for applications are inspectPackFile, deploy and build with
 * companionEnvironment and the events of events.ts (docs/library.md); everything exported keeps working within 1.x
 * (semantic versioning: minor versions only add exports, options, report fields and event types).
 */

export * from './pack/format.js';
export { decodeManifest, decodeManifestBytes, encodeManifest, listedEntries } from './pack/manifest.js';
export type { Blob, DeviceInfo, FileEntry, FilesInfo, HostInfo, ListedEntry, PackManifest, PermissionsInfo, PluginInfo, SettingsInfo } from './pack/manifest.js';
export { extractEntry, inspectFile, inspectSource, storedEntrySource } from './pack/inspector.js';
export type { InspectResult, Problem, SettingsSummary, Warning } from './pack/inspector.js';
export { readSettingsArchiveFacts, SettingsArchiveInspector } from './pack/settings-archive.js';
export type { SettingsArchiveFacts, SettingsArchiveResult } from './pack/settings-archive.js';
export { readDirectory, readEntry, readEntryBytes, findEndRecord, decodeName, EntryLimitExceeded, STORED, DEFLATED } from './pack/zip.js';
export type { ZipDirectory, ZipEntry } from './pack/zip.js';
export { writePack } from './pack/writer.js';
export type { EntryContent } from './pack/writer.js';

export { ApkFormatError, checkApkSignature, readApkSigners, V2_BLOCK_ID, V3_BLOCK_ID, V31_BLOCK_ID } from './apk/signing.js';
export type { ApkSigner, ApkSigners, SignatureStatus, SignatureVerdict } from './apk/signing.js';
export { parseBinaryXml, readApkInfo } from './apk/manifest.js';
export type { ApkInfo } from './apk/manifest.js';

export { Adb, INSTALL_TIMEOUT_MS, PUSH_TIMEOUT_MS } from './adb/adb.js';
export * from './adb/errors.js';
export { adbCandidates, locateAdb } from './adb/locate.js';
export type { LocateOptions, LocatedAdb } from './adb/locate.js';
export * from './adb/parse.js';
export { DEFAULT_TIMEOUT_MS, ProcessRunner } from './adb/runner.js';
export type { AdbInputProcess, AdbRunner, AdbRunOptions, AdbRunResult } from './adb/runner.js';

export * from './index-client/abi.js';
export * from './index-client/index-client.js';
export * from './index-client/download.js';

export {
    chosenSections,
    deploy,
    installTimeout,
    PackageRefusedError,
    PackRejectedError,
    shortName,
    slimManifest,
    StepError,
} from './deploy/deploy.js';
export type {
    DeployEnvironment,
    DeployOptions,
    DeployReport,
    DeviceReport,
    DeviceStatus,
    GrantReport,
    HostReport,
    PluginOutcome,
    PluginReport,
} from './deploy/deploy.js';
export { CONTRACT_VERSION, ENTRY_AUTHORITY, EntryClient, EntryContractError, EntryUnavailableError, FEATURE_PLUGINS, HOST_PACKAGE } from './deploy/entry.js';
export type { EntryAnswer, EntryCode, InboxFile, InfoAnswer, TaskRecord, TaskResult, TaskState } from './deploy/entry.js';
export { ACCESSIBILITY_ID, ACCESSIBILITY_SERVICE, grantCommands, grantFailed, grantPlan, NOTIFICATION_LISTENER, ON_DEVICE_ONLY, withAccessibilityService } from './deploy/grants.js';
export type { GrantStep } from './deploy/grants.js';
export { INBOX_NAME, inboxRoute, writeInbox } from './deploy/inbox.js';
export type { InboxRoute, InboxWriteOptions } from './deploy/inbox.js';
export { needsIndex, planHost, planPlugin, planPlugins } from './deploy/plan.js';
export type {
    EmbeddedCheck,
    HostAction,
    HostCandidate,
    HostPlan,
    IndexRelease,
    PlanChoices,
    PlanDevice,
    PlanIndex,
    PlanInstalled,
    PluginAction,
    PluginPlan,
    PluginReason,
    PluginTarget,
} from './deploy/plan.js';
export { renderDeployJson, renderDeployText } from './deploy/render.js';
export { RETIRED_PACKAGES } from './deploy/retired.js';

export {
    ACCESSIBILITY_PERMISSION,
    build,
    BuildRefusedError,
    DEFAULT_ABIS,
    DEFAULT_HOST,
    DEFAULT_SDK,
    localTime,
    MAX_FILES,
    parsePluginList,
    parsePluginSpec,
    PERMISSION_IDS,
    readPermissions,
} from './build/build.js';
export type { BuildEnvironment, BuildOptions, BuildPermissions, BuildPluginReport, BuildPluginSpec, BuildReport } from './build/build.js';
export { renderBuildJson, renderBuildText } from './build/render.js';

export { listPlugins } from './plugins/plugins.js';
export type { PluginAsset, PluginList, PluginListing, PluginsEnvironment, PluginsOptions } from './plugins/plugins.js';
export { renderPluginsJson, renderPluginsText } from './plugins/render.js';

export { emitEvent } from './events.js';
export type { CancelEvent, CompanionEvent, DeviceEvent, DownloadEvent, EventBase, EventListener, InboxEvent, InstallEvent, ResolveEvent, TaskEvent, WriteEvent } from './events.js';
export { CancelledError } from './cancel.js';
export { EVENT_STREAM_SCHEMA } from './cli/events-stream.js';
export type { StreamErrorLine, StreamLine, StreamResultLine, StreamStartLine } from './cli/events-stream.js';
export { companionEnvironment } from './environment.js';
export type { CompanionEnvironment, EnvironmentOptions } from './environment.js';
export { VERSION } from './version.js';

export { EXIT, exitCodeOf, UsageError } from './cli/exit-codes.js';
export { deployExitCode, runDeploy } from './cli/deploy.js';
export { runBuild } from './cli/build.js';
export { runPlugins } from './cli/plugins.js';
export type { PluginsCliValues, PluginsIo } from './cli/plugins.js';
export type { BuildCliValues, BuildIo } from './cli/build.js';
export type { DeployCliValues, DeployIo } from './cli/deploy.js';
export { PASSWORD_ENV, readHiddenLine } from './cli/password.js';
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
