# WebSurf 仓库作业指南

本文件是 agent 的规则入口。[README](README.md) 说明三端用途、操作与启动方式。[贡献指南](CONTRIBUTING.md) 提供复现步骤、旧档示例和构建排查。`docs/` 只存放本机参考资料和历史方案。

## 0. 开工速览

1. 首次克隆在仓库根执行 `npm ci`，再执行 `npm run hooks:install`。依赖只在根安装。先看 §2 的验证命令和 §4.5 的 Windows 注意事项。
2. 运行 `git branch --show-current`、`git status --short -uall` 和 `npm run dev:check`。识别已有改动、过期产物和占用的端口。
3. 改功能先看 [§2.3 三端功能归属](#23-三端功能归属)。即使需求只提 game 或 viewer，也要能在 debug 实际操作和复现。
4. 按 §4 取证，运行 §2 对应的验证，按 §7 提交。改门禁、钩子或流程时同时遵守 §8。

工作线是 **`dev`**。`main` 用于发布和对照，只有 owner 明确要求时才能直接提交。**agent 不自行推送**。禁止用 `git checkout -- <文件>` 清理工作区。禁止读取已废弃的 `progress/`、`documents/`、`docflow.json`。

### 保障优先级（P0–P3）

- **P0（发布与正确性底线）**：Rust 物理/碰撞、BSP/实体/GLB 导出等价、WASM↔TS 契约与类型安全、三端构建及 CI/Pages 流水线可用。
- **P1（架构边界防腐蚀）**：单权威 `RenderSession` / `PhysWorld` / 视觉线入队、三端功能与产物隔离、共享层零反向依赖、脚本/钩子/工作流基础设施自检。
- **P2（运行期体验与性能）**：高刷帧间隔、渲染观感、面板交互手感——**必须以浏览器实测/录屏/性能基线为前提，禁止静态猜改**。
- **P3（卫生与微调）**：注释卫生、局部命名/样式整理——**仅在本次触及文件内顺手处理，不阻断交付、不触发额外审查轮次**。

### 有界审查与停止规则

1. 定级并明确本次完成判据（DoD）。
2. 改动后默认跑 `npm run verify:changed`（按 `git diff` 自动路由最小充分门禁；涉及跨层大改或发版收口跑 `npm run verify:full`）。
3. **最多 1 轮 diff 定向自查**：仅围绕本次 `git diff` 核对 P0/P1（跨层状态同步、边界/异常路径、CI/脚本副作用）；修完 P0/P1 且 `verify:changed` 全绿即停止，禁止无界全仓漫游挑 P3 瑕疵。
4. 涉及反转既有决定或放宽门禁时，按 §8 在 `OWNER.md` 留 1 条简短待决，不擅自弱化门禁。

## 1. 仓库地图

| 位置 | 职责 |
|---|---|
| `apps/{debug,game,viewer}` | 独立入口、界面和平台适配。各端 `src/app.ts` 选择会话，`src/worker/main.ts` 分派任务，`crates/wasm` 导出本端 WASM |
| `src/ts-shared` | 玩法、输入、物理接线、实体和世界数据 |
| `src/renderer-shared` | 场景装配、渲染会话、相机、渲染设置和可选渲染 Worker |
| `src/replay` | 记录与录像解析、播放和共享观察界面，供 debug 与 viewer 使用 |
| `src/debug-tools` | 仅进 debug 包的工具内核与完整子面板 |
| `src/ts-shared/plugin` | 中性的插件入口契约与宿主（显式组合、能力注入、生命周期）；当前三端不挂载插件 |
| `src/phys`、`src/wasm-core`、`src/wasm-bindings` | Rust 玩家物理、BSP / 模型 / 材质与 GLB 导出、按 feature 分层的共享绑定 |
| `src/materials`、`src/web` | 材质包与共享 Web 资产 |
| `src/scripts` | 验证、构建、静态服务与提交检查。`src/scripts/tools/` 放手工辅助脚本 |
| `test/` | `entity-io/` 随仓库分发，`maps/` 和 `replay/` 的地图与回放夹具由本机提供 |

### 1.1 `src/` 分层准入与模块路由

改动代码前先按职责定归属，禁止把单端胶水倾倒进 `src/`，也禁止把跨端逻辑复制回 `apps/`：

| 层次 / 目录 | 准入条件 | 禁止事项 |
|---|---|---|
| `src/ts-shared/` | 至少 2 个端复用的玩法、输入、物理接线、实体、配置基类与基础 DOM 辅助 | 禁止塞入 `if (isDebug)` 分支或单端专属逻辑（唯一例外须在 `check-shared-artifacts.mjs` 白名单登记） |
| `src/renderer-shared/` | 至少 2 个端复用的渲染能力。内部明确两层：**渲染管线核心**（`scene/`、`camera/`、`environment/`、`render/`、`shader/`、`worker/`）与**渲染配置/诊断探针**（`config/` 及 `*-probe.ts`、`*-diagnostics.ts`、`inject-stats.ts`） | 禁止把面板 UI 或一次性诊断逻辑继续塞进 `scene/render-session.ts` 等核心渲染管线文件 |
| `src/replay/` | 观察者与录像回放域（`demo/` 协议解析、`observer/` 观察界面、`support/` 辅助），供 `debug` 与 `viewer` 共用 | 禁止被 `apps/game` 引入 |
| `src/debug-tools/` | 仅 `debug` 使用、但高内聚且能脱离页面全局状态独立运行的工具内核或完整子面板（如录制器、碰撞体调试、物理/状态面板） | 禁止被 `game`/`viewer` 引入；禁止为了“压缩 `apps/debug` 行数”把零碎 DOM 初始化胶水硬拆进来制造巨型回调透传 |
| `apps/<app>/src/` | 本端入口装配、三端差异配置、`web/index.html` 专属 DOM 绑定与轻量 UI 控制 | 禁止端间互导、禁止纯转发壳；单端文件过大时优先在本端 `apps/<app>/src/` 内部拆子模块，而不是往 `src/` 甩 |

**防巨石膨胀纪律**：`src/` 与 `apps/` 内已存在的超重单文件（如 `render-session.ts`、`demopanel.ts`、`particles.ts`、`scene-optimizer.ts`、`entity-gameplay.ts`、`observer/app.ts`、`apps/debug/src/app.ts`、`apps/debug/src/renderer/renderer-main.ts`）禁止继续无节制追加新职责；新增独立子功能时先拆出高内聚子模块，再在原入口做薄装配。

**删减端能力子集铁律（`slim ⊆ debug`）**：给 `game`、`viewer` 或未来任何新增删减端添加产品功能时，**第一落脚点必须在 `src/`**（采用“传入 host 容器 + 最小能力接口”的挂载范式，参考 `render-panel-ui.ts` 与 `observer/app.ts`），并在 [feature-manifest.ts](src/ts-shared/app/feature-manifest.ts) 的 `FEATURE_REGISTRY` 与 `APP_FEATURES` 中同时向目标删减端和 `debug` 注册且实际挂载。禁止在 `apps/<slim>/src/` 下绕过清单私自新增业务 `.ts` 文件（薄壳白名单由 `SLIM_APP_SHELL_FILES` 锁定）。

## 2. 构建与验证

### 2.1 在仓库根选验证命令

| 命令 | 覆盖范围 |
|---|---|
| `npm run verify:arch` | L1 静态架构、三端功能入口与源码契约 |
| `npm run verify:infra` | L1 基础设施、工作流与注释卫生自检 |
| `npm run verify:gates` | L1 + L2 共享 TS 单测与实体行为 |
| `npm run verify:fast` | L1 + L2 + 三端类型检查 |
| `npm run verify:ts` | L1 + L2 + 三端 `build:ts` + 共享产物指纹 |
| `npm run verify:rust` | `websurf-phys` 默认与 `phys-debug` 两轮、`websurf-wasm-core` 宿主单测 |
| `npm run verify:full` | L1 纯源码 fail-fast 先行、Rust 单测、三端 WASM 构建与 `check:api`/锁契约、TS 构建、L2 单测、GLB 一致性（缺夹具或 `pkg/` 显式标 `SKIP`） |
| `npm run verify:changed` | **推荐默认入口**：按 `git diff` 自动路由最小充分门禁（支持 `--list` / `--base <ref>` / `--skip-wasm`） |
| `npm run check:comments` | 注释卫生门禁（日期、决定/任务编号、历史哈希、仓内行号与本机绝对路径等），规则见 §4.1 |

用 `node src/scripts/verify.mjs <档位> --list` 查实际步骤，见 [verify.mjs](src/scripts/verify.mjs) 和 [gates.mjs](src/scripts/lib/gates.mjs)。`npm run dev:check` 只检查产物和端口。浏览器里点 `REV` 可复制构建时间和版本。单端命令与旧包排查见[构建与排查](CONTRIBUTING.md#构建与排查)。

### 2.2 Rust 与 WASM

- 全仓共用根 [Cargo.toml](Cargo.toml)、`Cargo.lock` 和 `target/`。在根运行 `cargo`，用 `-p` 选包。WASM 从各端的 `build:wasm` 构建。release 使用 `opt-level = 2`，Binaryen `wasm-opt` 使用 `-Oz`，工具位置见 §4.5。
- 调试物理导出由 `websurf-phys/phys-debug` 控制，绑定层通过 `debug-tools` 启用。保留 `debug_line_trace` 的常规导出。
- [world-builder.ts](src/ts-shared/phys/world-builder.ts) 的 `colliderEncoding` 要保持 brush 与模型碰撞成对。WSBW 二进制块缺导出、失败或缺任一块时，记录原因并整对回退 JSON。格式见 [world_bin.rs](src/phys/world_bin.rs)。

### 2.3 三端功能归属

**新增功能默认只进 debug。** 先查 `src/` 的共享实现，在 debug 对应模式提供可执行入口，再按需求逐项开放给 game 或 viewer。已有功能优先复用。纯布局、样式和文案可以留在端内。各端禁止互相导入，`src/` 禁止导入 `apps/`，端内禁止纯转发壳。

| 需求 | 去哪里改 | 在 debug 怎么复现 |
|---|---|---|
| game 玩法、练习与改键 | `src/ts-shared/gameplay/` 的 `practice.ts`、`savepoint.ts` 和 `src/ts-shared/input/` 的 `keymap.ts`、`key-editor.ts` | 完整玩法或 `?mode=game`。保留随时开关 noclip、调速和分段练习 |
| viewer 看图与回放 | `src/replay/observer/` 的 `app.ts`（`startObserver`）、`shell.html`、`styles.css`。时间轴在 `src/replay/timeline.ts`。两端各自注入 WASM | `?mode=viewer`（展开调试工具后可操作完整观察与回放项）。自由相机和回放共用观察界面 |
| 渲染设置 | [render-panel-spec.ts](src/renderer-shared/config/render-panel-spec.ts) 定义规格，`PRODUCT_RENDER` 按 ID 选用（game 含 6 项，viewer 含 4 项），`MANUAL_RENDER` 只登记已有手写控件，防止重复生成；game 的准星自定义、5 项性能开关与计算频率上限同步在 debug `?mode=game` 保留入口 | 完整调试看全部规格，在目标模拟模式检查可见范围。偏好读写见同目录 `render-prefs.ts` |

[模式选择](src/ts-shared/app/profile.ts)只在 debug 生效。切换模式会重载页面，模拟偏好与练习存点用临时存储。展开工具沿用当前会话。交付时说明新增开放项、旧档处理和 debug 复现步骤。

#### 运行时边界

- game 和 debug 玩法在主线程运行唯一的 `PhysWorld`。viewer 和 debug 观察不运行玩家物理。game 的 `worker.js` 处理 BSP，viewer 的处理回放，debug 按消息分派两者。
- 公共装配走 [RenderSession](src/renderer-shared/scene/render-session.ts)，端内不得复制渲染步骤或物理副作用。game 可选的 `render-worker.ts` 入口限 40 行，实现在 `src/renderer-shared/worker/render-worker-core.ts`。
- `feedInput` 和 `mousemove` 只入队，玩法由计算步 `stepVisual` 消费，观察由渲染帧 `FlyCam.update` 消费。输入回调禁止直接写相机位姿或视角。

#### 各层检查什么

- L1 的 [check-app-profiles.mjs](src/scripts/check-app-profiles.mjs) 检查跨端导入、渲染分组、练习和观察入口、精简端手写及动态控件和快捷键，并基于 [feature-manifest.ts](src/ts-shared/app/feature-manifest.ts) 自动发现 `apps/*`、强制校验删减端能力子集（`slim ⊆ debug`）、各端真实挂载锚点以及删减端薄壳文件白名单（`SLIM_APP_SHELL_FILES`）。`check-architecture`、`check-render-parity`、`check-visual-loop` 检查共享内核、debug 控件引用、装配和视角更新位置。
- L2 校验生成项与手写项合并后无重复、无遗漏，并测偏好和练习行为。
- **检查打包边界用 `verify:ts`**。debug 和 viewer 都要包含观察会话与回放 Worker，game 不含回放，viewer 不含玩家物理，game 和 viewer 不含 `src/debug-tools/`。调整共享观察入口时，按实际产物维护 `check-shared-artifacts.mjs` 里的已知差异（`KNOWN_CONTENT_DIFF_ALLOW`）白名单。
- `check-comment-hygiene` 检查源码注释里的机械历史污染，规则见 §4.1。
- `check-repo-infra` 检查 `.github/workflows/*.yml` / `.github/actions/*/action.yml` 结构、`precheck-staged` 规则、Windows 脚本（ASCII+CRLF）与本地↔CI 门禁同步。

### 2.4 CI 与部署

[CI Gates](.github/workflows/ci-gates.yml) 在 PR 和推送 `main` 时运行，也可手动触发。纯 Markdown 改动和单独推送 `dev` 不自动触发。三端功能检查也在 CI 直接执行。Pages 版本刷新见[部署工作流](.github/workflows/deploy-pages.yml)和 [deploy-freshness.ts](src/ts-shared/app/deploy-freshness.ts)。

## 3. 项目记忆

本仓不接入外部记忆服务，不要求外部记忆尾注、看板、认领或收尾流程（AI 协作者尾注按 §7 各自如实声明）。未结事项与待拍板决定见 §5。

## 4. 取证规则

- 从实现、调用点和测试确认行为。注释和旧文档只作线索。结论无法定位时标 `[待确认]`，说明缺什么证据。
- 判断文件或符号是否仍存在，要查工作区（包括未跟踪文件、生成物和本地夹具），但**不得进入** §0 点名的废弃路径。`git grep` 或 `git ls-files` 零命中不足以判定删除。
- 渲染或物理改动先做基线 A/B，每次只动一个变量。确认浏览器实际使用的 WASM，核对字节数或哈希及 `dev:check` 的 `STALE` 提示。
- 公开文档和源码注释不写本机绝对路径。本机配置放 `.dsh/` 或环境变量。

### 4.1 注释

源码注释只写当前契约、非显然的原因和影响面，帮助改代码的人判断**做什么、为什么、会牵动谁**；历史属于 Git、`OWNER.md` 和 `docs/`。

- **写什么**：共享入口、协议/格式字段、物理与渲染不变量写清用途、前置条件、单位、副作用及配对修改点；引用当前符号或协议字段，不写行号，不逐行翻译代码。测试注释写场景与要守住的预期。
- **不写什么**：日期、任务/决定编号、任务面板、owner 裁定、commit/checkpoint 哈希、旧实现到新实现的演变、旧口径对比、实测或排障经过；删除注释掉的代码和失效引用。旧档/旧协议仍在支持时属于当前行为，可写兼容条件与删除条件。
- **机械注释**（生成标记、lint/ts-ignore 及原因、许可证、工具指令）保留。`TODO` 只写确实未完成且可执行的事项，不夹带历史或编号。
- **维护**：只改注释的提交必须无行为变化；改代码时同步维护受影响的注释，删除或重命名符号时清理引用它的注释。
- **门禁**：`npm run check:comments`（L1）拦截日期、任务/决定编号、任务面板与 `OWNER.md` 引用、commit 哈希、仓内行号和本机绝对路径等机械信号；旧行为演变、排障经过、注释掉的代码等语义问题由自查和 PR 清单把关。

### 4.5 Windows 与 PowerShell

- 长输出先存 `.tmp/*.log` 或交给 Node 处理，核对行数或总数再判读。路径匹配锚定目录，长后缀优先，如 `d\.ts` 在 `ts` 前。
- PowerShell 5.1 不支持 `&&`。优先用 `npm run verify:*`，手工执行时逐条检查 `$LASTEXITCODE`。用编辑工具或 Node 写无 BOM 的 UTF-8。
- `.cmd`、`.bat`、`.ps1` 保持 CRLF 和纯 ASCII，修改后实跑一次。索引 LF、工作树 CRLF，避免无关行尾变更。
- Windows 默认 GNU 工具链缺 `dlltool.exe` 时，宿主测试用 `cargo +stable-x86_64-pc-windows-msvc test -p websurf-wasm-core`。`verify:rust` 会识别已安装的 MSVC 工具链。禁止修改 `~/.cargo/registry` 中的源码绕过问题。
- 离线工具放 `.wasm-pack-cache/` 或加入 `PATH`。验证器为 WASM 构建查找 `wasm-bindgen` 和 `wasm-opt`，后者可放在 `.wasm-pack-cache/binaryen-version_133/bin/`。遇到文件占用先检查旧服务。

## 5. 未结工作与待拍板

`TODO.md` 是可选的本机未结清单，只留还没做完的事，完成后直接删除，不写已完成索引；无编号或同步要求。`OWNER.md` 只登记不可逆、改变范围或语义的决定：待决项只写要定的方向、推荐方案和一句取舍，不写实现细节；已决只留一句方向结论。两者均不入库，能按现有约定做的直接做。

## 6. 并行协作

多 agent 或跨模型接力按需查 DSH 全局技能 `multi-agent-handoff`。推荐独立 worktree。共用工作树时文件归属必须互斥，提交串行，其他改动导致类型检查失败时禁止提交。交接时在 `.tmp/<主题>/PROGRESS.md` 顶部写 `Closeout for Reviewer`，避免方案书和进度表双写台账。

## 7. 提交

0. 首次按 §0 安装唯一的机械钩子 [pre-commit](.githooks/pre-commit)（D-124）。它检查 `main` 提交、生成物或本地目录、文本 BOM 和 Windows 脚本格式。
1. 确认分支为 `dev`，再看 `git status --short -uall`。只用 `git add -- <自己改的文件>`，禁止 `git add .` 或 `-A`。同文件混有他人改动时，可用 `git add -p -- <文件>` 分块选择，用 `git diff --cached` 核对。回退自己的修改用编辑工具或 `.tmp` 备份。
2. 提交前运行 §2 对应的 `npm run verify:*`，失败即停，修复后再提交。纯文档可选 `npm run verify:arch`，相对链接和操作说明另行核对。钩子失败先修真实问题，禁止 `--no-verify`。仅确知无害或 owner 明确要求提交 `main` 时可用 `PRECHECK_BYPASS=1`，在提交信息写明原因。
3. 提交信息独立说明改了什么、为什么、如何验证，写清未跑成功的项目。纯格式或注释改动注明「无行为变化」。
4. **署名与 AI 协作者尾注（禁止跨工具误用）**：提交者固定使用本仓配置的 owner 身份（`JofengSeir <128218448+JofengSeir@users.noreply.github.com>`），禁止 agent 改写为 `websurf`、`Gemini Sandbox` 等占位名。不通过 git 钩子自动追加 AI 尾注（避免误标人工或其他 agent 提交）。**仅当本次提交由 Gemini / Google Antigravity 主导完成时**，在提交信息末尾附 `Co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>`；其他 agent（如 Claude Code、Codex、DeepSeek Harness / dsh 等）**严禁复用 Gemini 尾注**，应使用自身已验证的官方 `Co-authored-by` 邮箱，或改用非邮箱尾注 `Assisted-by: <工具/模型名>`（也可省略），禁止臆造未验证邮箱放进 `Co-authored-by:`。

## 8. 变更门禁、钩子或流程约束

增删或修改约束时，同步更新本文件对应章节，提交信息写明动机与影响。若反转既有决定（含本文条款），先在 `OWNER.md` 登记 `D-###` 并获 owner 回复。
