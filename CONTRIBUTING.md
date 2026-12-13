# 贡献指南

欢迎报告问题、改进文档、修复 bug、新增功能。安装与运行见 [README.md](README.md)。

## 1. 报告问题

用 `.github/ISSUE_TEMPLATE/` 的模板（Bug 报告 / 功能请求 / 其他）提交，并注明：

- **所属工程**：`apps/debug` / `apps/game` / `apps/viewer` / 共享层 `src/`；
- **运行模式**：默认主线程单权威（物理与渲染同帧同源）；`apps/game` 打开可选 Render Worker（`__vbspRenderWorkerOn`）时需要 SAB —— COOP/COEP 由 `src/scripts/serve.mjs` 注入（旧脚本 `serve.py` 等价），无隔离环境自动回退主线程；
- **复现步骤与环境**：浏览器版本、操作系统、所用地图/录像文件，必要时附 Node 与 Rust 版本。

## 2. 改代码

```bash
npm ci                 # 在仓库根执行一次：npm workspaces 装齐三端 + 共享层依赖（每次克隆一次即可）
cd apps/debug          # 或 apps/game、apps/viewer
npm run build          # build:wasm + typecheck + esbuild 打包 worker/app
```

- 日常开发在 `dev` 分支进行（`main` 为发布/对照线，禁止直接往 `main` 提交）。
- 仓库根提供跨 Shell 一键验证脚本（自动覆盖 `tsc` / TS 单测 / Rust 单测 / 三端契约与门禁）：
  - `npm run verify:arch`：L1 静态架构与契约门禁（含 `check-architecture`，源码层不得 import `apps/`）；
  - `npm run verify:gates`：L1 + L2 全部门禁 + TS 共享内核单测；
  - `npm run verify:fast`：L1 + L2 + 三端 typecheck；
  - `npm run verify:rust`：`websurf-phys` + `websurf-wasm-core` 宿主机单测（Windows 自动切 msvc）；
  - `npm run verify:ts`：三端 `build:ts` + L1/L2 + 共享产物指纹；
  - `npm run verify:full`：`rust` + 三端 `build:wasm` + `check:api` + `ts` + 锁/导出/GLB 一致性门禁。
- 提交前请阅读 [AGENTS.md](AGENTS.md)：分支与提交规则（§0/§7）、D-124 `pre-commit` 机械检查（`npm run hooks:install` 启用，拦截 `main` 提交 / 生成物 / UTF-8 BOM / `.cmd/.bat/.ps1` 行尾与非 ASCII）。
- 提交 PR 时请说明改动内容与验证结果，并按 [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) 勾选测试项。
