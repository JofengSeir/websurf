# WebSurf 仓库作业指南

本文件是仓库唯一工程规则入口。文档索引见 [docs/README.md](docs/README.md)，交付方式见 [docs/agent-workflow.md](docs/agent-workflow.md)。

> 用户最新指令优先。工程规则以本文件为准，历史文档、记忆和旧任务书只作线索。用户叫停立即停，明确禁止验证时不跑测试、构建、类型检查、审计或门禁。

## 0. 默认怎样推进

1. **先做当前最重要的行为。** 确认用户授权范围，看看时间、可用额度和磁盘。读直接相关的实现和调用点，让一条真实路径先可用。已有清单就沿用，小改无需另写计划、任务卡或逐步记账。
2. **主动沟通方向。** 有两种会改变手感、画面、兼容性或维护成本的合理方案时，尽早给推荐、依据和一个具体问题。长任务在首个可体验结果出来时主动让用户看，指出最值得反馈的差异。不等到全部做完才征求意见。普通实现细节自行定。
3. **范围内默认继续。** 用户说“继续”时按已接任务的优先级往下做。建议意见未回复可继续独立、可逆的部分。新增范围、高风险决策或不可逆操作先问，未获答复不动该部分。未指派项目、暂缓项和旧交接里的愿望不自动开工。
4. **检查与风险相称。** 小改用一个能说明结果的观察或定向检查，足够就停。高风险改动可以扩到直接受影响的模块，说明具体风险。整套门禁仅在用户明确要求时运行，详见第 2.1 节。不要因一处无关失败扩展任务。
5. **及时换路。** 同一路径两次无新证据，或 10–15 分钟仍无可见进展，立即说明已知事实与卡点，换一种更短的方法。涉及取舍时主动问。不要静默重试、补流程或堆未接入的实现。
6. **说明结果后接着做。** 报告用户能观察到的变化、尚未确认的边界和下一项。区分已改代码、已构建、已实测。只更新所涉待办，明确保留未完成项。

工作分支为 **`dev`**，用户另行指定除外。`main` 仅用于发布与对照，未经 owner 明确要求不得直接提交。**不自行 push**。保留已有工作树和暂存内容，禁止用 `git checkout -- <文件>` 丢弃用户改动。

### 质量重点（按影响排序，不是流程关卡）

- **P0**：Rust 物理/碰撞、BSP/实体/GLB 导出等价、WASM↔TS 契约与类型安全、三端构建及 CI/Pages 可用。
- **P1**：单权威 `RenderSession` / `PhysWorld`、视觉线入队、三端能力子集（`slim ⊆ debug`）与产物隔离、共享层零反向依赖、脚本/钩子一致。
- **P2**：运行期体验与性能，以浏览器实测或性能基线为前提，禁止静态猜改。
- **P3**：注释卫生、局部命名等只在本任务触及范围内顺手处理，不单开审查轮次。

复核默认不做；用户明确要求或大改/发版前，最多围绕本次 `git diff` 做一轮定向自查，发现问题就地修，不派生新任务、新 worktree 或长报告。

## 1. 仓库地图与分层架构

| 目录 | 职责 |
|---|---|
| `apps/{debug,game,viewer}` | 三端薄壳入口：`src/app.ts` 装配会话、`src/worker/main.ts` 分派任务、`crates/wasm` 导出本端 WASM、`web/` 放端专属页面与样式 |
| `src/ts-shared/app` | 三端共享应用底座：`feature-manifest.ts`（能力清单）、`feature-panels.ts`（声明式功能面板注册表）、`bsp-load-pipeline.ts`、`bsp-worker-handler.ts`、`play-session.ts`、`input-bridge-base.ts`、`renderer-main-base.ts`、`config-sync.ts`、`dom-helpers.ts`、`perf-diag.ts`、`control-prefs.ts` |
| `src/ts-shared/{gameplay,input,entity,phys,world,materials,wasm,dom,plugin}` | 玩法（练习/存点/回合/区域）、输入与改键、实体系统（`types.ts` 收口叶层类型与全局量）、物理接线、世界数据、材质回退、WASM 加载、通用 DOM 与生命周期及中性插件契约 |
| `src/renderer-shared` | 共享渲染引擎：`scene/`（`RenderSession`、场景装配、可见性、粒子、水体、光束）、`camera/`、`environment/`、`render/`、`shader/`、`config/`、`worker/` |
| `src/replay` | 观察者与录像回放（`demo/`、`observer/`、`compare/`、`support/`），仅 `debug` 与 `viewer` 共用 |
| `src/debug-tools` | 仅进 `debug` 的高内聚调试工具与子面板 |
| `src/phys`、`src/wasm-core`、`src/wasm-bindings` | Rust 玩家物理、BSP/模型/材质与 GLB 导出、按 feature 分层的 WASM 绑定 |
| `src/materials`、`src/web` | 材质包与共享 Web 静态资产 |
| `src/scripts` | L1/L2/L3 验证门禁、构建、本地服务与提交检查；手工辅助脚本在 `src/scripts/tools/` |
| `test/` | `entity-io/` 随仓库分发，`maps/` 与 `replay/` 夹具由本机提供，不入库 |
| `docs/` | tracked 白名单放索引、现行指引与少量历史设计；白名单以 `.gitignore` 与 [staged-rules.mjs](src/scripts/lib/staged-rules.mjs) 的 `DOCS_TRACKED_ALLOW` 为准 |

### 1.1 分层准入与防腐蚀红线

改代码前先定归属：共享能力落 `src/`，端专属胶水留 `apps/<app>/src/`。

| 层次 | 准入条件 | 禁止事项 |
|---|---|---|
| `src/ts-shared/` | 跨端复用的玩法、输入、实体、应用底座、配置与通用 DOM 工具 | 禁止反向引用 `apps/`；单端独用模块须在 `check-shared-artifacts.mjs` 的 `APP_ONLY_ALLOW` 登记 |
| `src/renderer-shared/` | 渲染管线核心与渲染配置/诊断探针 | 禁止把面板 UI 或一次性诊断继续塞进 `scene/render-session.ts` 等核心文件 |
| `src/replay/` | 观察者、录像解析、回放与比对逻辑 | 禁止被 `apps/game` 引入 |
| `src/debug-tools/` | 仅 `debug` 使用且高内聚的调试内核/面板 | 禁止被 `game`/`viewer` 引入；禁止反向引用 `apps/debug/` |
| `apps/<app>/src/` | 本端入口装配、差异配置与轻量 UI | 禁止端间互导、禁止纯 `export ... from` 转发空壳；`apps/game/src/` 与 `apps/viewer/src/` 受 `SLIM_APP_SHELL_FILES` 锁定 |

- **删减端能力子集铁律（`slim ⊆ debug`）**：凡向 `game`、`viewer` 或其他端开放的产品功能，必须先落 `src/`，并在 [feature-manifest.ts](src/ts-shared/app/feature-manifest.ts) 的 `FEATURE_REGISTRY` 与 `APP_FEATURES` 中向目标端和 `debug` 注册且真实挂载。
- **声明式功能面板优先**：共享面板控件统一在 [feature-panels.ts](src/ts-shared/app/feature-panels.ts) 的 `FEATURE_PANEL_REGISTRY` 声明，运行时经 `mountFeaturePanels(...)` 注入，禁止在 `game` 和 `debug` 手写两套 HTML 控件。
- **防巨石膨胀**：对 `entity-gameplay.ts`、`render-session.ts`、`particles.ts`、`observer/app.ts`、`demopanel.ts`、`collider-debug.ts`、`apps/debug/src/app.ts`、`apps/debug/src/renderer/renderer-main.ts` 等大文件，新增独立职责先拆高内聚子模块，再做薄装配。

## 2. 构建、功能归属与验证

### 2.1 如何选检查

先明确哪一个结果能判断改动有效。能直接看出结果的文字、文档和命名调整读回即可。功能修复优先复现原症状或运行对应的单项用例。修改后只复测失败点，已有结果仍有效就复用。用户要求零验证直推时跳过这些检查，注明未验证。

碰撞、回合重置、数据格式或跨端契约等高风险改动，可补直接受影响的调用方或模块检查。为看到新行为确需构建时只构建相关端。小改不默认执行 `verify:changed`，它会读取整个工作树，命中 Rust 可能升级为全量。不要用拆成多条命令的方式变相跑全套。

仓库根命令按需查阅。`verify:arch` 查架构，`verify:infra` 查基础设施，`verify:gates` 含共享 TS 与实体测试，`verify:ts` 含三端构建，`verify:rust` 含宿主物理与解析测试。这些是可选入口，不是执行顺序。用户明确要求整套门禁时使用 `npm run verify:full`。需要确认路由才看 `node src/scripts/verify.mjs <档位> --list` 或 [gates.mjs](src/scripts/lib/gates.mjs)。正常提交保留仓库钩子。

### 2.2 Rust 与 WASM

- 全仓共用根 [Cargo.toml](Cargo.toml)、`Cargo.lock` 与 `target/`。在根执行 `cargo` 并用 `-p` 选包；WASM 通过各端 `build:wasm` 构建（release 为 `opt-level = 2`，`wasm-opt` 为 `-Oz`）。
- 调试物理导出由 `websurf-phys/phys-debug` 控制，绑定层通过 `debug-tools` feature 启用；`debug_line_trace` 保持常规导出。
- [world-builder.ts](src/ts-shared/phys/world-builder.ts) 的 `colliderEncoding` 须保持 brush 与模型碰撞成对；WSBW 二进制块缺失或失败时整对回退 JSON（格式见 [world_bin.rs](src/phys/world_bin.rs)）。

### 2.3 三端功能归属

**新增功能默认先落 `src/` 并在 `debug` 接入，再按需开放给 `game` 或 `viewer`。**

| 需求域 | 主修改位置 | 在 `debug` 复现方式 |
|---|---|---|
| 共享操作与练习面板 | [feature-panels.ts](src/ts-shared/app/feature-panels.ts) 与对应 `src/ts-shared/gameplay/`、`src/ts-shared/input/` | 默认玩法模式或 `?mode=game`，核对 `data-feature-slot` 注入与交互 |
| 渲染设置面板 | [render-panel-spec.ts](src/renderer-shared/config/render-panel-spec.ts) 与 `render-prefs.ts` | 完整调试模式看全部规格，目标模拟模式核对可见子集 |
| 观察者与录像回放 | `src/replay/observer/` 与 `src/replay/timeline.ts` | `?mode=viewer` |
| 端内布局、皮肤与专属入口 | `apps/<app>/web/` 与 `apps/<app>/src/` 薄壳 | 直接打开目标端或 `debug` 对应模拟模式 |

[模式切换](src/ts-shared/app/profile.ts)仅在 `debug` 生效；模拟模式偏好与练习存点使用临时存储。

#### 运行时边界与门禁覆盖

- **物理与 Worker**：`game` 与 `debug` 玩法在主线程运行唯一 `PhysWorld`（`new PhysWorld(` 须保留在两端 `renderer-main.ts`）；`viewer` 与 `debug` 观察模式不运行玩家物理。BSP 解析流水线统一走 [bsp-load-pipeline.ts](src/ts-shared/app/bsp-load-pipeline.ts)，Worker 消息分派走 [bsp-worker-handler.ts](src/ts-shared/app/bsp-worker-handler.ts)。
- **渲染与可选 Render Worker**：公共场景装配走 [RenderSession](src/renderer-shared/scene/render-session.ts)；`game` 的 `apps/game/src/worker/render-worker.ts` 保持 ≤ 40 行薄入口；客户端代理在 `render-worker-client.ts`。
- **视觉循环不变量**：`feedInput` 与 `mousemove` 只入队，玩法由 `stepVisual` 消费、观察由 `FlyCam.update` 消费；输入回调禁止直接写相机位姿。
- **共享产物指纹**：`check-shared-artifacts.mjs` 校验 `game` 不含 `src/replay/`、`viewer` 不含玩家物理、`game`/`viewer` 不含 `src/debug-tools/`，并比对共享模块跨端构建一致性；新增单端模块登记 `APP_ONLY_ALLOW`。

### 2.4 CI 与部署

[CI Gates](.github/workflows/ci-gates.yml) 在 PR 与推送 `main` 时运行（纯 Markdown 与单独推送 `dev` 不自动触发）。Pages 部署与在线版本刷新见 [deploy-pages.yml](.github/workflows/deploy-pages.yml) 与 [deploy-freshness.ts](src/ts-shared/app/deploy-freshness.ts)。

## 3. 取证、注释与平台约定

### 3.1 取证原则

- 以当前源码、调用点和实际运行结果为准；旧计划、日志、记忆和子代理报告只是线索，不能推翻用户指令或当前实测。
- 只读完成本任务所需的最小范围；不默认通读历史 PLAN/PROGRESS/evidence 或全仓扫描。渲染/物理调优先基线 A/B、一次一个变量；浏览器验证前核对实际加载的 WASM 与产物新鲜度。
- 公开文档与源码注释禁止写入本机绝对路径。对外上传文档不展开 ZE 内容，未独立成端的功能只在 Debug 简述。
- 共享核心已包含运行时增强，三端只保留中性插件入口。Debug 路线按可达性展示，不人为限制条数。

### 3.2 注释卫生

源码注释只说明当前契约、非显然原因与影响面；历史演变留在 Git 与 `docs/`。允许：共享入口、协议字段/单位/前置条件、生成标记、`lint/ts-ignore`（附原因）与许可证头、`TODO` 当前可执行事项。禁止（`npm run check:comments` 拦截）：日期、任务/决定编号、任务面板或 `OWNER.md` 引用、commit 哈希、仓内行号、本机绝对路径、废弃旧实现与注释掉的代码。

### 3.3 Windows 与 PowerShell

- PowerShell 5.1 不支持 `&&`；手工多步执行逐条检查 `$LASTEXITCODE`。
- 写文件统一无 BOM UTF-8；`.cmd`、`.bat`、`.ps1` 保持 CRLF 与纯 ASCII。
- 长输出优先存 `.tmp/*.log` 或用 Node 过滤后再判读；不把全部日志塞回上下文。
- Windows 默认 GNU 工具链缺 `dlltool.exe` 时，宿主测试用 `cargo +stable-x86_64-pc-windows-msvc test -p websurf-wasm-core`，禁止修改 `~/.cargo/registry`。
- 离线 `wasm-bindgen`/`wasm-opt` 放 `.wasm-pack-cache/` 或加入 `PATH`；不重复下载安装。

## 4. 协作、提交与回退

- 默认单 Agent、单工作树。仅用户要求并行或独立任务确有明显收益时，最多使用两个实现助手，明确文件边界与停止条件。复用已有工作树和 `target`。主 Agent 负责整合与汇报，不派专职盘点、规划或复核角色。
- 交接沿用现有待办，写清已观察结果、剩余差距与下一处入口。必要时用一份不超过 30 行的本地状态文件。旧 PLAN、PROGRESS、evidence 按需查阅，不要求维护。
- 小步本地提交，逐文件 `git add -- <路径>`，遵循 `.githooks/pre-commit`。禁止 `git add .`、`git add -A` 和 `--no-verify`。提交说明写明原因、实际检查及未验证原因。不要带入他人改动。
- 需撤销历史提交时由用户决定 `git revert`。不自行 reset 或 rebase 已有历史。避免复制地图、大产物或重复构建，只清理自己生成且已确认路径的临时文件。

## 5. 卡点与反馈

出错先区分本次引入、既有问题和环境限制。本次引入的直接修，无关问题简报后回到目标。发现方向不可行、时间或资源不足立即说明影响并给可行选择。已经验证的部分可以先交付，未完成部分保留，不以补测试、写报告或清空待办替代交付。
