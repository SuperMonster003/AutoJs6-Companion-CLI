# The autojs6-companion library

`autojs6-companion` is a command line and a Node.js library. The command line is a thin layer over the library, so a
program (such as the AutoJs6 VSCode extension) gets the same checks, the same deployment and the same packs as
`autojs6-companion inspect`, `deploy` and `build`. This page describes the interface for applications, available
since 1.1.0 (ROADMAP P9.2). The type declarations (`dist/index.d.ts`) come with the package;
`test/types/usage.ts` is a compiled example of everything shown here.

## Requirements and versioning

- Node.js 22 or newer; ES modules only (`import`). A CommonJS host, such as a VSCode extension bundled as CommonJS,
  loads it with `await import('autojs6-companion')`.
- No runtime dependency. `deploy` needs adb (Android platform-tools); `build` and `inspect` do not.
- Semantic versioning: within 1.x, exports, options, report fields, event types and event fields are only added,
  never removed or changed in meaning. `test/fixtures/api/exports-1.1.0.json` lists the exports of 1.1.0, and the
  tests fail when one of them is gone. `VERSION` is the version of the package.
- Reports, events and error messages hold ids, versions, sizes, counts and states only: never a setting value of a
  settings archive and never the password (R4). The command line output is English, and so are messages and notes.

## Entry points

| Function | What it does | Result |
| --- | --- | --- |
| `inspectPackFile(file, { index? })` | Reads and checks a pack (`inspect`); with an `IndexClient`, compares the plugins with the official index | `InspectReport` (`result.problems` empty when the pack passes) |
| `deploy(options, env)` | Deploys a pack to devices over adb (`deploy`) | `DeployReport`, one `DeviceReport` per device |
| `build(options, env)` | Makes a pack (`build`) | `BuildReport` |
| `companionEnvironment(options?)` | The environment of `deploy` and `build` as the command line makes it | `CompanionEnvironment` |

The renderers of the command line are exported as well: `renderText` / `renderJson` (inspect),
`renderDeployText` / `renderDeployJson`, `renderBuildText` / `renderBuildJson`.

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

`DeployReport.summary` counts the devices `done`, `incomplete`, `failed` and `planned`; the command line exits with
30 when a device failed and 31 when items were left undone. Each `DeviceReport` has `status`, `error` (the step that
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

The `BuildReport` gives `pack` (path, bytes, SHA-256), `host` (with `source`: `host-apk`, `settings` or `default`,
T45), `device`, `plugins` (embedded or not, ABIs, sizes, `latest`, `replacement` of a retired name, `reused` from
the package store), `settings`, `permissions`, `files` and `notes`. A refused input throws `BuildRefusedError`
(exit status 1; `hint` and `problems` say why) or `UsageError` (2) before anything is downloaded or written; index
and download problems throw `IndexUnavailableError` (20) and `DownloadError` (21). `parsePluginSpec`,
`parsePluginList` (the `--plugins-file` format) and `readPermissions` are the parsers of the command line.

## Progress events

`env.onEvent` receives events while `deploy` and `build` run. Every event has `type`, `serial` (the device, or
`null` for work of no single device and for `build`) and `message` (the line the command line prints for it, or
`null`). A listener that throws is ignored; it never stops the work.

| Type | From | Fields | When |
| --- | --- | --- | --- |
| `device` | deploy | `status`: `started`, then `done`, `incomplete`, `failed` or `planned` | A device starts and ends; the last event of a device. |
| `install` | deploy | `packageName`, `versionCode`, `versionName`, `source` (`pack`, `option`, `index`) | adb starts installing AutoJs6 or a plugin. |
| `download` | deploy, build | `packageName`, `versionCode`, `versionName`, `doneBytes`, `totalBytes`, `percent` | Each whole percent a download reaches (none for a package found in the store); `message` at most once per quarter. |
| `inbox` | deploy | `route` (`write` or `push`), `bytes` | The slim pack goes to the inbox of AutoJs6. |
| `task` | deploy | `taskId`, `state`, `phase` | The task on the device started or reached another phase. |
| `resolve` | build | `packageName`, `versionCode`, `versionName`, `embedded` | A plugin was found in the official index. |
| `write`, `check` | build | `file`, `entries` | The pack is written, then checked. |

Devices are deployed in parallel, so events of different devices interleave; use `serial` to tell them apart.
New event types may come in minor versions: a `switch` over `type` needs a `default` branch.

## Errors and exit statuses

`exitCodeOf(error)` maps any error to the exit status the command line would use (`EXIT`): 1 checks and refusals
(`PackRejectedError`, `PackageRefusedError`, `BuildRefusedError`), 2 `UsageError`, 3 file errors of Node.js
(`ENOENT`, `EEXIST`, ...), 10 - 15 adb (`AdbNotFoundError`, `NoDeviceError`, `DeviceUnauthorizedError`,
`DeviceNotReadyError`, `DeviceSelectionError`, `AdbCommandError`), 20 `IndexUnavailableError` /
`IndexContentError`, 21 `DownloadError`, 70 anything else. Errors with a `hint` carry a sentence for the user.

## Notes for applications

- `deploy` and `build` cannot be cancelled in 1.1.0; a deployment ends when every device has ended (a device waits
  for its task at most `taskTimeoutMs`).
- The password is never logged by the library; read it without echo and zero the `Buffer` after `deploy`.
- `--plugin-settings` and `--no-plugin-settings` of the command line are `pluginSettings`; `info` of the unattended
  entry (`EntryClient.info()`) tells whether a device's AutoJs6 has the feature `plugins`.
