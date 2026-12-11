# AGENTS.md — WebSurf 仓库作业指南

> 本文件是 agent 进入仓库的**入口文档**，规则以本文为准。
>
> - **2026-10-18 起取消旧强制流程**：无看板、无 claim / close-round、无记忆库同步门禁、无 docflow（旧档案可查阅 `git show fec9810`）。**当前唯一的机械钩子是 D-124 的 pre-commit 检查**（见 §7-0）。
> - 核心工程要求不变：**构建与测试要过，结论要有证据，提交信息要能独立读懂。**

## 0. 开工速览

按顺序做四件事，其余按需查对应章节：

1. 首次克隆在**仓库根**执行一次 `npm ci`（npm workspaces 一次装齐三端与共享层依赖）；再读 §2 的构建命令与 §4.5 的 Windows / PowerShell 作业底线（原项目级环境陷阱 skill 已并入 §4.5，不再单独加载）。
2. `git status --short -uall` 与 `npm run dev:check`：确认无他方在途改动，并检查三端产物与端口状态；产物里的 `RENDER_REV` 是「打包本地时间 + 短哈希」，一眼可判断浏览器是否还在跑旧包（见 §2.1）。
3. 改动后跑 §2 对应档位 `npm run verify:arch|gates|fast|rust|ts|full`（避开 PowerShell 5.1 无 `&&` 的坑），按 §4 取证据。
4. 按 §7 提交；AMH 记忆接入当前搁置（见 §3）。

四条红线（违反会破坏他方工作或得出错误结论）：

- **工作线是 `dev`**（owner 2026-10-27 重建自 `main`）。`main` 保留为发布/对照线：**不往 `main` 提交**（owner 明确要求时除外，已由 D-124 机械拦截）。**agent 不自行推送**，推送由 owner 发起。
- **禁止**读取不存在的 `progress/`、`documents/`、`docflow.json`（已移除）。
- **禁止**恢复旧的独立 agentmemory / mcp-hub 路线（见 §3.0）。
- **禁止**用 `git checkout -- <文件>` 清理工作区（会抹掉未提交成果）。

## 1. 仓库地图

| 位置 | 内容 |
|---|---|
| `apps/debug`、`apps/game`、`apps/viewer` | 三端工程；共用仓库根 npm workspaces（根 `package.json` 的 `workspaces: ["apps/*"]`，依赖与 `package-lock.json` 统一在根，三端 `package.json` 只留 scripts/元数据），Rust 侧是仓库根**唯一** Cargo workspace 的成员（`apps/<app>/crates/wasm` 薄导出壳），共用根 `Cargo.toml` / `Cargo.lock` / `target/`（D-133 收口）。物理与渲染：三端统一主线程单权威物理 + 主线程直通低延迟渲染（`RenderSession` + `FramePacer`，`apps/game` 原 `OffscreenCanvas` Render Worker 保留为 `__vbspRenderWorkerOn` 可选路径；`apps/<app>/src/worker/main.ts` 仅作短生命周期 BSP Loader Worker） |
| `src/phys` | 共享物理内核（Rust，`websurf-phys`） |
| `src/wasm-core` | BSP / 模型 / 材质 / GLB 导出的共享核心（Rust，`websurf-wasm-core`） |
| `src/wasm-bindings` | 三端共享的 `#[wasm_bindgen]` 绑定与 feature 分层（Rust，`websurf-wasm-bindings`） |
| `src/ts-shared`、`src/renderer-shared` | 共享 TS 与渲染层；根 `package.json` 承载 `three@0.187.0` 单实例（`@types/three` 同版）；`tsconfig.base.json` 为三端 TS 基座。共享内核：`renderer-shared/worker/render-worker-core.ts`、`renderer-shared/render/frame-probe.ts`、`ts-shared/app/{dom-helpers,map-reload,renderer-main-base}.ts`、`ts-shared/gameplay/savepoint.ts`、`ts-shared/input/{keyboard,keymap}.ts`、`ts-shared/world/{collision-types,scene-data}.ts` |
| `src/replay/` | 录像回放共享层：`.replay` 解析、帧数据与回放支持（`src/replay/support/` 为支撑工具） |
| `src/debug-tools/` | 三端共享调试工具层（调试面板与检查器的共享实现） |
| `src/enhance/` | 三端共享增强层（各端 `enhance/` 插件上提后的单源实现） |
| `src/materials`、`src/web` | 材质包与共享 web 资产 |
| `src/scripts` | 统一分层验证器 `verify.mjs`（L1 静态架构/契约 → L2 逻辑单测 → L3 类型/打包 → L4 Rust/WASM）、架构门禁 `check-architecture.mjs`、静态服务 `serve.mjs`、控制台循环启动器 `console-run.mjs`、开发链 `dev-preflight`/`dev-port`、构建/资产脚本（`copy-wasm-pkg.mjs` 等）、`check-*.mjs`/`test-ts-shared.mjs` 门禁、`precheck-staged.mjs`、`agent-*` |
| `src/scripts/tools/` | 手工辅助脚本（`audit-missing` / `build-textures-mtz` / `capture-live` / `capture-render` / `capture-strip` / `gen-water-dudv` / `vtf-frames-to-ts.py` 等，含兼容旧脚本的 `serve.py`），不参与构建与门禁 |
| `skills/` | `websurf-handoff`（多卡/跨模型接力规范，按需读）；Windows 作业底线已并入本文 §4.5 |
| `.githooks/`、`.github/workflows/` | D-124 `pre-commit` 钩子；`ci-gates.yml` 与 `deploy-pages.yml` |
| `test/`、`TODO.md`、`OWNER.md`、`.tmp/` | 本地夹具（`maps/`/`replay/`）、可选未结清单、待拍板决定与过程文档（均为 gitignore） |

## 2. 构建与验证

### 2.1 一键验证与 Node 侧命令

仓库根提供跨 Shell 分层验证器 `src/scripts/verify.mjs`（L1 静态架构/契约 → L2 逻辑单测 → L3 类型/打包 → L4 Rust/WASM；红灯即停，避免 PowerShell 5.1 无 `&&` 的误操作，并自动适配 `.wasm-pack-cache` 与 Rust `msvc` 工具链）：

```bash
# 仓库根：安装 / 验证 / 开发自检
npm ci                         # 一次装齐 npm workspaces：三端 + 共享层 three@0.187.0 单实例 + 根工具链
npm run verify:arch            # L1 静态架构与契约门禁（全并行，<1s；含 check-architecture）
npm run verify:gates           # L1 + L2：全部门禁 + TS 共享内核单测
npm run verify:fast            # L1 + L2 + 三端 typecheck
npm run verify:ts              # 三端 build:ts（含 worker.js）+ L1 + L2 + 共享产物指纹
npm run verify:rust            # websurf-phys + websurf-wasm-core 宿主机单测（Windows 自动切 msvc）
npm run verify:full            # rust + 三端 build:wasm + check:api + ts + L1/L2 + 锁/导出/GLB 门禁
npm run dev:check              # 三端产物完整性 / mtime 过期 STALE 提醒 / 端口自检
# 说明：node src/scripts/verify.mjs <arch|gates|fast|ts|rust|full> [--list] [--skip-wasm] [--continue] [--serial]
# typecheck 用根 node_modules/.bin/tsc；wasm 产物先落 .tmp/wasm-out/<app>，再由 copy-wasm-pkg.mjs 拷入 apps/<app>/pkg 与 web（sha256 回读校验）

# 三端（在 apps/<app> 下执行；依赖统一解析到根 node_modules，不要在 app 内再 npm ci）
npm run build:wasm             # wasm-pack → .tmp/wasm-out/<app> → copy-wasm-pkg.mjs 拷到 pkg/ 与 web/
npm run typecheck              # TS 类型检查
npm run build:ts               # typecheck + esbuild（app.js + worker.js；game 另有 render-worker.js）
npm run build:app              # 只编 web/app.js；prebuild:app 钩子会自动先重建 worker
npm run build:dist             # 打包 dist/（single 或 --multi）
npm run dev                    # 起本地服务（Node serve.mjs；debug 8080 / game 8090 / viewer 8100）
```

> **release wasm 需要 Binaryen `wasm-opt`**（四个 `Cargo.toml` 均为 `wasm-opt = ["-Os", "--enable-bulk-memory", "--enable-nontrapping-float-to-int", "--enable-sign-ext", "--enable-mutable-globals"]`，体积约 −22%）：把 `bin/wasm-opt[.exe]` 放在 `.wasm-pack-cache/binaryen-version_133/` 下，或加入 `PATH`；`verify.mjs` 会递归查找并自动前置（找不到时构建前直接报错并给出放置路径）。

> 静态服务是 `src/scripts/serve.mjs`（Node，不依赖系统 Python）；`src/scripts/tools/serve.py` 只为旧脚本兼容。打包模板 `dist/serve.mjs` 同样带 COOP/COEP 响应头。

> **多 bundle 注意**：`web/app.js`（主线程）与 `web/worker.js`（BSP Loader Worker）分开打包；`apps/game` 另有 `web/render-worker.js`（`apps/game/src/worker/render-worker.ts` 只是 ≤40 行薄入口，核心在 `src/renderer-shared/worker/render-worker-core.ts`，供可选 Render Worker 路径使用）。`build:app` 会经 `prebuild:app` 自动先重编 worker；若手工跳过钩子只编 app，浏览器会静默跑旧 worker。三端均已收口为主线程单权威物理（D-136 退役共享层旧双线 `src/ts-shared/auth/*`）。

> **构建版本 `RENDER_REV`**：三端 `web/app.js`、`apps/game/web/render-worker.js` 与 `dist/` 打包都会注入 `RENDER_REV` / `__WEBSURF_BUILD_REV__`（`src/scripts/lib/build-rev.mjs`）。格式为打包本地时间 ISO 8601 + 时区偏移，再接 `-` 与短哈希（git 默认缩写，如 `c6998fa9`；UTC 用 `Z`，本机 `+08:00`），例如 `2026-12-10T03:30:12+08:00-c6998fa9`；工作树有未提交改动时再追加 `-dirty-6hex`（如 `2026-12-10T03:30:12+08:00-c6998fa9-dirty-a1082e`）。debug/game/viewer 的 `REV` 按钮显示该串并可点击复制，用来一眼判断浏览器是否还在跑旧包；`check-shared-artifacts` 会先归一化该 rev token 再做跨端共享模块文本比对。

### 2.2 Rust 侧

```bash
cargo check -p websurf-phys
cargo test -p websurf-phys
# Windows 默认 gnu 工具链缺 dlltool.exe；宿主机跑 wasm-core 单测必须切 msvc 工具链（或直接 npm run verify:rust）：
cargo +stable-x86_64-pc-windows-msvc test -p websurf-wasm-core
```

> **禁止**为了在 `gnu` 下强行通过而修改 `~/.cargo/registry` 里的 crate 源码（例如 `windows-sys` / `windows-link`）。
>
> `websurf-phys` 的调试专用导出由 `phys-debug` feature 门控（D-134a：12 个 `debug_*` / `set_state_ex` / `state_full_json` 等只在带该 feature 时编入；`debug_line_trace` 无条件保留，三端契约仍在）。`src/wasm-bindings` 的 `debug-tools` feature 会启用 `websurf-phys?/phys-debug`，因此 `verify:rust` / CI 对 `websurf-wasm-core` 跑两遍：默认与 `--features phys-debug`。
>
> 碰撞世界载荷有两种编码（D-135）：JSON 两件套与 WSBW 二进制块（`src/phys/world_bin.rs`，magic `WSBW` / version 1）。二进制解析失败要显式退回 JSON（worker 侧已有回退并打日志），`world-builder.ts` 的 `colliderEncoding` 保持「成对不变量」；协议版本见下条 `WORKER_PROTOCOL`。

> 仓库只有一个 Cargo workspace（根 `Cargo.toml`，6 个成员：`websurf-phys` / `websurf-wasm-core` / `websurf-wasm-bindings` / `websurf-debug-wasm` / `websurf-game-wasm` / `websurf-viewer-wasm`，D-133 收口）：`cargo` 一律在仓库根跑、用 `-p <包名>` 选成员，仓库只有根 `Cargo.lock` 与根 `target/`；三端 wasm 仍由 `apps/<app>` 的 `npm run build:wasm` 触发（wasm-pack 在成员目录内只编该成员，产物名由 `--out-name` 固定）。

> 根 `Cargo.toml` 的 profile：`[profile.dev] debug = 0`（宿主机单测编译更快）；`[profile.release]` 为 `opt-level = 3` + `lto = true` + `codegen-units = 1` + `panic = "abort"` + `strip = "symbols"`。

### 2.3 架构与渲染归属（三端不得重写共享实现）

- 架构门禁：`node src/scripts/check-architecture.mjs`（已包含在 L1 / `verify:arch`，`npm run check:arch` 可单跑）——`src/` 层禁止 import `apps/`、`apps/*/src` 禁止纯转发壳、debug `web/index.html` 的交互控件 id 必须被 TS 引用、5 个共享内核文件必须存在、`apps/game/src/worker/render-worker.ts` ≤ 40 行。
- 三端公共渲染装配全部在 `src/renderer-shared/scene/render-session.ts`，`apps/*/src` 不得复制渲染步骤或物理副作用。
- 静态门禁：`node src/scripts/check-render-parity.mjs`（已包含在 `verify:fast`）。
- 三端视觉线契约：`node src/scripts/check-visual-loop.mjs`（已包含在 `verify:fast` / `test:ts`）——
  `feedInput` / `mousemove` 只准入队，视角增量必须由计算步（game/debug `stepVisual`）或渲染帧
  （viewer `FlyCam.update`）消费；输入回调直接写相机位姿/视角即红灯。

### 2.4 CI

CI 跑 `.github/workflows/ci-gates.yml`：在仓库根执行一次 `npm ci`（npm workspaces 一次装齐三端与共享层，不再有 apps 内安装），然后按 `src/scripts/verify.mjs` 的 L1–L4 分层跑门禁——Rust 侧 `websurf-phys` / `websurf-wasm-core` 宿主机单测（`--features phys-debug` 再跑一遍）、三端 typecheck 与 `build:ts`、L1 静态架构与契约（`check-architecture.mjs`、render-parity、visual-loop、shader-anchors、config-sync、entity-cycles、lock-consistency、viewer wasm 源码契约）、L2 逻辑单测（`test-ts-shared`、entity-io、start-solid）、三端 wasm 构建 + `check:api` + 共享产物指纹、GLB 一致性（无夹具时 SKIP）、debug/game 各一份 wasm+TS 构建冒烟；wasm 构建前安装 Binaryen `version_133`（缓存 + 下载 tar 到 `~/binaryen`）。触发条件不变：只随 push `main` 与 PR 跑（推 `dev` 不触发、纯 `*.md` 改动不触发）。

> Pages 部署会给根入口与三端 app 页注入 `websurf-deploy-id`（`r<run>-<sha7>`），并在根目录、`debug/`、`game/`、`viewer/` 各写一份 `version.json`。三端 app 入口统一调用 `src/ts-shared/app/deploy-freshness.ts`：检测到新部署就弹层，默认 10s 后强制刷新（`_ws_refresh` 绕 HTML 缓存）；刷新后仍是旧页则改为提示手动强刷，避免循环。本地构建占位符下自动 no-op。

**提交前**至少跑与改动对应档位的 `npm run verify:*`；**没跑成功的项要在提交信息里写清楚**。

## 3. 项目记忆（AMH gateway — 当前搁置，规则保留）

### 3.0 现状（2026-11-21 复核）

- DSH profile 未装 native MCP，只能走**通道 A（项目 client）**：`client.mjs` 有 9 条命令（`brief` / `handoff` / `sessions` / `recall` / `search` / `save` / `tools` / `call`（支持 `--args-file`）/ `delete`），能访问 gateway 暴露的 native 工具（实例 20 实测约 48 个，以 `client.mjs tools` 为准）；但模型看不到原生工具列表，skill 不能直调，只能按 skill 顶部提示走 `client.mjs call`。要走 B 需要 profile entry + token + 重启（B 不采用，见 §3.2）。
- **旧的独立 agentmemory / mcp-hub 路线已卸载：不要恢复。** 当前 AMH gateway 的 backend 是 agentmemory（0.9.30），只经 gateway 访问；**不要直连 `:3111` 或实例 REST**。
- AMH gateway 是项目记忆的唯一入口；细则以 `.dsh/skills/amh-memory/SKILL.md` 为准，但其中「brief/handoff 失败就停」的旧约定由 §3.1 覆盖：gateway 不可用落 `.dsh/amh-outbox`，不阻塞。
- 项目契约 `.amh/config.json`（`hub` / `binding` / `project`，本地文件，不写进仓库）。
- **新克隆的仓库里没有 `.amh/` / `.dsh/`**：`brief` 会显示 `gateway=DOWN` 并给出提示，`save` / `handoff` 自动落 `.dsh/amh-outbox/`（exit 0），不影响改代码与提交；要接记忆再按本机流程配一次 binding。工作流骨架（AGENTS / skills / `.githooks` / scripts）在仓库里，拉下来执行 `npm run hooks:install` 即可。
- 旧的 `amh-cli` / 7 工具 / marker / verify / counts 路线已删除；**`brief` 仍可用**。
- **本机 AMH 全栈当前停用**（2026-11-21 复核：client 依赖目录缺 `node_modules`、hub `:5598` 未监听、实例 20/21 `state=stopped`）。规则不变：不自行 start/stop、不装依赖；写操作落 outbox，提交写 `AMH: down`。恢复由 owner 执行：装 agentmemory 依赖 → `amh 21 -NoOllama` → 验 `gateway/livez` → `doctor` / `brief` → 人工过一遍 outbox 后 `flush`。

### 3.1 三条命令（弱 agent 也能走通）

脚本：`src/scripts/agent-memory.mjs`。根目录也提供 `npm run agent:brief` / `agent:save` / `agent:handoff` / `agent:flush`。

| 时机 | 命令 | 说明 |
|---|---|---|
| 开工 | `node src/scripts/agent-memory.mjs brief` | 只打印 gateway 状态、HEAD/干净度、最近 3 天窗口内的 handoff（每 task 取最新、最多 3 条）、最近 5 条写入、outbox 数；`--days N` 可调窗口 |
| 过程中 | `node src/scripts/agent-memory.mjs save --content "..." --type fact --concepts "area,topic" --files "src/file.ts"` | 决定 / 非显然修复落一条 |
| 收尾 | `node src/scripts/agent-memory.mjs handoff --task T-650 --status "partial" --content "..." --next "..." --files "a.ts,b.ts"` | content 必填；task/status/next 缺省会填占位值（尽量自己写清楚） |
| gateway 恢复后 | `node src/scripts/agent-memory.mjs flush`；`node src/scripts/agent-memory.mjs doctor` | 补写离线记录 / 体检；`flush` 有条目失败时 exit 1（失败条目保留在 outbox），全部成功才 exit 0 |

另：根目录 `npm run agent:audit` = `agent-audit.mjs`，只读 `git log` 统计最近 50 笔的 AMH 尾注率与「无行为变化」占比。

使用规则：

1. **不要一次读 20 条旧 handoff**：`brief` 只给最近 3 天窗口内（每 task 最新、最多 3 条）；更早的用 `recall "<关键词>"` 按需查。旧 handoff 可能已被后续提交覆盖，必须回 `git` / 代码复核。
2. **gateway 不可用不阻塞**：`save` / `handoff` 自动把内容写到 `.dsh/amh-outbox/*.json`（gitignore），agent 继续改代码；提交信息写 `AMH: down`，gateway 恢复后 `flush`。**不要自己 start/stop AMH**。
3. **brief 失败也不阻塞**：用 `git log/status` + 代码继续，不要停在原地。
4. `--app` 默认 `dsh`；不知道应用名就用默认。**不要猜别的 token，也不要建 `amh` profile。**
5. 直接调 client 仍可用（命令见 `node gateway/bin/client.mjs help`，含 `tools` / `delete`），但推荐 wrapper：它处理 JSON 形状、outbox、摘要和失败回退。

### 3.2 通道与身份

| 通道 | 能力 | 代价 | 结论 |
|---|---|---|---|
| A. 项目 client | `client.mjs` 9 条命令（`brief` / `handoff` / `sessions` / `recall` / `search` / `save` / `tools` / `call` / `delete`）；`call` 可访问全部 native 工具 | 模型看不到原生工具列表；每个 agent 需自己的 token 才有独立身份 | **正式路线** |
| B. native MCP | 模型直接看到 native 工具 | 需要 profile entry + token + 重启；DSH 加 `web` 会污染所有项目 | **不采用** |

- **禁止**新建 `amh` profile。
- 同一项目、同一笔写入只走一条，**不双写**。
- `binding` 定项目；`--app` / token 定 agentId。多 agent 的 action / lease / signal 必须各自 token；没有 lease 时互斥由人 / DSH 负责，**不要自己造 gate**。
- 交接格式（wrapper 已按 client 格式写，手动调用时注意）：concepts 含 `task:<id>,handoff`；content 以 `HANDOFF <task>:` 开头。
- `TODO.md` / `OWNER.md` 仍是可选任务 / 决定文件；AMH 不是状态表；`D-###` 正文以 OWNER 为准。

### 3.3 提交尾注（**必须**，文档级；不挂 commit-msg 钩子 —— D-125 2026-10-27）

代码 / 脚本改动提交时，末行**必须**带三选一（漏了不阻塞提交，但视为流程缺陷，review 时补）：

```
AMH: <memory-id>     # wrapper save/handoff 返回的 id
AMH: none            # 明确判定这次改动无需记录
AMH: down            # gateway 不可用（正文说明）
```

- **不挂 commit-msg 钩子**：尾注是**文档级必须**，不是机械门禁。缺尾注不阻塞提交；**不要**为了「守规矩」去加一个会卡住别的 agent 的钩子。
- 纯文档 / 数据、`.dsh/` `.amh/` `.tmp/` 等忽略目录不强制。
- `flush` 只打印 ok/fail 计数、不回传 memory-id；`AMH: <id>` 的 id 来自恢复后 `save` / `handoff` 的输出。
- 如果将来有人装了钩子：**不要**用 `--no-verify` 逃；先修流程。`AMH: none` 是合法决定，不是失败。

### 3.4 工具与已知坑

| # | 事实 / 坑 | 规则 |
|---|---|---|
| 1 | `.dsh/skills` 是指向 AMH `gateway/skills` 的目录 junction，不是副本（新机器没有） | 不要手工复制一套 |
| 2 | gateway 路径读 `.amh/gateway.path`；`AMH_CLIENT` 可覆盖 client 路径、`AMH_GATEWAY` 可覆盖 gateway 路径 | 路径问题先查这三处 |
| 3 | `.amh/config.json` 有 hub/binding/project 和本地 token | 不要把 token 写进仓库 / 公开面 |
| 4 | 原生工具面约 48 个（实例 20 实测；以 `client.mjs tools` 为准），不是旧 7 个；gateway 只挡 6 个结构性跨边界工具 | — |
| 5 | `client.mjs save --concepts "a,b"` 传字符串；`--files` 正常 | 旧 `call memory_save --args-file` 只作兜底 |
| 6 | `brief` 仍可用（旧 AGENTS 写「已删除」是错的） | — |
| 7 | `sessions` 往往只有旧 capture | 别把它当当前会话列表 |
| 8 | `brief.handoffs` 不过滤状态，会混入新旧 handoff | wrapper 取最近 3 天窗口内、每 task 最新、最多 3 条，仍要按时间 / HEAD 判断 |
| 9 | — | 不装 native MCP、不新建 `amh` profile；不自己加第二入口、不自己发 token |
| 10 | — | 不写 secrets、原始对话、临时日志 |

## 4. 取证据的规矩

| # | 必须 | 禁止 |
|---|---|---|
| 1 | 代码语义从**实现、调用点、测试**取 | 把现有注释 / 旧文档当事实来源（只能当线索） |
| 2 | 定不了位的结论标 `[待确认]`，并说明缺什么 | 用「应该 / 可能 / 大概」补结论 |
| 3 | 判「某物是否还在」用**全工作区索引**（含未跟踪）；`dist/`、`pkg/`、`test/maps/` 等是生成物 / 本地物 | 用 `git grep` 的 0 命中下结论 |
| 4 | 公开面（README / AGENTS / 源码注释）不写本机绝对路径；本地路径放 `.amh/`、`.dsh/` 或环境变量 | — |
| 5 | 改 `.cmd` / `.bat` / `.ps1` 保持 **CRLF + 纯 ASCII**，并实跑一次（D-124 起由 pre-commit 机械检查） | — |
| 6 | 渲染 / 物理改动先做基线 A/B，一次只动一个变量 | — |
| 7 | 验证 wasm 产物真的被使用（字节数 / 哈希 / `dev:check` 无 `STALE`） | 只看「注入成功」 |

### 4.5 Windows / PowerShell 作业陷阱（原项目级 Windows 环境陷阱 skill，2026-12-10 并入）

本机作业底线，开工前过一遍；原 skill 的细则文件已删除，事实回源码、构建脚本与命令输出。

1. **长输出先落盘、再断言规模、最后判读**：命令输出可能被静默截断成尾部；大输出先写到 `.tmp/*.log` 或交给 Node 脚本，核对总数 / 行数后再读内容。
2. **判「某物是否还在」走全工作区索引（含未跟踪）**：`git grep` / `git ls-files` 只覆盖已跟踪文件，0 命中不等于已删除；`dist/`、`pkg/`、`web/app.js`、`web/worker.js`、`test/maps/`、`.tmp/` 等生成物与本地物照常存在。
3. **路径匹配锚定目录、长后缀优先**：按 basename 的正则短后缀会抢匹配（`js` 先吃掉 `json`）；写完整相对路径，或按 `d\.ts|json|mts|mjs|cjs|ts|js|rs|md|cmd` 的长后缀优先匹配。
4. **跨 shell 统一跑 `npm run verify:*` / Node 脚本**：PowerShell 5.1 没有 `&&`，用 `;` 串联会掩盖红灯；手写串联时逐条检查 `$LASTEXITCODE`。写文本用编辑工具或 Node `utf8`（pwsh 的 `>` / `Set-Content` 易写 UTF-16 / BOM）；改 `.cmd` / `.bat` / `.ps1` 保持 CRLF + 纯 ASCII 并实跑一次。
5. **Windows 默认 `gnu` 工具链缺 `dlltool.exe`，离线 wasm 工具链走本地缓存**：`websurf-wasm-core` 宿主机单测用 `cargo +stable-x86_64-pc-windows-msvc`（`npm run verify:rust` 自动切）；离线 `wasm-pack` / Binaryen `wasm-opt` 放 `.wasm-pack-cache/`（`wasm-bindgen-*`、`binaryen-version_133/`）或加进 `PATH`，`verify.mjs` 会自动前置。
6. **提交只动自己的文件**：`git status --short -uall` 后只 `git add -- <自己改的文件>`，别人在途改动原样保留；索引 LF / 工作树 CRLF，不要顺手统一行尾。
7. **回退自己的改动走编辑工具或备份**：逐处反向修改或从 `.tmp` 备份恢复，不用 `git checkout --` 抹掉整个工作区（会连别人的未提交成果一起清掉）。
8. **门禁红灯先修真实问题**：钩子失败按提示修代码 / 文件，确知无害时才用 `PRECHECK_BYPASS=1` 并在提交信息写明原因；不用 `--no-verify` 绕过 D-124 的 pre-commit。

## 5. 未结工作与待拍板

这两个文件**只在本机**（`.gitignore` 里），不入库——它们记录的是本项目的未结状态，属于「记忆」，不属于工作流骨架。

| 文件 | 用途 | 规则 |
|---|---|---|
| `TODO.md` | 可选的未结清单 | 直接增删；不同步任何台账；没有 ID 格式要求；拉下仓库时没有就自己建 |
| `OWNER.md` | 需要 owner 拍板的决定 | 只有「不可逆 / 改范围 / 改语义」才登记；能按现有约定做的直接做 |

## 6. 技能书

- Windows / PowerShell 作业底线已并入本文 §4.5（原项目级环境陷阱 skill 于 2026-12-10 删除，不再单独维护）。
- [skills/websurf-handoff/SKILL.md](skills/websurf-handoff/SKILL.md)：多卡并发委派与高阶↔中阶跨模型接力规范（**批量任务按需读**，日常单卡小修跳过）。

## 7. 提交

提交前 checklist（按序执行）：

0. 首次克隆先在仓库根 `npm ci`（npm workspaces 一次装齐；不要进各 apps 再装），再执行 `npm run hooks:install`（D-124：`core.hooksPath=.githooks`）；它拦截 4 类机械问题——直接在 `main` 分支提交、staged 生成物/本地目录（`pkg/`、`dist/`、`web/*.wasm`、`web/app.js`、`web/worker.js`、`.wasm-pack-cache/`、`.tmp/`、`.dsh/`、`.amh/`）、文本源码/JSON/MD 的 UTF-8 BOM（`EF BB BF`），以及工作树 `.cmd/.bat/.ps1` 的 LF 行尾/非 ASCII。确知无害时用 `PRECHECK_BYPASS=1` 并在提交信息里写明原因。
1. 确认当前分支是 `dev`（`git branch --show-current`）；**不要在 `main` 上提交**——它是发布/对照线（§0 红线）。
2. `git status --short -uall`：只 `git add -- <files>` 自己改的文件；严禁 `git add .`/`-A`，别人的在途改动原样保留。
3. 跑对应档位的 `npm run verify:arch|gates|fast|rust|ts|full` 验绿后再提交，红灯即终止；PowerShell 5.1 不支持 `&&` 时勿用 `;` 掩盖错误。
4. 提交信息说清：**改了什么、为什么、怎么验证**；纯格式 / 注释改动写「无行为变化」。
5. 行尾：仓库 `core.autocrlf=true`，索引是 LF、工作树是 CRLF；**不要顺手统一**。
6. 多 agent 并行改代码与跨档次接力（细则见 [skills/websurf-handoff/SKILL.md](skills/websurf-handoff/SKILL.md)）：
   - 推荐 `git worktree add ../websurf-wt-<task> dev`（可共享 `CARGO_TARGET_DIR` 与 junction `node_modules` 省空间）；
   - 若共用主工作树分 lane 并行，必须满足**文件归属严格互斥**且**提交闸门串行**（工作区有他方导致的 `typecheck` 红灯时禁止提交）；
   - 多卡委派/跨模型交接时，在 `.tmp/<主题>/PROGRESS.md` 顶部填 `Closeout for Reviewer` 信封交接，严禁在方案书与进度表双写台账。

## 8. 约束变更留痕（元规则）

任何门禁 / 钩子 / 流程约束的**增、删、改**，必须同时：

1. 修改 AGENTS.md 对应章节（工具与文档不得漂移）；
2. 提交信息写明动机与影响；
3. 若反转既有决定（含本文条款），先在 OWNER.md 登记 `D-###` 并获 owner 回复。

禁止只改工具不改文档，或只删工具不留记录——2026-10-17 `a8eefc0` 引入的 commit-msg 钩子即因此无声消失。
