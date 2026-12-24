# WebSurf 仓库作业指南

本文件是面向 agent 的唯一工程规则入口。[README](README.md) 说明三端用途与启动方式，[贡献指南](CONTRIBUTING.md) 提供复现步骤与构建排查；[文档索引](docs/README.md) 只列入库指引，其余未白名单 `docs/` 内容仅作本机参考。多 Agent 派单与交接模板见 [docs/agent-workflow.md](docs/agent-workflow.md)。
根本原则为 Shift Left 原则，每当我纠正你的错误或你主动发现问题时，不要仅仅修复当前问题，还要分析错误产生的根本原因，将纠错机制前置到工作流程中，优先通过架构设计、数据结构和类型约束消除错误，其次通过自动化测试、静态检查和前置校验拦截错误，再考虑将经验沉淀至 AGENTS.md 或 Skill，在避免过度工程化的前提下，建立能够长期生效、重复执行且可验证的防错机制，尽可能避免同类错误再次发生。

## 0. 开工速览

1. 首次克隆在仓库根执行 `npm ci` 与 `npm run hooks:install`（依赖只在根安装）。
2. 动手前先执行 `git branch --show-current`、`git status --short -uall`、`npm run dev:check`，识别未提交改动、过期产物与端口占用。
3. 改动功能先对照 [§2.3 三端功能归属](#23-三端功能归属)：即使需求只提 `game` 或 `viewer`，也必须在 `debug` 可见、可操作、可复现。
4. 改动后按 §2 跑对应验证门禁，按 §4 规范提交。

工作分支为 **`dev`**；`main` 仅用于发布与对照，未经 owner 明确要求不得直接提交。**agent 不自行 `git push`**，禁止用 `git checkout -- <文件>` 丢弃工作区改动。

### 保障优先级（P0–P3）与停止规则

- **P0（发布与正确性底线）**：Rust 物理/碰撞、BSP/实体/GLB 导出等价、WASM↔TS 契约与类型安全、三端构建及 CI/Pages 流水线可用。
- **P1（架构边界防腐蚀）**：单权威 `RenderSession` / `PhysWorld` / 视觉线入队、三端能力子集（`slim ⊆ debug`）与产物隔离、共享层零反向依赖、脚本/钩子/门禁一致性。
- **P2（运行期体验与性能）**：高刷帧间隔、渲染观感、面板交互手感——**必须以浏览器实测或性能基线为前提，禁止静态猜改**。
- **P3（卫生与微调）**：注释卫生、局部命名与格式整理——**仅在本次触及文件内顺手处理，不阻断交付、不触发额外审查轮次**。

**有界审查流程**：先定级并明确完成判据 → 改动后默认跑 `npm run verify:changed`（跨层大改或发版前跑 `npm run verify:full`）→ 仅围绕本次 `git diff` 做最多 1 轮 P0/P1 定向自查，验证全绿即停止。涉及反转既有架构决定或放宽门禁时，先在本地 `OWNER.md` 留 1 条简短待决，不擅自弱化门禁。

## 1. 仓库地图与分层架构

| 目录 | 职责 |
|---|---|
| `apps/{debug,game,viewer}` | 三端薄壳入口：`src/app.ts` 装配会话、`src/worker/main.ts` 分派任务、`crates/wasm` 导出本端 WASM、`web/` 放端专属页面与样式 |
| `src/ts-shared/app` | 三端共享应用底座：`feature-manifest.ts`（能力清单）、`feature-panels.ts`（声明式功能面板注册表）、`bsp-load-pipeline.ts`、`bsp-worker-handler.ts`、`play-session.ts`、`input-bridge-base.ts`、`renderer-main-base.ts`、`config-sync.ts`、`dom-helpers.ts`、`perf-diag.ts`、`control-prefs.ts` |
| `src/ts-shared/{gameplay,input,entity,phys,world,materials,wasm,dom,plugin}` | 玩法（练习/存点/回合/区域）、输入与改键、实体系统（`types.ts` 收口叶层类型与全局量）、物理接线、世界数据、材质回退、WASM 加载、通用 DOM 与生命周期（`chat-overlay.ts`、`browser-lifecycle.ts`、`loading-overlay.ts`）及中性插件契约（当前三端不挂载插件） |
| `src/renderer-shared` | 共享渲染引擎：`scene/`（`RenderSession`、场景装配、可见性、粒子、水体、光束）、`camera/`、`environment/`、`render/`、`shader/`、`config/`（渲染偏好与设置面板规格）、`worker/`（`render-worker-core.ts` 与 `render-worker-client.ts`） |
| `src/replay` | 观察者与录像回放域（`demo/` 协议解析、`observer/` 观察界面、`compare/` 指标比对、`support/` 辅助），仅 `debug` 与 `viewer` 共用 |
| `src/debug-tools` | 仅进 `debug` 包的高内聚工具内核与子面板：`world/`、`physics/`、碰撞体/平面/交互调试、输入/轨迹/幽灵/飞行会话（`flight-session.ts`、`path-ghost-session.ts`）、物理与状态面板 |
| `src/phys`、`src/wasm-core`、`src/wasm-bindings` | Rust 玩家物理、BSP/模型/材质与 GLB 导出、按 feature 分层的 WASM 绑定 |
| `src/materials`、`src/web` | 材质包与共享 Web 静态资产 |
| `src/scripts` | L1/L2/L3 验证门禁、构建、本地服务与提交检查；`src/scripts/tools/` 放手工辅助脚本 |
| `test/` | `entity-io/` 随仓库分发，`maps/` 与 `replay/` 夹具由本机提供 |
| `docs/` | tracked 白名单放索引、现行指引与少量 `archived-design` 设计史；白名单以 `.gitignore` 与 [staged-rules.mjs](src/scripts/lib/staged-rules.mjs) 的 `DOCS_TRACKED_ALLOW` 为准，其余本机参考与历史材料保持 ignored |

### 1.1 分层准入与防腐蚀红线

改代码前先定归属：共享能力落 `src/`，端专属胶水留 `apps/<app>/src/`。

| 层次 | 准入条件 | 禁止事项 |
|---|---|---|
| `src/ts-shared/` | 跨端复用的玩法、输入、实体、应用底座、配置与通用 DOM 工具 | 禁止反向引用 `apps/`；单端独用模块须在 `check-shared-artifacts.mjs` 的 `APP_ONLY_ALLOW` 登记 |
| `src/renderer-shared/` | 渲染管线核心与渲染配置/诊断探针 | 禁止把面板 UI 或一次性诊断继续塞进 `scene/render-session.ts` 等核心渲染文件 |
| `src/replay/` | 观察者、录像解析、回放与比对逻辑 | 禁止被 `apps/game` 引入 |
| `src/debug-tools/` | 仅 `debug` 使用且高内聚的调试内核、世界/物理适配与完整子面板 | 禁止被 `game`/`viewer` 引入；禁止反向引用 `apps/debug/`（用结构类型接口解耦） |
| `apps/<app>/src/` | 本端入口装配、三端差异配置、端专属 DOM 绑定与轻量 UI 控制 | 禁止端间互导、禁止纯 `export ... from` 转发空壳；`apps/game/src/` 与 `apps/viewer/src/` 文件清单受 `SLIM_APP_SHELL_FILES` 锁定 |

- **删减端能力子集铁律（`slim ⊆ debug`）**：凡向 `game`、`viewer` 或未来删减端开放的产品功能，**必须先落在 `src/`**，并在 [feature-manifest.ts](src/ts-shared/app/feature-manifest.ts) 的 `FEATURE_REGISTRY` 与 `APP_FEATURES` 中同时向目标端和 `debug` 注册且真实挂载。
- **声明式功能面板优先**：共享面板控件统一在 [feature-panels.ts](src/ts-shared/app/feature-panels.ts) 的 `FEATURE_PANEL_REGISTRY` 声明（当前覆盖 `look`、`noclip`、`savepoint`、`practiceHud`、`keybinds`、`crosshair`、`optimize` 共 7 组），各端 HTML 只留空槽位 `<div data-feature-slot="..."></div>`，运行时经 `mountFeaturePanels(...)` 自动注入 DOM、皮肤类名与事件绑定，禁止在 `game` 和 `debug` 手写两套 HTML 控件。
- **防巨石膨胀纪律**：对已有大文件（`entity-gameplay.ts`、`render-session.ts`、`particles.ts`、`observer/app.ts`、`demopanel.ts`、`collider-debug.ts`、`apps/debug/src/app.ts`、`apps/debug/src/renderer/renderer-main.ts`）禁止继续无节制追加新职责；新增独立子功能时先拆出高内聚子模块，再在原入口做薄装配。

## 2. 构建、功能归属与验证

### 2.1 验证命令（在仓库根执行）

| 命令 | 覆盖范围 |
|---|---|
| `npm run verify:changed` | **推荐默认入口**：按 `git diff` 自动路由最小充分门禁（支持 `--list` / `--base <ref>` / `--skip-wasm`） |
| `npm run verify:arch` | L1 静态架构、能力清单、渲染一致性、视觉循环、配置同步与源码契约 |
| `npm run verify:infra` | L1 仓库基础设施、工作流、Markdown 文档链接/状态与注释卫生自检 |
| `npm run verify:gates` | L1 + L2 共享 TS 单测、实体 I/O 与 VScript 测试 |
| `npm run verify:fast` | L1 + L2 + 三端类型检查（`tsc --noEmit`） |
| `npm run verify:ts` | L1 + L2 + 三端 `build:ts` + 共享产物指纹（共 19 项门禁） |
| `npm run verify:rust` | `websurf-phys` 默认与 `phys-debug` 两轮 + `websurf-wasm-core` 宿主单测 |
| `npm run verify:full` | 全量门禁：L1 → Rust 单测 → 三端 WASM 构建与契约 → TS 构建 → L2 单测 → GLB 一致性 |
| `npm run check:comments` | 注释卫生门禁（规则见 §3.2） |

可用 `node src/scripts/verify.mjs <档位> --list` 查看具体步骤，实现见 [verify.mjs](src/scripts/verify.mjs) 与 [gates.mjs](src/scripts/lib/gates.mjs)。`npm run dev:check` 仅检查产物新鲜度与端口。

### 2.2 Rust 与 WASM

- 全仓共用根 [Cargo.toml](Cargo.toml)、`Cargo.lock` 与 `target/`。在根执行 `cargo` 并用 `-p` 选包；WASM 通过各端 `build:wasm` 构建（release 为 `opt-level = 2`，`wasm-opt` 为 `-Oz`）。
- 调试物理导出由 `websurf-phys/phys-debug` 控制，绑定层通过 `debug-tools` feature 启用；`debug_line_trace` 保持常规导出。
- [world-builder.ts](src/ts-shared/phys/world-builder.ts) 的 `colliderEncoding` 须保持 brush 与模型碰撞成对；WSBW 二进制块缺失或失败时整对回退 JSON（格式见 [world_bin.rs](src/phys/world_bin.rs)）。

### 2.3 三端功能归属

**新增功能默认先落 `src/` 并在 `debug` 接入，再按需开放给 `game` 或 `viewer`。**

| 需求域 | 主修改位置 | 在 `debug` 复现方式 |
|---|---|---|
| 共享操作与练习面板（视角、穿墙、存点、练习 HUD、改键、准星、性能开关、武器） | [feature-panels.ts](src/ts-shared/app/feature-panels.ts)（`FEATURE_PANEL_REGISTRY` + `mountFeaturePanels`）与对应 `src/ts-shared/gameplay/`、`src/ts-shared/input/` 内核 | 默认玩法模式或 `?mode=game`，核对对应 `data-feature-slot` 注入与交互 |
| 渲染设置面板 | [render-panel-spec.ts](src/renderer-shared/config/render-panel-spec.ts)（`PRODUCT_RENDER` 按端选用，`MANUAL_RENDER` 仅登记已有手写控件）与 `render-prefs.ts` | 完整调试模式看全部规格，目标模拟模式核对可见子集 |
| 观察者与录像回放 | `src/replay/observer/`（`startObserver`、`shell.html`、`styles.css`）与 `src/replay/timeline.ts` | `?mode=viewer`（展开调试工具可操作完整观察与回放项） |
| 端内布局、皮肤与专属入口 | `apps/<app>/web/` 与 `apps/<app>/src/` 薄壳 | 直接打开目标端或 `debug` 对应模拟模式 |

[模式切换](src/ts-shared/app/profile.ts)仅在 `debug` 生效；模拟模式偏好与练习存点使用临时存储。交付涉及新增开放项或偏好迁移时，须在说明中写明开放范围、旧档兼容与 `debug` 复现步骤。

#### 运行时边界与门禁覆盖

- **物理与 Worker**：`game` 与 `debug` 玩法在主线程运行唯一 `PhysWorld`（`new PhysWorld(` 须保留在两端 `renderer-main.ts` 以满足 `check-render-parity.mjs`）；`viewer` 与 `debug` 观察模式不运行玩家物理。BSP 解析流水线统一走 [bsp-load-pipeline.ts](src/ts-shared/app/bsp-load-pipeline.ts)，Worker 消息分派走 [bsp-worker-handler.ts](src/ts-shared/app/bsp-worker-handler.ts)。
- **渲染与可选 Render Worker**：公共场景装配走 [RenderSession](src/renderer-shared/scene/render-session.ts)；`game` 的 `apps/game/src/worker/render-worker.ts` 保持 ≤ 40 行薄入口（内核在 `src/renderer-shared/worker/render-worker-core.ts`，客户端代理在 `src/renderer-shared/worker/render-worker-client.ts`）。
- **视觉循环不变量**：`feedInput` 与 `mousemove` 只入队，玩法由 `stepVisual` 消费、观察由 `FlyCam.update` 消费（`check-visual-loop.mjs` 静态校验），输入回调禁止直接写相机位姿。
- **共享产物指纹（`check-shared-artifacts.mjs`）**：校验 `game` 不含 `src/replay/`、`viewer` 不含玩家物理、`game`/`viewer` 不含 `src/debug-tools/`，并比对共享模块跨端构建一致性。新增仅单端使用的 `src/ts-shared/` 或 `src/renderer-shared/` 模块须登记 `APP_ONLY_ALLOW`；因 esbuild 摇树产生的合理跨端差异须登记 `KNOWN_CONTENT_DIFF_ALLOW`（行数比 > 2× 同时登记 `LINE_COUNT_ALLOW`）。

### 2.4 CI 与部署

[CI Gates](.github/workflows/ci-gates.yml) 在 PR 与推送 `main` 时运行（纯 Markdown 改动与单独推送 `dev` 不自动触发）。Pages 部署与在线版本刷新见 [deploy-pages.yml](.github/workflows/deploy-pages.yml) 与 [deploy-freshness.ts](src/ts-shared/app/deploy-freshness.ts)。

## 3. 取证、注释与平台约定

### 3.1 取证原则

- 以源码实现、调用点和测试结果为准；注释与旧文档仅作线索。证据不足时明确标注 `[待确认]` 并说明缺失项。
- 渲染或物理调优先做基线 A/B，每次只改一个变量；浏览器验证前核对实际加载的 WASM 字节数/哈希与 `dev:check` 输出。
- 公开文档与源码注释禁止写入本机绝对路径。

### 3.2 注释卫生

源码注释只说明**当前契约、非显然原因与影响面**（做什么、为什么、牵动谁）；历史演变留在 Git 与 `docs/`。

- **允许**：共享入口、协议字段、物理/渲染不变量的用途、单位、前置条件与配对修改点；保留生成标记、lint/ts-ignore（附原因）与许可证头；`TODO` 只写当前可执行事项。
- **禁止**（`npm run check:comments` 静态拦截）：日期、任务/决定编号、任务面板或 `OWNER.md` 引用、commit 哈希、仓内行号、本机绝对路径、旧实现演变过程及注释掉的废弃代码。

### 3.3 Windows 与 PowerShell

- PowerShell 5.1 不支持 `&&`；优先使用 `npm run verify:*`，手工多步执行时逐条检查 `$LASTEXITCODE`。
- 写文件统一无 BOM UTF-8；`.cmd`、`.bat`、`.ps1` 保持 CRLF 与纯 ASCII，改后实跑验证。
- 长输出优先存 `.tmp/*.log` 或交给 Node 过滤后再判读。
- Windows 默认 GNU 工具链缺 `dlltool.exe` 时，宿主测试用 `cargo +stable-x86_64-pc-windows-msvc test -p websurf-wasm-core`（`verify:rust` 会自动识别 MSVC 工具链），禁止修改 `~/.cargo/registry`。
- 离线 `wasm-bindgen` / `wasm-opt` 可放 `.wasm-pack-cache/` 或加入 `PATH`。

## 4. 协作、决策与提交

- **本机进度与待拍板**：若本机存在 ignored 的 `progress/PROGRESS.md` 与主题卡，它们是动态进度与证据入口；`TODO.md` 只作未完成摘要（可选、完成即删），`OWNER.md` 只记不可逆或改变边界/门禁的决定（待决写方向、推荐与一句取舍，已决留一句结论）。这些文件均不入库，fresh clone 缺失时不阻塞开工。派单/状态/交接模板见 [docs/agent-workflow.md](docs/agent-workflow.md)；到达 owner 闸门时立即给出选项，未拍板不越过对应阶段。
- **并行协作**：推荐独立 worktree；共用工作树时文件归属必须互斥、提交串行，他人改动导致类型检查失败时禁止提交。
- **提交流程**：
  1. 确认已安装 [pre-commit](.githooks/pre-commit)（拦截 `main` 直推、生成物/本地目录、BOM 与脚本格式问题）。
  2. 确认当前分支为 `dev`，执行 `git status --short -uall`，仅用 `git add -- <自己改的文件>`（禁止 `git add .` / `-A`）。
  3. 提交前跑完 §2 对应 `npm run verify:*`（纯文档改动可选 `npm run verify:arch`），禁止 `--no-verify`；钩子失败先修真实问题，仅确知无害或 owner 明确要求提交 `main` 时允许 `PRECHECK_BYPASS=1` 并在提交信息写明原因。
  4. 提交信息说明改了什么、为什么、跑了哪些验证（纯格式/注释改动注明「无行为变化」）。
  5. **署名与 AI 协作者尾注**：提交者固定使用仓内配置的 owner 身份（`JofengSeir <128218448+JofengSeir@users.noreply.github.com>`），禁止改为占位名。**仅当本次提交由 Gemini / Google Antigravity 主导完成时**，在提交信息末尾附 `Co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>`；其他 agent 严禁复用该尾注，应使用自身已验证官方邮箱或 `Assisted-by: <工具/模型名>`（也可省略）。
- **变更门禁或流程**：增删、调整门禁或钩子规则时，同步更新本文件对应章节并在提交信息写明动机与影响；反转既有决定须先获 owner 确认。
