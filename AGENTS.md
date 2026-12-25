# WebSurf 仓库作业指南

本文件是仓库唯一工程规则入口。文档索引见 [docs/README.md](docs/README.md)，交付方式见 [docs/agent-workflow.md](docs/agent-workflow.md)。

> **权威顺序**：用户当前最新指令 > 本文件 > 其他仓库文档 > 本地计划、进度账、记忆、技能书、子代理报告。冲突时以用户当前指令为准；用户叫停或改为零验证直推时立即服从，不再按旧流程请示。

## 0. 最高工作原则

1. **以可用结果为唯一目标**：进度按用户可观察的行为、已切换的生产路径、可运行产物衡量；提交数、测试数、文档页数、证据数量、子代理数量都不是进度。
2. **直接行动，不先造流程**：不先写总任务书、多份计划、任务卡、长证据目录或复核报告。复杂任务用简短 todo 或一个不超过 30 行的本地状态文件即可；先做能交付的最小完整改动，再继续下一刀。
3. **默认单 Agent、单工作树、单线推进**：不要默认派子代理，不设规划/复盘/独立复核/只读盘点角色。只有用户明确要求并行，或存在互不重叠的独立大任务且并行确实缩短交付时，才可派少量实现助手（最多 2 个）；助手必须复用现有工作树/已有 worktree，不按卡新建 worktree 或独立 `target`，不写长报告。
4. **验证按风险和用户指令，不作为仪式**：不得把测试、构建、门禁、复核当作开工条件或进度表演；不得擅自组织成套验证。用户要求直接推进/禁止验证时，不运行任何测试、构建、typecheck、门禁或审计。常规任务只在改动附近做一次必要的最小检查；完整门禁仅在大改里程碑/交付前且确有必要时运行一次。测试与门禁是工具，不是目标。
5. **Git 是回退与隔离工具，不是拖延理由**：小步实现、正常提交；出问题先定位，必要时回退或修，不为“绝对安全”先铺地基、先扩契约、先写大量测试。只有用户明确要求或不可逆的数据操作才需要停下确认。
6. **成本和资源有预算**：开工先看时间、额度、磁盘；禁止重复构建、复制地图/大产物、为每张小卡建 worktree。共享现有 `target`；收工清理本次产生的临时文件；每 10–15 分钟没有用户可见进展就停止当前做法并报告调整。
7. **如实、尽早暴露问题**：只把已经验证可用的结果称为完成；只写代码未构建/未运行/有风险必须明说。发现方向走不通、额度/磁盘/时间不足，立即说清剩余与选项，不用写文档、加测试或扩流程来维持“有进展”的错觉。

工作分支为 **`dev`**（用户明确指定其他分支除外）；`main` 仅用于发布与对照，未经 owner 明确要求不得直接提交。**agent 不自行 `git push`**，不要用 `git checkout -- <文件>` 丢弃用户改动。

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

### 2.1 验证命令（在仓库根执行）

| 命令 | 覆盖范围 | 何时可用 |
|---|---|---|
| `npm run verify:changed` | 按 `git diff` 路由的最小门禁 | 需要检查改动且用户未禁止时；命中 Rust 可能路由 full，注意成本 |
| `npm run verify:arch` | L1 静态架构、能力清单、渲染一致性、配置同步与源码契约 | 改架构/共享边界后按需一次 |
| `npm run verify:infra` | L1 基础设施、工作流、文档链接/状态与注释卫生 | 改文档/工作流/门禁脚本时按需一次 |
| `npm run verify:gates` | L1 + L2 共享 TS 单测、实体 I/O 与 VScript 测试 | 改对应逻辑需检查时按需一次 |
| `npm run verify:ts` | L1 + L2 + 三端 `build:ts` + 共享产物指纹 | 交付涉及 TS 构建时按需 |
| `npm run verify:rust` | `websurf-phys` 默认/phys-debug 与 `websurf-wasm-core` 宿主单测 | 交付涉及 Rust 内核时按需 |
| `npm run verify:full` | 全量门禁：L1 → Rust → 三端 WASM → TS → L2 → GLB | 只在大改里程碑或交付前、且用户未禁止时跑一次 |
| `npm run check:comments` | 注释卫生 | 大量注释改动时按需 |

**使用原则**：命令是工具不是流程；禁止每步/每卡自动跑、禁止擅自扩大成套验证、禁止把日志或证据当交付。用户最新指令优先：用户要求直接推进或禁止验证时一个都不跑。可用 `node src/scripts/verify.mjs <档位> --list` 查看步骤，实现见 [verify.mjs](src/scripts/verify.mjs) 与 [gates.mjs](src/scripts/lib/gates.mjs)。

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
- 公开文档与源码注释禁止写入本机绝对路径。

### 3.2 注释卫生

源码注释只说明当前契约、非显然原因与影响面；历史演变留在 Git 与 `docs/`。允许：共享入口、协议字段/单位/前置条件、生成标记、`lint/ts-ignore`（附原因）与许可证头、`TODO` 当前可执行事项。禁止（`npm run check:comments` 拦截）：日期、任务/决定编号、任务面板或 `OWNER.md` 引用、commit 哈希、仓内行号、本机绝对路径、废弃旧实现与注释掉的代码。

### 3.3 Windows 与 PowerShell

- PowerShell 5.1 不支持 `&&`；手工多步执行逐条检查 `$LASTEXITCODE`。
- 写文件统一无 BOM UTF-8；`.cmd`、`.bat`、`.ps1` 保持 CRLF 与纯 ASCII。
- 长输出优先存 `.tmp/*.log` 或用 Node 过滤后再判读；不把全部日志塞回上下文。
- Windows 默认 GNU 工具链缺 `dlltool.exe` 时，宿主测试用 `cargo +stable-x86_64-pc-windows-msvc test -p websurf-wasm-core`，禁止修改 `~/.cargo/registry`。
- 离线 `wasm-bindgen`/`wasm-opt` 放 `.wasm-pack-cache/` 或加入 `PATH`；不重复下载安装。

## 4. 协作、提交与回退

- **协作**：默认只有一个主 Agent 负责实现、集成和汇报；助手只在用户明确要求或确有独立并行收益时启用，最多 2 个。助手收到目标、文件边界、验证禁令和截止时间，直接实现并提交；不派只读盘点/蓝图/独立复核，不要求长报告或证据目录。
- **决策**：普通实现选择自行判断并推进，不逐步请示。只有不可逆、改变玩法语义或超出授权边界时，才用一句话问用户。用户叫停或要求回退时立刻执行，不辩解。
- **本地状态**：可选地在 `progress/<主题>/CONTROL.md` 留不超过 30 行的状态（当前目标、最后结果、未完成项、下一刀）；旧 PLAN/PROGRESS/证据目录只读，不作为派单依据，也不需要维护。
- **提交**：遵循 `.githooks/pre-commit`，逐文件 `git add -- <paths>`，禁止 `git add .`/`-A`/`--no-verify`。提交信息写清改了什么、为什么、实际运行了哪些检查；未运行验证要注明原因。不 push，不改 `main`。
- **回退与实验**：需要撤销改动时由用户决定 `git revert`；不自行 reset/rebase 已有历史，不丢弃用户改动。用 Git 承担试验风险，不用大工程流程替代判断。

## 5. 止损与汇报

- 同一路线连续 2 次无用户可见进展、同一错误无法由新证据解释、或时间/额度/磁盘将超预算：停止该路线，简短汇报已做、未做、根因与下一步选项，换更短路径或等用户决定，不继续堆小切片。
- 汇报结论先行：结果/未完成、关键原因或风险、下一步。不要把“代码已写”“已合入 WIP”“测试计划中”说成完成；未构建/未运行如实写明。
- **禁止用准备/流程替代交付**：每个动作先回答“是否让用户可用结果更近？还要花多少资源？”不能直接更近的地基、规则、文档、复核或子代理活动不做；已有地基没接生产时优先接生产，不继续横向扩展。
- **不外包判断、不借流程免责**：主 Agent 对范围、取舍、何时停和最终结果负责；旧计划、门禁、复核意见只是输入，不作为拖延或分散责任的挡箭牌。默认亲自推进最难的整合。
- **坏消息尽早报**：发现进度落后、范围不可能、额度/磁盘/时间不足，立刻直说并给砍范围/换路径选项，不等用户追问或耗尽耐心。
- **全局预算**：时间、额度、磁盘、用户信任是同一预算；开工和每个里程碑都看总量与剩余，不能把每个局部“合理”的切片叠加成整体失控。
- **禁止两极摇摆**：不要从“为安全无限验证”猛甩到“为赶工堆大量未验证 WIP”；用户禁验证时压缩范围、保住一条能完整运行的链路，未验证/未构建如实标注，不能把一堆半成品说成推进。
- **复盘必须改变行为**：增加或重写流程/技能/文档本身不算整改；只有后续交付更早出现可用结果、流程与资源消耗确实下降才算数。
