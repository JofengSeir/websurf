# 渲染归属与同机位对照

> 状态：**current**（2026-12-24 对照 `dc441099` 复核）。现行工程约束见 [AGENTS.md §2.3](../AGENTS.md#23-三端功能归属)；第 6 节仅为历史实测记录，不代表当前基线。对比画面时先统一地图、机位、性能预设和生效渲染档；`?prefs=default` 或 `?prefs=<base64(JSON)>` 只覆盖本次读取、不写回存档。

## 0. 规则速览

三端通过 `src/renderer-shared/scene/render-session.ts` 共享渲染流程，各端接入数据源、输入和特有叠加层。

| 必须 | 禁止 |
|---|---|
| 新渲染步骤先进 `RenderSession` / `assembleScene` | 在 `apps/<app>/src` 构造 renderer、创建天空相机、调用 `applySceneCamera` 或直接写 `scene.background/fog` |
| 端特有对象挂到 `session.scene` | 只修一端，导致共享装配/环境/可见性路径分裂 |
| 改渲染后跑 `node src/scripts/check-render-parity.mjs` 并按改动跑类型/产品门禁 | 用像素统计代替人工看图判断 |

## 1. 共享会话负责什么

`src/renderer-shared/scene/render-session.ts` 的 `RenderSession` 是三端唯一会话：

| 阶段 | 职责 |
|---|---|
| 构造 | `createRenderer`、应用渲染偏好、创建 Scene/Camera 与只读探针 |
| `loadScene` | 调 `assembleScene`、挂世界/天空根、预编译、相机接入、可见性与距离场、环境/反射/雾、贴图画质 |
| `frame` | 可见性判定（距离 + PVS）、近平面处理、`renderSkyPass`（天空相机与主世界） |
| `disposeScene` | 释放场景根、天空、环境、渲染列表、可见性与相关资源 |

`assembleScene`（`src/renderer-shared/scene/assemble-scene.ts`）是三端唯一共享装配序列；主模型合批统一走 `mergeMainRoots` / `mergeIntoNewRoot` 路径，不沿用三端各自优化。

## 2. 谁调用共享渲染

| 会话 | 职责 |
|---|---|
| viewer、debug 观察 | `src/replay/observer/`：地图、自由飞行、记录与录像、HUD 和拾取 |
| game、debug 玩法 | 主线程玩家物理、输入与练习；debug 另有碰撞体、触发器和开发诊断工具 |

端特有对象只能挂到 `session.scene`；不要再构造 renderer、创建天空相机、调用 `applySceneCamera` 或直接改写共享 `scene.background/fog`、装配、合并、天空、可见性和画质步骤。

## 3. 可执行门禁

```bash
node src/scripts/check-render-parity.mjs
```

该脚本检查：

1. `apps/<app>/src` 与 `src/replay/observer` 中的共享渲染/物理归属，以及别名、解构和动态导入绕过；共享层装配点受白名单约束。
2. 三端入口是否使用 `RenderSession` 和 `session.loadScene`，共享核心是否具备装配、天空、可见性和释放锚点。
3. `new PhysWorld(` 只允许在 game/debug 玩法入口；`attachEntitySystem(` 与其他 HOST/物理副作用 API 只允许在登记的共享接线点。

这是纯源码静态门禁；它不能证明同机位画面视觉一致。

## 4. 同机位看图（本地，不作为 CI 判据）

前提：已按 README 构建三端产物，并把本地地图夹具放到 `test/maps/surf_666.bsp`。不要把像素统计当作人工确认。

```bash
# 1) 起本地静态服务（仓库根）
node src/scripts/serve.mjs 8123 .

# 2) 起带远程调试端口的 Edge（headless + SwiftShader）
msedge.exe --headless=new --remote-debugging-port=9222 --user-data-dir=%TEMP%\edge-cdp ^
  --no-first-run --use-angle=swiftshader --enable-unsafe-swiftshader --window-size=1600,900 about:blank

# 3) 三端各截一张
node src/scripts/tools/capture-render.mjs ^
  --url "http://127.0.0.1:8123/apps/viewer/web/index.html?bsp=/test/maps/surf_666.bsp" ^
  --pose "-13214.7,15396.9,-11623.6,164.7,-41" --out .tmp/666-viewer.png

node src/scripts/tools/capture-render.mjs ^
  --url "http://127.0.0.1:8123/apps/game/web/index.html" ^
  --map "<仓库根>\test\maps\surf_666.bsp" ^
  --pose "-13214.7,15396.9,-11623.6,164.7,-41" --out .tmp/666-game.png

node src/scripts/tools/capture-render.mjs ^
  --url "http://127.0.0.1:8123/apps/debug/web/index.html" ^
  --map "<仓库根>\test\maps\surf_666.bsp" ^
  --pose "-13214.7,15396.9,-11623.6,164.7,-41" --out .tmp/666-debug.png
```

注意：

1. `--pose` 是相机位姿（HU + 度），经共享 `globalThis.__vbspPose` 钉住；game/debug 需要等物理 hold 生效。
2. 三端 canvas 比例可能不同（debug 是布局内画布，game/viewer 整窗）；先看内容是否一致，再讨论裁切与比例。
3. `mergeGeometries() failed ... normal attribute` 类告警要结合合批回退路径判断；出现回退不等于画面必然错误，需在同机位截图确认。
4. 浏览器验证前先运行 `npm run dev:check` 并核对实际加载的 WASM 字节数/哈希；STALE 产物不能作为当前证据。

## 5. 可见性剔除：PVS + 距离场（当前默认）

依据 `src/renderer-shared/scene/visibility-controller.ts` 与 `render-session.ts`：

1. **默认档（值 0）**：PVS 开启时以 `CULL_DISTANCE_PVS_DEFAULT = 18000` HU 先做距离筛选，场外的块不画也不进 PVS；场内再由 PVS 可见集决定。
2. **PVS 关闭**：自动距离退到 `maxDim × 0.25`（下限 1000 HU）；显式正值覆盖默认档。
3. **距离口径**：按块表面（距离 + 块半径）判断，减少大合并块“中心超距但几何贴近相机”的误剔除；天空层不走普通块剔除。

## 6. 历史实测记录（非当前基线）

> 以下数字来自 2026-10-23 的 headless Edge 记录，只用于说明当时的测量形态；复现时须使用当前构建、当前 WASM 和当前地图重新测量。

| 指标 | viewer | game | debug |
|---|---|---|---|
| `surf_concretejungle_fix` 合并 | 8705 → 742 块 / 194 天空块 | 同左 | 同左 |
| `surf_666` 合并 | 35287 → 2063 块 | 同左 | 同左 |
| `surf_666` 相机（同 pose） | near 14.6679 / far 3262400 / fov 73.6 | 同左 | 同左 |
| `surf_666` 水面注入（debug 侧读数） | — | — | 4 个 VMT / 290 个材质，含模型内水体 |

## 7. 加新渲染特性时的检查清单

1. 装配步骤放 `assembleScene`；会话级环境/相机/可见性/每帧步骤放 `RenderSession`。
2. 玩法与观察按会话区分，观察逻辑留在 `src/replay/observer/`。
3. 跑 `node src/scripts/check-render-parity.mjs` 和 AGENTS 指定的改动门禁。
4. 需要渲染观感结论时给 owner 同机位对照图，不以像素脚本代替判断。
