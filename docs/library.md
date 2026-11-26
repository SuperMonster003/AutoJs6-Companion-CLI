# The autojs6-companion library

`autojs6-companion` is a command line and a Node.js library. The command line is a thin layer over the library, so a
program (such as the AutoJs6 VSCode extension) gets the same checks, the same deployment and the same packs as
`autojs6-companion inspect`, `deploy`, `build` and `plugins`. This page describes the interface for applications,
available since 1.1.0 (ROADMAP P9.2); 1.2.0 adds `listPlugins`, cancelling and the progress stream of `--events`
(ROADMAP P11). The type declarations (`dist/index.d.ts`) come with the package;
`test/types/usage.ts` is a compiled example of everything shown here.

## Requirements and versioning

- Node.js 22 or newer; ES modules only (`import`). A CommonJS host, such as a VSCode extension bundled as CommonJS,
  loads it with `await import('autojs6-companion')`.
- No runtime dependency. `deploy` needs adb (Android platform-tools); `build` and `inspect` do not.
- Semantic versioning: within 1.x, exports, options, report fields, event types and event fields are only added,
  never removed or changed in meaning. `test/fixtures/api/exports-1.1.0.json` and `exports-1.2.0.json` list the
  exports of 1.1.0 and 1.2.0; the tests fail when one of them is gone, or when an export is missing from the newest
  list. `VERSION` is the version of the package.
- Reports, events and error messages hold ids, versions, sizes, counts and states only: never a setting value of a
  settings archive and never the password (R4). The command line output is English, and so are messages and notes.

## Entry points

| Function | What it does | Result |
| --- | --- | --- |
| `inspectPackFile(file, { index? })` | Reads and checks a pack (`inspect`); with an `IndexClient`, compares the plugins with the official index | `InspectReport` (`result.problems` empty when the pack passes) |
| `deploy(options, env)` | Deploys a pack to devices over adb (`deploy`) | `DeployReport`, one `DeviceReport` per device |
| `build(options, env)` | Makes a pack (`build`) | `BuildReport` |
| `listPlugins(env, { refresh? })` | Since 1.2.0: the plugins of the official index (`plugins`) | `PluginList` |
| `companionEnvironment(options?)` | The environment of `deploy`, `build` and `listPlugins` as the command line makes it | `CompanionEnvironment` |

The renderers of the command line are exported as well: `renderText` / `renderJson` (inspect),
`renderDeployText` / `renderDeployJson`, `renderBuildText` / `renderBuildJson`, and since 1.2.0
`renderPluginsText` / `renderPluginsJson`.

### companionEnvironment

```ts
const env = companionEnvironment({
    adb: 'C:/Android/platform-tools', // optional: the adb executable or its directory (as --adb)
    env: process.env,                 // optional: where AUTOJS6_COMPANION_ADB and AUTOJS6_COMPANION_CACHE are read
    onEvent: event => { /* progress, see below */ },
    progress: (serial, line) => { /* the lines the command line prints for a device */ },
});
```

- `adb` is located when `deploy` first uses it: `adb` option, `AUTOJS6_COMPANION_ADB`, `platform-tools` under
  `ANDROID_HOME` / `ANDROID_SDK_ROOT`, `PATH`, the usual SDK places. Without adb, reading `env.adb` throws
  `AdbNotFoundError` (exit status 10).
- `index()` creates one `IndexClient` on first use (mirrors and a local cache, as the command line).
- `cacheDir` is the package store of downloads (`AUTOJS6_COMPANION_CACHE`, else the user cache directory); `build`
  and `deploy` reuse a package found there after checking its SHA-256.

A test or an application with its own adb or index passes an object of the same shape instead
(`DeployEnvironment`, `BuildEnvironment`).

### deploy

```ts
const report = await deploy(
    {
        pack: 'backup.aj6pack',
        serials: ['emulator-5554'],        // or all: true
        categories: 'appearance,developer', // setting categories (default: those the import wizard ticks)
        pluginSettings: ['mcp.server'],     // since 1.1.0: plugins whose settings to import; [] for none
        filePolicy: 'skip',
        password: Buffer.from(typed),       // sealed settings; zero it after deploy
        signal: controller.signal,          // since 1.2.0: controller.abort() cancels, see "Cancelling"
    },
    env,
);
```

| Option | Meaning |
| --- | --- |
| `pack` | The pack to deploy. |
| `serials`, `all` | The devices (`all`: every device that is ready). |
| `hostApk` | An AutoJs6 package to install instead of the one in the pack (official signature only). |
| `latest`, `offline` | The latest plugins of the official index; never use the index. |
| `plugins`, `settings`, `permissions`, `files` | `false` leaves that part out (as `--no-plugins` and so on). |
| `categories` | Setting category ids, separated by commas. |
| `pluginSettings` | Since 1.1.0 (appendix C Q38 B): package names, or the part after `io.github.supermonster003.autojs6.plugin.`; `[]` imports no plugin settings; `undefined` / `null` imports those the import wizard ticks. Needs an AutoJs6 whose unattended entry lists the feature `plugins` (`FEATURE_PLUGINS`); otherwise the device fails at the host step, before plugins and permissions are touched (T44). |
| `filePolicy` | `skip` or `overwrite` for files that exist with other content. |
| `password` | The password of sealed settings, as a `Buffer` the caller zeroes afterwards. |
| `dryRun` | Plan only; nothing on the devices changes. |
| `taskTimeoutMs` | How long to wait for the task on a device (default 30 minutes). |
| `signal` | Since 1.2.0: an `AbortSignal`; aborting it cancels the deployment (see "Cancelling"). |

`DeployReport.summary` counts the devices `done`, `incomplete`, `failed` and `planned`, and since 1.2.0 `cancelled`
(present only when a cancel was asked for); the command line exits with 30 when a device failed, 32 when items were
left out because of a cancel and 31 when items were left undone. Each `DeviceReport` has `status`, `error` (the step that
stopped it), `undone`, `host`, `plugins`, `grants`, `inbox`, `apply` (with `plugins`, the plugin settings asked
for, since 1.1.0), `task`, `result` (the result of the task on the device; `result.settings.ignoredPlugins` lists
the plugin settings asked for that the pack does not have or that are locked) and `notes`.

`deploy` throws before any device is changed when the pack fails its checks (`PackRejectedError`) or a package is
refused (`PackageRefusedError`); adb problems before the deployment are `AdbError` subclasses. A problem on one
device does not throw: it is in that device's report.

### build

```ts
const report = await build(
    {
        output: 'lab.aj6pack',
        plugins: ['mcp.server', 'pinyin4j@40', { name: 'three.macaw.speech', embed: false }],
        abis: ['arm64-v8a', 'x86_64'],
        settings: 'settings.zip',            // exported on a device, or a pack to take it from
        permissions: ['all_files_access', 'accessibility_service'],
        filesDir: 'scripts',
        name: 'Lab',
        overwrite: true,
    },
    env,
);
```

| Option | Meaning |
| --- | --- |
| `output` | The pack to write (`.aj6pack`); written to a temporary file next to it, checked as `inspect` checks a pack, then renamed. |
| `plugins` | Specs (`name`, `name@versionCode`, or `{ name, versionCode?, embed? }`); names without the prefix are completed. Only plugins of the official index (D4). |
| `manifestOnly` | Every plugin listed only, for the device to download (D3). |
| `abis` | The ABIs of the embedded packages, in order of preference (default `DEFAULT_ABIS`, arm64-v8a). |
| `settings` | A settings archive (`.zip`) or a pack (`.aj6pack`); copied as it is. |
| `permissions` | Ids (`PERMISSION_IDS` and `accessibility_service`), `{ entries, accessibilityService }`, or the path of a pack or a JSON file. |
| `filesDir`, `filePolicy` | A directory whose files go to the working directory of AutoJs6 (at most `MAX_FILES`); the policy the pack suggests. |
| `hostApk` | An AutoJs6 package to embed (official signature only). |
| `name` | The name shown on the device (one line, at most 256 bytes). |
| `overwrite` | Replace `output` when it exists (otherwise an `EEXIST` error, exit status 3). |
| `createdAt` | `pack.json` `createdAt` (default now). |
| `signal` | Since 1.2.0: an `AbortSignal`; aborting it before the pack is being written throws `CancelledError` (see "Cancelling"). |

The `BuildReport` gives `pack` (path, bytes, SHA-256), `host` (with `source`: `host-apk`, `settings` or `default`,
T45), `device`, `plugins` (embedded or not, ABIs, sizes, `latest`, `replacement` of a retired name, `reused` from
the package store), `settings`, `permissions`, `files` and `notes`. A refused input throws `BuildRefusedError`
(exit status 1; `hint` and `problems` say why) or `UsageError` (2) before anything is downloaded or written; index
and download problems throw `IndexUnavailableError` (20) and `DownloadError` (21). `parsePluginSpec`,
`parsePluginList` (the `--plugins-file` format) and `readPermissions` are the parsers of the command line.

### listPlugins

```ts
const list = await listPlugins(env, { refresh: false }); // env: companionEnvironment(), or any { index() }
for (const p of list.plugins) console.log(p.name, p.versionName, p.versionCode, p.title);
```

`PluginList.plugins` is the latest published release of each plugin of the official index, sorted by `name` (the
short name `build --plugin` takes); plugins with prerelease versions only are left out. A `PluginListing` has
`name`, `packageName`, `title`, `description` (English, or `null`), `iconUrl`, `versionName`, `versionCode`,
`requiresHostVersion` (the lowest AutoJs6 versionCode, or `null`), `supportedAbis` (`null` for a plugin without
native code) and `assets` (`{ abi, name, sizeBytes }`; `abi` is `null` for a file that names no ABI).
`PluginList.retired` maps retired short names to the short names that replace them. The index is cached for up to an
hour; `refresh: true` reads it again. When the index is unreachable the cached copy is used, even an expired one;
without one, `listPlugins` throws `IndexUnavailableError` (exit status 20).

## Progress events

`env.onEvent` receives events while `deploy` and `build` run. Every event has `type`, `serial` (the device, or
`null` for work of no single device and for `build`) and `message` (the line the command line prints for it, or
`null`). A listener that throws is ignored; it never stops the work.

| Type | From | Fields | When |
| --- | --- | --- | --- |
| `device` | deploy | `status`: `started`, then `done`, `incomplete`, `failed`, `planned` or (since 1.2.0) `cancelled` | A device starts and ends; the last event of a device. |
| `install` | deploy | `packageName`, `versionCode`, `versionName`, `source` (`pack`, `option`, `index`) | adb starts installing AutoJs6 or a plugin. |
| `download` | deploy, build | `packageName`, `versionCode`, `versionName`, `doneBytes`, `totalBytes`, `percent` | Each whole percent a download reaches (none for a package found in the store); `message` at most once per quarter. |
| `inbox` | deploy | `route` (`write` or `push`), `bytes` | The slim pack goes to the inbox of AutoJs6. |
| `task` | deploy | `taskId`, `state`, `phase` | The task on the device started or reached another phase. |
| `resolve` | build | `packageName`, `versionCode`, `versionName`, `embedded` | A plugin was found in the official index. |
| `write`, `check` | build | `file`, `entries` | The pack is written, then checked. |
| `cancel` | deploy, build | (`serial` is `null`) | Since 1.2.0: the `signal` aborted; sent once. |

Devices are deployed in parallel, so events of different devices interleave; use `serial` to tell them apart.
New event types may come in minor versions: a `switch` over `type` needs a `default` branch.

## Progress stream (`--events`)

Since 1.2.0, `autojs6-companion deploy ... --events` and `build ... --events` print the progress as JSON lines on
stdout, one object per line, for an application that runs the command line instead of importing the library (such
as the JetBrains plugin). The types are exported (`StreamLine`, `StreamStartLine`, `StreamResultLine`,
`StreamErrorLine`); `EVENT_STREAM_SCHEMA` is the version of the line format (1).

| Line | Fields | When |
| --- | --- | --- |
| `start` | `schema`, `version` (of autojs6-companion), `command` (`deploy` or `build`), `serials` (deploy: the chosen devices, `[]` when the command ends before they are chosen; build: `[]`) | Always the first line. |
| an event | As in "Progress events": `type`, `serial`, `message` and the fields of the type | While the command runs. |
| `result` | `exitCode`, `report` (the object `--json` prints: `tool`, `version`, `command`, the report, `exitCode`) | The last line of a command that has a report. |
| `error` | `exitCode`, `message` (the English message the command line prints on stderr) | The last line of a command that ends without a report (usage, a refused pack, no adb, ...). |

- The last line is always `result` or `error`, and its `exitCode` is the exit status of the process. Within 1.x
  lines only grow (new types, new fields); a reader skips what it does not know.
- With `--events` the password comes only from `AUTOJS6_COMPANION_PASSWORD`, since the standard input is for
  cancelling; `--password` with `--events` is a usage error (2). `--help` and `--version` print no stream;
  `inspect` and `plugins` do not take `--events`.
- A line `cancel` on the standard input cancels like Ctrl+C (see "Cancelling"). The end of the standard input is not
  a cancel, so a caller that never cancels may close it or leave it open.
- Like the events, the lines never hold a setting value or the password (R4).

## Cancelling

Since 1.2.0, `deploy` and `build` take `signal` (an `AbortSignal`). The command line aborts it on Ctrl+C, and with
`--events` on a line `cancel` on the standard input; a second Ctrl+C stops the process at once (exit status 130).

- The checks sit between steps. A step under way finishes: an adb install, a push, a task already given to AutoJs6
  (the deployment waits for it, at most `taskTimeoutMs`, and reports it as usual). A download under way stops and
  leaves no file; `removePartial(cacheDir, sha256)` removes a partial download from the package store.
- deploy checks before each device starts, before each package is installed, before each permission is granted,
  before the inbox is written and before apply. What is left out is `CANCELLED` (`host`, `plugins`, `grants`; a step
  with no item of its own is in `undone`, such as `apply: CANCELLED`), and a device with such an item ends as
  `cancelled`. What was done stays done: the installed packages are complete, and deploying the pack again completes
  the rest. The password file is never written after a cancel; a slim pack already in the private inbox stays there
  until AutoJs6 removes it (unattended contract, section 4).
- build: a cancel before the pack is being written throws `CancelledError`, and nothing is written (no pack, no
  temporary file; finished downloads stay in the package store). Once the pack is being written, it is finished.
- The `cancel` event comes once, when the signal aborts. A cancel that comes when nothing is left to do changes
  nothing: the report and the exit status are as without it.

## Errors and exit statuses

`exitCodeOf(error)` maps any error to the exit status the command line would use (`EXIT`): 1 checks and refusals
(`PackRejectedError`, `PackageRefusedError`, `BuildRefusedError`), 2 `UsageError`, 3 file errors of Node.js
(`ENOENT`, `EEXIST`, ...), 10 - 15 adb (`AdbNotFoundError`, `NoDeviceError`, `DeviceUnauthorizedError`,
`DeviceNotReadyError`, `DeviceSelectionError`, `AdbCommandError`), 20 `IndexUnavailableError` /
`IndexContentError`, 21 `DownloadError`, 32 `CancelledError` (since 1.2.0), 70 anything else. Errors with a `hint`
carry a sentence for the user. The command line also exits with 32 when a cancelled `deploy` left items out, unless
a device failed (30 comes first, then 32, then 31).

## Notes for applications

- A deployment ends when every device has ended (a device waits for its task at most `taskTimeoutMs`); since 1.2.0
  `signal` cancels `deploy` and `build` (1.1.0 cannot cancel).
- The password is never logged by the library; read it without echo and zero the `Buffer` after `deploy`.
- `--plugin-settings` and `--no-plugin-settings` of the command line are `pluginSettings`; `info` of the unattended
  entry (`EntryClient.info()`) tells whether a device's AutoJs6 has the feature `plugins`.
