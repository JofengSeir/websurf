# WebSurf 架构索引

> 状态：**current**（2026-12-24 对照 `dev @ dc441099` 复核）。本文说明地图解析、渲染与物理的数据流；分层准入、三端归属与验证命令以 [AGENTS.md](../AGENTS.md) 为权威。

## 1. 顶层结构：单一 Cargo workspace + npm workspaces

- **Cargo workspace**：根 [Cargo.toml](../Cargo.toml) 统一管理 6 个成员——`src`（`websurf-phys` 共享物理）、`src/wasm-core`（BSP/GLB/模型/纹理解析核心）、`src/wasm-bindings`（三端共享 `wasm-bindgen` 导出层）与 `apps/{debug,game,viewer}/crates/wasm`（各端 WASM 薄壳）。全仓共用根 `Cargo.lock` 与 `target/`。
- **npm workspaces**：根 `package.json` 的 `workspaces` 为 `["apps/*"]`，统一承载依赖与验证脚本；三端 `package.json` 主要声明构建脚本和端元数据。
- **vendored 补丁**：`src/vendor/vmdl`（模型解析修复）与 `src/vendor/lzma`（解压写入优化），许可与来源见 [README 第三方组件](../README.md#第三方组件与许可)。
- **生成物不入库**：`pkg/`、`dist/`、`target/` 以及 `apps/*/web/` 中除手写 `index.html` / `styles.css` 以外的产物均忽略；完整规则见 [.gitignore](../.gitignore)。

## 2. 渲染线数据流（BSP 字节 → 画面）

1. `src/wasm-bindings` 的 `BspProcessor` 解析 BSP、模型和材质并导出 GLB；材质/水体/透明等附加信息写入 `vbsp_*` extras。各端 `crates/wasm` 只作 feature 化导出壳。
2. 共享层 `src/renderer-shared/` 消费 GLB：`scene/assemble-scene.ts` 完成共享装配序列，`scene/render-session.ts` 的 `RenderSession` 接管可见性、环境/天空、贴图画质、每帧绘制与释放。
3. **归属约束**：新渲染步骤进入 `assembleScene` 或 `RenderSession`；`apps/<app>/src` 只接数据源、输入和端特有 overlay。`src/replay/observer/` 为 viewer 与 debug 观察模式共用。静态门禁是 `node src/scripts/check-render-parity.mjs`，看图流程见 [渲染归属与同机位对照](render-parity.md)。
4. **可见性**：默认档（值 0）采用 PVS + 距离场。PVS 开启时自动半径为 `CULL_DISTANCE_PVS_DEFAULT = 18000` HU；PVS 关闭时自动距离为 `maxDim × 0.25`（下限 1000 HU），显式正值可覆盖默认档。实现入口：`visibility-controller.ts`、`render-session.ts`。
5. **偏好隔离**：game/viewer/debug 使用各自的 `vbsp:renderPrefs:<app>` 存储键；debug 模拟模式使用页面临时偏好。优先级与旧档行为见 [贡献指南](../CONTRIBUTING.md#旧档与模拟)。

## 3. 物理线数据流（brush/模型碰撞 → 确定性 tick）

- 上游：`BspProcessor` 导出 brush 平面、模型碰撞和传送配置；TS `src/ts-shared/phys/world-builder.ts` 的 `buildWorldBundle` 选择并拼装载荷。
- 碰撞编码：`world-builder.ts` 的 `colliderEncoding` 支持 `json` / `bin` / `both`，缺省为 `json`。当前 `apps/game` 传 `bin`，`apps/debug` 传 `both`；未显式指定的调用方默认 `json`。WSBW 二进制块缺失或失败时按约定回退 JSON（格式见 `src/phys/world_bin.rs`）。
- 玩法：`game` 与 `debug` 玩法在主线程维护唯一 `PhysWorld`（`apps/<app>/src/renderer/renderer-main.ts`）；存读点和 noclip 由共享玩法代码接线。`game` 可选渲染 Worker 只负责渲染。
- 观察与回放：viewer 与 debug 观察由 `src/replay/observer/app.ts` 启动，不运行玩家物理；回放会话与时间轴由 `src/replay/session.ts`、`src/replay/timeline.ts` 管理。

## 4. 按问题找资料

- [AGENTS：验证命令与工程规则](../AGENTS.md#21-验证命令在仓库根执行)
- [贡献指南：复现、构建与排查](../CONTRIBUTING.md)
- [渲染归属与同机位对照](render-parity.md)
- [三端功能与设置裁剪原始方案（历史设计）](archive/app-capability-plan.md)

本机补充参考（**不入库，仅在原位置存在时阅读**）：`docs/bsp-map-parsing.md`（深度参考，需先注意其核对基线）等。旧水体文档归档若仍在本机，可见 `.tmp/doc-archive/water/README.md`；它们都不是 fresh-clone 必需链接。
