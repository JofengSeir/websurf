# WebSurf

在浏览器里玩 Counter-Strike: Source 风格的滑翔地图，或用自由相机看路线、回放记录和录像。地图与回放文件在本地解析，无需账号。项目使用 Rust / WebAssembly 和 Three.js。

## 选哪个入口

| 想做什么 | 入口 | 本地开发地址 |
|---|---|---|
| 跑图、穿墙探路、反复练一段斜坡 | **game** | [8090/web/](http://127.0.0.1:8090/web/) |
| 自由飞行、看记录或跟随录像中的玩家 | **viewer** | [8100/web/](http://127.0.0.1:8100/web/) |
| 调物理、查碰撞和渲染、复现另两端的问题 | **debug** | [8080/web/](http://127.0.0.1:8080/web/) |

本地地址在[启动对应工程](#从源码启动)后可用。自备 `.bsp` 地图。看回放时，先打开对应的地图，再导入文件。

### 用 game 练一段路线

点击「加载地图」，选好地图后点画面锁定鼠标。用 `WASD` 移动、空格跳跃、`R` 重生。按 `M` 打开面板，可以调飞行速度、改键或从列表读取更早的存点。

| 按键 | 操作 |
|---|---|
| `V` | 开关穿墙飞行（noclip）。飞到目标路段上方的空旷处再按一次，就地恢复重力和碰撞。 |
| `X` | 保存当前位置、朝向和速度。每张地图保留最近 50 个存点。 |
| `C` | 按住回到最近存点并定身，松开后按存点速度继续。 |
| `Z` | 立即读取最近存点，直接继续。 |

例如，滑入斜坡前按 `X`，失误后按住 `C` 看清路线，再松开重试。game 把存点保存在浏览器本地。下次用同一浏览器、同一地址打开同名地图，仍可读取存点。

debug 玩法也支持这组操作。`X`、`C`、`Z` 是保留键。`V` 可以改绑。若旧键位已占用 `V`，到 debug 侧栏「按键与练习显示」的「自定义按键」（或 game 面板的「自定义按键」页）里为「穿墙飞行」添加新键。

### 用 viewer 看回放

点击「导入记录 / 录像」或将文件拖入窗口。Shavit `.replay` 和 KSF `.rec` 进入「记录」页，Source `.dem` 进入「录像」页。按 `K` 播放或暂停。在底部时间轴上拖动定位，用「播放速度」下拉框选倍速（0.1× 到 16×）。

只看地图时，点画面锁定鼠标，`WASD` 自由飞行，`Shift` 加速，`Esc` 解锁。按 `H` 切换纯净画面。viewer 使用自由相机或回放相机，没有玩家碰撞和练习存点。

### 在 debug 查看 ZE 僵尸进攻路线

仅在 debug 提供，game 不打包也不挂载。打开 `ze_*.bsp` 后，在 debug 左侧「地图与传送」勾选「ZE 僵尸进攻路线」（默认关闭）即可按需启用，取消勾选立即释放 HUD、可达网络、标记与计算任务。启用后只做一件事：**按真实碰撞显示从 T 起点可达的路径网络**。局部 nav 以当前 T 锚点为起点洪泛所有通过落脚/净空/高差校验的可通行边——普通步行、自然下落、跳跃都只是普通连接，不分类、不排序、不设数量上限、不追求跳跃捷径；可达的启用 T 传送门把其出口作为新起点并入同一张网，继续洪泛直到闭合。地面用青色线/点标出全部可达格点与边，紫色线标出可达传送连接；HUD 仅显示 T 起点、当前目标与「可达路径 · N 格 / M 边 · 目标可达/尚未连通」。跳跃物理参数（跳高/重力/地速）仍跟随 debug「物理与体型」面板实时设置；每 500 ms 低频扫描，动态碰撞稳定 350 ms 后重算，状态/目标变化立即重建。地图开局常开的传送区不作出生点；蹲行、梯子、移动载具不做自动建模。详见 [ZE 路线指引](docs/ze-route-guide.md)。

### 用 debug 复现问题

在顶栏选择运行模式，也可以把参数加在 debug 地址末尾，例如 `http://127.0.0.1:8080/web/?mode=viewer`。

| 顶栏选项 | debug 地址参数 | 用途 |
|---|---|---|
| 完整调试 | 默认或 `?mode=debug` | 调物理参数，检查碰撞、实体和轨迹，录制输入 |
| 模拟 game | `?mode=game` | 从 game 的默认设置开始，复现玩法与练习问题 |
| 模拟 viewer | `?mode=viewer` | 按 viewer 的操作导入、定位和跟随（展开调试工具可操作全部观察项） |

**模拟时要保留现场，点「展开调试工具」。** 展开和收起都沿用当前会话。看录像时可以先暂停，再检查当前帧和跟随对象。

切换模式会重新加载页面。两种模拟都不读取独立 game 或 viewer 的个人偏好。模拟中的设置和练习存点只在当前页有效，刷新、切换模式或「重开模拟」都会清空临时数据。

### 三端画面设置

| 入口 | 可直接调节的渲染项 |
|---|---|
| 完整 debug | 26 项，包括近裁面缩放、渲染距离、雾和光照排查项 |
| game | 6 项：视野 (FOV)、亮度（曝光）、画质档、暗部提升（γ）、模型光照、硬件抗锯齿 (AA) |
| viewer | 4 项：在 game 的视野 (FOV)、亮度（曝光）、画质档三项基础上增加光照模式 |

按[共享渲染规格](src/renderer-shared/config/render-panel-spec.ts)的设置 ID 计数，滑块与数字框合算一项。性能预设、飞行参数和 HUD 另计。在 game 按 `M` 打开面板，在「性能优化」页选择预设。

game 按引擎和地图规则运行物理。需要调重力、加速或碰撞箱时，使用 debug 的「完整调试」模式。

## 从源码启动

准备 Node.js（CI 用 22）、npm、Rust、`wasm32-unknown-unknown` 目标、`wasm-pack` 和 Binaryen 的 `wasm-opt`。将命令行工具加入 `PATH`。在仓库根执行，以下以 game 为例。

```sh
npm ci
npm run hooks:install
npm run build --workspace apps/game
npm run dev --workspace apps/game
```

前两条在首次克隆时运行一次。启动其他入口时，把后两条里的 `apps/game` 换成 `apps/debug` 或 `apps/viewer`，再打开上表中的地址。`dev` 提供静态服务，改完代码后需重新构建。

Windows 也可以双击对应工程的 `dev.cmd`，它会重建并打开浏览器。打包、验证与问题反馈见[贡献指南](CONTRIBUTING.md)。仓库作业规则见 [AGENTS.md](AGENTS.md)，漏洞报告见[安全政策](SECURITY.md)。

## 第三方组件与许可

- [@unsurf/cs-movement](https://github.com/unsurf/cs-movement) — 移动物理引擎（已修改），Apache-2.0，见 [NOTICE](src/phys/NOTICE)
- [vmdl](https://codeberg.org/icewind/vmdl) — Source 模型解析（已修改），MIT，见 [LICENSE](src/vendor/vmdl/LICENSE)
- [rust-lzma](https://github.com/meh/rust-lzma) — LZMA 解压（已修改），WTFPL，见 [Cargo.toml](src/vendor/lzma/Cargo.toml)
- [three.js](https://threejs.org/) — 3D 渲染，MIT

WebSurf 采用 [MIT 许可](LICENSE) © 2026 WebSurf contributors。
