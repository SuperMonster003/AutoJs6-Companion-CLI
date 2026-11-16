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
