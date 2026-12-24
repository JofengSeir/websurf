# 贡献指南

安装、运行和操作见 [README](README.md)，已入库专题文档见[文档索引](docs/README.md)。日常开发用 `dev`，`main` 用于发布和对照。仓库规则、验证命令和提交要求见 [AGENTS.md](AGENTS.md)。

## 复现和反馈

请在 [Issue 模板](.github/ISSUE_TEMPLATE/)中写清实际打开的工程、debug 顶栏模式、浏览器、操作系统和文件类型。点页面的 `REV` 复制构建版本。附上从加载文件到出现问题的步骤、预期和实际结果。安全问题走[私下报告渠道](SECURITY.md)。

| 现象 | 建议的复现步骤 |
|---|---|
| 关掉穿墙后卡住，或者读点速度不对 | 在 game 和 debug 的「模拟 game」加载同一张图。用 `V` 穿墙，在空旷处恢复碰撞。滑行时用 `X` 存点，分别验证 `C` 松开后的速度和 `Z` 立即读点的效果。 |
| 跟随对象或播放位置不对 | 在 viewer 和「模拟 viewer」加载同一地图与回放。记录文件类型、跟随对象和时间。在模拟中暂停并展开调试工具，核对播放头和对象。 |
| 换版本后画面或操作不同 | 在实际工程对比新旧偏好。记录性能预设、是否带 `?prefs=` 以及控制台的 `[render-prefs]` 生效值。 |

模拟使用临时偏好。要复现用户原有的设置、打包依赖、布局或帧率，请在对应的独立构建核对。切换 debug 模式会重载页面并移除 `prefs` 参数。要留在现场，用「展开调试工具」。

## 修改功能

按 [AGENTS.md §2.3](AGENTS.md#23-三端功能归属) 查找共享实现和 debug 入口。改回放倍速时，档位在 [timeline.ts](src/replay/timeline.ts) 的 `SPEEDS`，播放进度由 [player.ts](src/replay/player.ts) 推进。在 debug「模拟 viewer」（展开调试工具）和 viewer 分别核对同一段回放的实际进度。

要开放一个现有渲染项，先到 [render-panel-spec.ts](src/renderer-shared/config/render-panel-spec.ts) 确认设置 ID，再检查下列环节。

1. `renderItemsFor` 给出本端全部开放项。`panelItemsFor` 扣除 `MANUAL_RENDER` 中的手写项后才生成控件。比如 debug 的光照模式已手写，viewer 用共享面板生成。
2. 如果需求明确指定目标端，在 `PRODUCT_RENDER` 的对应列表选用该 ID。核对分组、读写、复位及实际生效时机。`PRODUCT_RENDER` 只控制渲染规格表，练习和回放各有自己的共享入口。
3. 在根运行 `node src/scripts/check-app-profiles.mjs` 查看三端 ID 和数量。静态扫描能查到缺失入口和未登记控件。再操作一次目标功能，确认它能改变实际结果。

### 旧档与模拟

| 数据 | 现有行为 |
|---|---|
| [渲染偏好](src/renderer-shared/config/render-prefs.ts) | game 和 viewer 从本端存档只应用开放项。保存时，在同版本的有效旧档上更新开放项。比如改视野后，旧档的近裁面缩放仍保留，正常加载时用默认缩放。 |
| 诊断链接 | `?prefs=default` 或 `?prefs=<base64(JSON)>` 优先于存档，可临时覆盖未开放的渲染项。该覆盖本身不写入存档。测试普通存档时先去掉 `prefs`。 |
| [game 操作偏好](apps/game/src/panel/panel-controller.ts) | 优先读 `vbsp:gameControls:v1`。缺少时从 `__version` 为 2 的 `vbsp:panelPrefs` 恢复灵敏度、转向速度、穿墙速度、HUD、准星自定义、性能开关与计算频率上限。旧物理参数、穿墙开关状态和碰撞箱不生效。新设置写入新键，旧面板档保留。 |
| [性能预设](src/renderer-shared/config/optimize-flags.ts) | game 保留自定义开关组合（默认基准为「竞速极速」）；viewer 只恢复匹配完整预设的组合（默认「默认平衡」）。 |

## 构建与排查

首次安装按 [README](README.md#从源码启动) 操作。单端命令在 `apps/debug`、`apps/game` 或 `apps/viewer` 目录运行。根目录统一管理 npm 依赖、`package-lock.json` 和 [TS 基础配置](tsconfig.base.json)。

| 任务 | 命令与检查点 |
|---|---|
| 修改 Rust 或 WASM 接口 | `npm run build:wasm`，再运行 `npm run check:api`。产物先写入 `.tmp/wasm-out/<app>`，由 [copy-wasm-pkg.mjs](src/scripts/copy-wasm-pkg.mjs) 复制到 `pkg/` 和 `web/` 并回读校验。 |
| 修改 TS | `npm run build:ts` 做类型检查并打包。`build:app` 通过 `prebuild:app` 一起重建 `worker.js`，game 还生成 `render-worker.js`。只更新 `app.js` 会漏掉 Worker 的改动。 |
| 启动或排查旧包 | `npm run dev` 后访问 `/web/`。对照 `REV` 上的打包时间、短哈希和可选的 `-dirty-…` 标记。在仓库根用 `npm run dev:check` 查三端产物和端口。 |
| 分发已有构建 | `npm run build:dist` 默认生成可直接打开的内嵌版，`npm run build:dist -- --multi` 生成多文件版。用 `dist/play.cmd` 或 `dist/play.sh` 在本地提供 HTTP 服务。 |

Windows 下，`dev.cmd` 重建、检查 API 并开浏览器（使用 dev 端口 8080、8090、8100）。`build.cmd [single|multi]` 重建并打包。`start.cmd` 只启动已有的 `dist/`，默认端口按 debug、game、viewer 依次为 8081、8091、8101。启动窗口可用 `Ctrl+C` 停服、回车重启、`Q` 退出。`stop.cmd` 可从另一窗口停止本工程的服务。

端口占用时，在仓库根运行 `node src/scripts/dev-port.mjs <端口> --check-only`。默认[静态服务](src/scripts/serve.mjs)绑定 `127.0.0.1`，为 WASM 设置 MIME 类型，禁用缓存并提供 COOP/COEP 响应头。game 默认主线程渲染，只有显式设置 `__vbspRenderWorkerOn` 且环境满足条件才使用独立渲染 Worker。

## 注释

源码注释只写当前行为、非显然的原因和影响面，不写日期、任务或决定编号、owner 裁定、旧实现演变或排障经过；旧档/旧协议兼容说明要写清当前行为与删除条件。完整规范和门禁见 [AGENTS.md §3.2](AGENTS.md#32-注释卫生)，可运行 `npm run check:comments`。改代码时同步维护注释，纯注释改动在提交信息注明「无行为变化」。

## 提交前

回到仓库根，按 [验证命令表](AGENTS.md#21-验证命令在仓库根执行) 选择档位。`verify:gates` 覆盖入口和旧档逻辑，`verify:ts` 还检查独立构建的依赖边界。按 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md) 说明涉及的工程、复现方法和验证结果。
