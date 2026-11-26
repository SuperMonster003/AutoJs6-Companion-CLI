# 发布检查单 (autojs6-companion 1.0.0)

本文件供维护者发布时逐项勾选 (ROADMAP P7.8). npm 发布与 GitHub 建仓, 推送由维护者执行; 版本号按附录 C Q16 A 为 1.0.0, 随宿主二期入口 (AutoJs6 6.8.1, 无人值守入口契约 v1) 一同发布.

## 1. 前置条件

- [ ] AutoJs6 6.8.1 已公开发布 (`deploy` 依赖其无人值守入口 `content://org.autojs.autojs6.companion`; 旧版宿主上 `deploy` 会提示需要 6.8.1).
- [ ] 文档站 `api/companionPack.md` 的 "从电脑部署" 一节已随文档站发布.
- [ ] 本仓库 `git status` 干净, 只有 `master` 一个分支.

## 2. 版本与文档

- [ ] `package.json` 的 `version` 为 `1.0.0`, 与 `.changelog/lang_*.json` 最新条目 `v1.0.0` 一致.
- [ ] 10 种语言 `.changelog/lang_*.json` 的 `released_date` 改为实际发布日期 (`YYYY/MM/DD`, 各语言相同).
- [ ] 10 种语言 `.readme/lang_*.json` 的 `p_status` 与 `p_install` 去掉 "尚未发布到 npm" 一类说法 (改为 `npm install -g autojs6-companion` / `npx autojs6-companion` 即可使用).
- [ ] `npm run docs:generate`, 然后 `npm run docs:check` 与 `npm run docs:test` 通过.

## 3. 检查

```shell
npm ci
npm run lint
npm test
npm run docs:check && npm run docs:test
npm run samples:check   # 需要 AutoJs6 仓库在旁边
npm run pack:check      # 核对文件清单
npm run test:online     # 联网: 真实索引下载与官方签名
```

- [ ] `npm run pack:check` 的清单只有 `dist/`, `README.md`, `.readme/README-*.md`, `.changelog/CHANGELOG-*.md`, `LICENSE`, `package.json`; 不含 `docs/`, `scripts/`, `test/`, `src/`.
- [ ] 用 AutoJs6 6.8.1 的正式 (release, 官方签名) 安装包跑一次端到端测试, 报告进 `docs/evidence/`:

```shell
npm run test:e2e -- --pack <伴生包> --host-apk <AutoJs6 6.8.1 安装包> --api 24,35 --password-file <口令文件>
```

  只作用于脚本自己创建的模拟器 (`aj6c_e2e_api<level>`, 端口默认 5742 起); 口令与设置值不会出现在输出与报告中.

## 4. GitHub (维护者)

- [ ] 创建公开仓库 `SuperMonster003/AutoJs6-Companion-CLI` (与 `package.json` 的 `repository` 一致), 添加 remote 并推送 `master`.
- [ ] 确认 CI (`.github/workflows/ci.yml`: 文档检查, Node 22 / 24 / 26 在 Ubuntu 与 Windows 上的 lint, 单测, 端到端脚本自检, 打包清单) 首次运行通过. 该工作流写好后尚未在 GitHub 上运行过.
- [ ] 打标签 `v1.0.0` 并推送; 创建 GitHub Release, 正文取英文与简体中文 changelog 的 `v1.0.0` 条目.

## 5. npm (维护者)

- [ ] `npm login` (维护者账号), `npm whoami` 确认.
- [ ] `npm publish --access public` (`prepack` 会先执行 `npm run build`).
- [ ] `npm view autojs6-companion version` 显示 `1.0.0`; 在干净目录里 `npx autojs6-companion@1.0.0 --version` 与 `--help` 正常.

## 6. 发布后

- [ ] 宿主 `docs/companion/ROADMAP.md`: P7.8 与附录 F 登记发布结果 (提交 hash, npm 版本, 发布日期).
- [ ] 文档站与宿主里指向本工具的说明 (如 "随电脑端命令行发布") 已是最新.

# 发布检查单 (autojs6-companion 1.1.0)

1.1.0 在 1.0.0 之后发布 (附录 C Q37 A: 1.0.0 的发布点是本仓库提交 `7be6cde`, 上文 1.0.0 各项照旧). 1.1.0 增加 `build` 命令 (ROADMAP P9.1), 库接口与进度事件 (P9.2), 以及 `deploy --plugin-settings` / `--no-plugin-settings` (Q38 B). 版本号与 changelog 的 `v1.1.0` 条目已写好, 发布由维护者执行.

## 1. 前置条件

- [ ] 1.0.0 已按上文发布 (npm 上有 `autojs6-companion@1.0.0`, GitHub 上有标签 `v1.0.0`).
- [ ] 公开发布的 AutoJs6 6.8.1 含无人值守入口的插件设置选择 (`info` 应答的 `features` 含 `plugins`, 宿主 ROADMAP P9.1 / Q38 B 的提交). 否则 `--plugin-settings` 与 `--no-plugin-settings` 在所有设备上都会报 "cannot choose plugin settings".
- [ ] 文档站 `api/companionPack.md` 的 "从电脑部署" 选项表 (两个插件设置选项) 与 "在电脑上制作" 一节已随文档站发布.

## 2. 版本与文档

- [ ] `package.json` 的 `version` 为 `1.1.0`, 与 `.changelog/lang_*.json` 最新条目 `v1.1.0` 一致.
- [ ] 10 种语言 `.changelog/lang_*.json` 中 `v1.1.0` 的 `released_date` 改为实际发布日期 (各语言相同; `v1.0.0` 条目不动).
- [ ] 10 种语言 `.readme/lang_*.json` 的 `p_status` 与 `p_install` 去掉 "尚未发布到 npm" 一类说法.
- [ ] `npm run docs:generate`, 然后 `npm run docs:check` 与 `npm run docs:test` 通过.

## 3. 检查

```shell
npm ci
npm run lint
npm test                # 含 test/types/usage.ts 的类型检查与导出名清单 test/fixtures/api/exports-1.1.0.json
npm run docs:check && npm run docs:test
npm run samples:check
npm run pack:check
npm run test:online
```

- [ ] `npm run pack:check` 的清单比 1.0.0 多 `docs/library.md` (库接口说明), 仍不含 `scripts/`, `test/`, `src/`.
- [ ] 用 AutoJs6 6.8.1 的正式安装包跑一次端到端测试, 带上插件设置选项, 报告进 `docs/evidence/`:

```shell
npm run test:e2e -- --pack <伴生包> --host-apk <AutoJs6 6.8.1 安装包> --api 24,35 --password-file <口令文件> --plugin-settings <插件,...>
```

- [ ] 用真实索引制作一个包并检查 (不需要设备):

```shell
node dist/cli.js build lab.aj6pack --plugin mcp.server --plugin pinyin4j --abi arm64-v8a --permissions all_files_access,accessibility_service
node dist/cli.js inspect lab.aj6pack
```

## 4. GitHub 与 npm (维护者)

- [ ] 推送 `master`, CI 通过; 打标签 `v1.1.0` 并推送; GitHub Release 正文取英文与简体中文 changelog 的 `v1.1.0` 条目.
- [ ] `npm publish --access public`; `npm view autojs6-companion version` 显示 `1.1.0`; 在干净目录里 `npx autojs6-companion@1.1.0 build --help` 正常.

## 5. 发布后

- [ ] 宿主 `docs/companion/ROADMAP.md`: P9.1 / P9.2 与附录 F 登记 1.1.0 的发布结果 (提交 hash, npm 版本, 发布日期).
- [ ] VSCode 扩展 (P9.3 - P9.6) 依赖的版本改为 `autojs6-companion@^1.1.0`.

# 发布检查单 (autojs6-companion 1.2.0)

1.2.0 在 1.1.0 之后发布 (1.1.0 于 2026/11/17 发布, 文档定稿提交 `7e12b84`, 上文各项照旧). 1.2.0 是宿主 ROADMAP 第四期 P11 的结果: `plugins` 命令与库函数 `listPlugins` (P11.1, T50), `deploy` / `build` 的 `--events` 进度流 (P11.2, T49), 安全取消 (Ctrl+C, 带 `--events` 时标准输入的 `cancel` 行, 退出码 32, 库接口的 `signal` 与 `CancelledError`, P11.3, T51), 以及 `--offline` 提示的回归测试 (P11.4, 行为自 1.1.0 起). 1.x 内只增不改 (T46): 不带新选项的已有命令, 输出与退出码与 1.1.0 相同; 宿主与无人值守入口契约不变 (T44), 所以不需要新的 AutoJs6. 版本号, README 与 changelog 的 `v1.2.0` 条目 (10 种语言) 已写好, 发布由维护者执行.

## 1. 发布点

- 本仓库提交 `edd33e8` (`master`): 含 1.2.0 的全部代码, 文档, 版本号与 changelog. 其后只有在本节填写这一 hash 的提交, 只改本检查单 (不在 npm 包内), 所以在其后的 `HEAD` 发布, 包内容相同.
- `npm pack` 的包名: `autojs6-companion-1.2.0.tgz`.

## 2. 前置条件

- [ ] 1.1.0 已按上文发布 (npm 上有 `autojs6-companion@1.1.0`).
- [ ] 文档站 `api/companionPack.md` 已随文档站发布 1.2.0 的内容 (`plugins` 命令, `--events`, 取消与退出码 32). 文档站提交 `6867f649` (正文与 10 种语言的 changelog), 离线同步 `caa60e16` / `68a9119d` (versionCode 276), 写本检查单时均未推送.

## 3. 版本与文档

- [ ] `package.json` 与 `package-lock.json` 的 `version` 为 `1.2.0`, 与 `.changelog/lang_*.json` 最新条目 `v1.2.0` 一致.
- [ ] 10 种语言 `.changelog/lang_*.json` 中 `v1.2.0` 的 `released_date` (现为 `2026/11/27`) 改为实际发布日期 (各语言相同; 之前的条目不动).
- [ ] `npm run docs:generate`, 然后 `npm run docs:check` 与 `npm run docs:test` 通过.

## 4. 检查

```shell
npm ci
npm run lint
npm test                # 含导出名清单 test/fixtures/api/exports-1.1.0.json 与 exports-1.2.0.json
npm run docs:check && npm run docs:test
npm run samples:check
npm run pack:check
npm run test:online     # 联网: 含 plugins 与索引逐项一致, build --manifest-only 接受列出的每个名称
```

- [ ] `npm run pack:check` 的清单与 1.1.0 相同 (`dist/`, `docs/library.md`, README, changelog, `LICENSE`, `package.json`), 包名 `autojs6-companion-1.2.0.tgz`.
- [ ] 用真实索引看一次插件列表 (不需要设备):

```shell
node dist/cli.js plugins
node dist/cli.js plugins --json --refresh
```

- [ ] (可选) 用 AutoJs6 6.8.1 的正式安装包跑一次带进度流与取消的端到端测试, 报告进 `docs/evidence/`. 1.2.0 的证据 `docs/evidence/e2e-2026-11-26-api35-24-cancel.md` 用的是 6.8.1 开发版 (6642):

```shell
npm run test:e2e -- --pack <伴生包> --host-apk <AutoJs6 6.8.1 安装包> --api 24,35 --password-file <口令文件> --cancel
```

## 5. GitHub 与 npm (维护者)

- [ ] 推送 `master`, CI 通过; 打标签 `v1.2.0` 并推送; GitHub Release 正文取英文与简体中文 changelog 的 `v1.2.0` 条目.
- [ ] `npm publish --access public`; `npm view autojs6-companion version` 显示 `1.2.0`; 在干净目录里 `npx autojs6-companion@1.2.0 --help` (含 `plugins`, `--events`, 退出码 32) 与 `npx autojs6-companion@1.2.0 plugins` 正常.

## 6. 发布后

- [ ] 宿主 `docs/companion/ROADMAP.md`: P11 与附录 F 登记 1.2.0 的发布结果 (提交 hash, npm 版本, 发布日期).
- [ ] JetBrains 插件 (宿主 `docs/companion/ide-integration.md` 第 4 节) 要求的最低版本为 `autojs6-companion` 1.2.0 (`plugins --json`, `--events`, 标准输入 `cancel`).
