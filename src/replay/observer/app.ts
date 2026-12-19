/** WebSurf-viewer — BSP 地图预览 + Shavit `.replay` 记录回放 + Source `.dem` 录像回放。 */

import { installCloseGuard } from '../../ts-shared/dom/close-guard.js';
import { createMapReloadScheduler } from '../../ts-shared/app/map-reload.js';
import { createDprWatcher } from '../../ts-shared/dom/dpr-watcher.js';
import { createLoadingOverlay } from '../../ts-shared/dom/loading-overlay.js';
import { RENDER_REV } from '../../renderer-shared/scene/render-session.js';
import { DEG2RAD, FLY_SPEED } from '../support/constants.js'; import { installPoseEntry, cameraPoseOf, feetFromCameraPose } from '../../renderer-shared/camera/pose-entry.js';
import { ViewerScene } from './core/scene.js';
import { FlyCam } from './core/fly.js';
import { resolveInitialSpawn } from './core/spawn.js';
import type { ResolvedSpawn, SpawnSource } from './core/spawn.js';
import type { Pose } from '../support/pose.js';
import { humanizeBspError, loadBspFile } from './core/bsp.js';
import type { ObserverBindings, BspLoadResult } from './core/bsp.js';
import type { EntitySystem } from '../../ts-shared/entity/entity-system.js';
import type { PlayerState, Vec3 } from '../../ts-shared/entity/types.js';
import { attachEntitySystem } from '../../ts-shared/entity/attach.js';
import { DEFAULT_HULL_MAXS, DEFAULT_HULL_MINS, type RawPlayerState } from '../../ts-shared/entity/host.js';
import { sniffFileKind } from '../support/filekind.js';
import { checkField, el, qs, section } from '../support/dom.js';
import { Hud } from './ui/hud.js';
import { MapPanel } from './ui/mapinfo.js';
import type { WorldBox } from './ui/mapinfo.js';
import { TelemetryHud } from './ui/telemetry.js';
import { DemoMetaStrip } from './ui/demometa.js';
import { ChatOverlay } from './ui/chatoverlay.js';
import { ReplayImporter } from '../importer.js';
import { ReplayPanel } from '../panel.js';
import { DemoPanel } from '../demopanel.js';
import { ReplaySession } from '../session.js';
import type { SessionKind } from '../session.js';
import { ComparePanel } from '../compare/panel.js';
import { CompareSession, type CompareSide } from '../compare/session.js';
import { CompareDock } from '../compare/dock.js';
import { DirectorFollowCam } from '../compare/follow-cam.js';
import { TopbarContrast } from './ui/topbar-contrast.js';
import { looksLikeShavitReplay, SHAVIT_SNIFF_BYTES } from '../shavit-replay.js';
import { defaultRule, unionBbox } from '../types.js';
import { bindTwoStepReset, buildRenderPanel, createRenderPanelApi } from '../../renderer-shared/config/render-panel-ui.js';
import { applyRenderDebugSwitches, readRenderPrefs } from '../../renderer-shared/config/render-prefs.js';
import {
  productOptimize,
  OPTIMIZE_PRESETS,
  mergeOptimizeFlags,
  matchOptimizePreset,
  setOptimizeFlags,
  type OptimizeFlags,
} from '../../renderer-shared/config/optimize-flags.js';
import type { Track } from '../types.js';
import { installDeployFreshness } from '../../ts-shared/app/deploy-freshness.js';

import { preferences } from '../../ts-shared/app/profile.js';
import shell from './shell.html' with { type: 'text' };
import styles from './styles.css' with { type: 'text' };

/** 两个宿主共用文件分派、观察相机、实体与回放时间轴，WASM 由端注入。 */
export function startObserver(bindings: ObserverBindings, inspect = false, simulate = false): void {
  const style = document.createElement('style');
  style.textContent = styles;
  document.head.append(style);
  document.body.innerHTML = shell;
  installDeployFreshness();

  const canvas = document.getElementById('game') as HTMLCanvasElement | null;
  if (!canvas) throw new Error('canvas#game 未找到');
  const gameCanvas: HTMLCanvasElement = canvas;

  // 部署环境状态提示：viewer 不做通道选择（无物理、不需要 SharedArrayBuffer），只打印该状态供核对；
  // debug / game 的入口用同一标志决定走共享内存通道还是 postMessage 回退。
  const crossOriginIsolatedViewer =
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
  console.log(
    `[viewer] crossOriginIsolated=${crossOriginIsolatedViewer}` +
      (crossOriginIsolatedViewer ? '' : '（viewer 无物理，不依赖此状态——仅作部署环境参考）'),
  );

  const hud = new Hud();
  if (inspect) applyRenderDebugSwitches(readRenderPrefs().debug);

  let scene: ViewerScene;
  try {
    scene = new ViewerScene(gameCanvas, bindings.mosaic_decode);
  } catch (e) {
    hud.showFatal(
      '无法创建 WebGL 渲染上下文（' + (e instanceof Error ? e.message : String(e)) + '）。\n' +
        '常见原因：浏览器禁用了 WebGL / 硬件加速未开启 / 显卡驱动过旧。',
    );
    throw e;
  }

  /** 跨屏 DPR 变化（浏览器不派发 resize）：共享轮询器每 30 帧读一次，变了按新 dpr 重设画布尺寸。 */
  const dprWatcher = createDprWatcher((dpr) => {
    if (scene.renderer.getPixelRatio() !== Math.min(dpr, 2)) scene.resize(gameCanvas);
  });

  const fly = new FlyCam(); installPoseEntry({ applyPose: (p) => { fly.setPose({ pos: [p.pos[0], feetFromCameraPose(p)[1], p.pos[2]], ang: [p.yawDeg, p.pitchDeg] }); }, readPose: () => cameraPoseOf(scene.camera), releasePose: () => {} }, 'viewer');
  fly.attach(gameCanvas);
  fly.onLockError = () => hud.flashStatus('鼠标锁定失败，请再点击一次画布重试');

  /** 通用 Source 实体运行期：viewer 无玩家物理，用自由相机/回放相机的脚底位姿作玩家状态。副作用走观测模式（只上报不施加），详见 `src/ts-shared/entity/attach.ts`。 */
  const playerStateFromRaw = (raw: RawPlayerState): PlayerState => ({
    origin: [raw.posX, raw.posY, raw.posZ],
    velocity: [raw.velX ?? 0, raw.velY ?? 0, raw.velZ ?? 0],
    angles: [raw.pitch ?? 0, raw.yaw ?? 0, 0],
    hullMins: [...DEFAULT_HULL_MINS] as Vec3,
    hullMaxs: [...DEFAULT_HULL_MAXS] as Vec3,
    onGround: raw.onGround ?? false,
    alive: raw.alive ?? true,
  });
  let entitySystem: EntitySystem | null = null;
  function setupEntitySystem(entityIoJson?: string): void {
    entitySystem?.dispose();
    entitySystem = attachEntitySystem({
      entityIoJson,
      getPlayerState: () => {
        const p = fly.getPose();
        return playerStateFromRaw({ posX: p.pos[0], posY: p.pos[1], posZ: p.pos[2], yaw: p.ang[0], pitch: p.ang[1] });
      },
    });
  }

  // 侧栏与标签页 / 底部 dock（两个会话各一层）
  const sidebarEl = qs('sidebar');
  const dockEl = qs('dock');
  const telemetryEl = qs('telemetry');
  const loadingOverlayEl = qs('loadingOverlay');
  const sidebarToggle = qs<HTMLButtonElement>('sidebarToggle');
  const topbarButtons = ['helpBtn', 'sidebarToggle', 'cinemaToggle']
    .map((id) => qs(id))
    .filter((node): node is HTMLElement => node !== null);
  const topbarContrast = new TopbarContrast(scene.renderer, gameCanvas, topbarButtons);

  const guideBuildRevEl = qs('guideBuildRev');
  const viewerBuildRevBtn = qs<HTMLButtonElement>('viewerBuildRev');
  const viewerBuildRevTextEl = qs('viewerBuildRevText');
  if (guideBuildRevEl) {
    guideBuildRevEl.textContent = RENDER_REV;
    guideBuildRevEl.title = RENDER_REV;
  }
  if (viewerBuildRevTextEl) {
    viewerBuildRevTextEl.textContent = RENDER_REV;
    viewerBuildRevTextEl.title = RENDER_REV;
  }
  let revCopiedTimer = 0;
  viewerBuildRevBtn?.addEventListener('click', () => {
    void navigator.clipboard?.writeText(RENDER_REV).catch(() => {});
    viewerBuildRevBtn.classList.add('copied');
    window.clearTimeout(revCopiedTimer);
    revCopiedTimer = window.setTimeout(() => {
      viewerBuildRevBtn.classList.remove('copied');
    }, 1200);
  });

  sidebarToggle?.addEventListener('click', () => {
    const hidden = sidebarEl?.classList.toggle('hidden') ?? false;
    sidebarToggle.classList.toggle('active', !hidden);
    dockEl?.classList.toggle('full', hidden);
    // 速度 HUD 锚点跟随可视区域：面板收起 → 全屏居中
    telemetryEl?.classList.toggle('full', hidden);
    loadingOverlayEl?.classList.toggle('full', hidden);
  });

  // 两个回放会话
  /** 记录会话的容器 = `#session-replay`（内含信息条 `#replayMeta` 与时间轴 `#timeline`）。 */
  const dockFallback = (what: string): HTMLElement => { console.error(`[viewer] 面板容器缺失：${what} 降级为脱离文档的元素（检查 web/index.html 的对应 id）`); return document.createElement('div'); };
  const sessions: Record<SessionKind, ReplaySession> = {
    replay: new ReplaySession(
      'replay',
      scene,
      qs('session-replay') ?? dockFallback('session-replay'),
      qs('timeline') ?? dockFallback('timeline'),
      qs('replayMeta'),
    ),
    demo: new ReplaySession(
      'demo',
      scene,
      qs('session-demo') ?? dockFallback('session-demo'),
      qs('timelineDemo') ?? dockFallback('timelineDemo'),
      null,
    ),
  };

  /** 当前上场的回放会话：帧循环、相机与 HUD 读数都只读它。 */
  type ActiveSessionKind = SessionKind | 'compare';
  let activeKind: ActiveSessionKind = 'replay';
  function activeSession(): ReplaySession | null {
    return activeKind === 'compare' ? null : sessions[activeKind];
  }

  // 遥测 HUD（速度读数 + 按键簇）速度读数挂顶层 `#telemetry`（定位由 CSS 决定），按键簇挂记录会话那条时间轴的右列 —— `.dem` 的 `Clip.buttons` 恒 `null`
  const telemetry = new TelemetryHud(
    telemetryEl ?? dockFallback('telemetry'),
    sessions.replay.timelineRoot,
  );
  // 速度 HUD 给底部 dock 让位：把 dock 实际高度写进 CSS 变量，dock 折叠 / 展开时自动更新。
  if (dockEl && telemetryEl && typeof ResizeObserver !== 'undefined') {
    const syncDockHeight = (): void => {
      telemetryEl.style.setProperty('--dock-h', Math.ceil(dockEl.getBoundingClientRect().height) + 'px');
    };
    syncDockHeight();
    new ResizeObserver(syncDockHeight).observe(dockEl);
  }

  // 录像信息条（`#demoInfo`，录像会话 dock 上层）：录像侧独有的展示位，内容来自 `.dem` 解析产物
  // （由 `demoPanel` 的 `onParsed` 推入）。与记录会话的 `#replayMeta` 是两个元素、两个写者 ——
  // 记录条归 `ReplaySession` 的 `ReplayMetaPanel`，两者互不触碰对方的容器。
  const demoInfo = new DemoMetaStrip(qs('demoInfo') ?? dockFallback('demoInfo'));

  // 画面左下角的对话浮层（`#chatOverlay`）：只显示录像「当前这一刻」附近的几条聊天
  // （15 秒淡出 / 同屏最多 5 条 / 超出丢最早那条 / 最底下是最晚的）。数据由 `onParsed` 一次性推入，
  // 时间由帧循环推进（见 `frame`）；`bottom` 由它按 `#dock` 高度动态让位。
  const chatOverlay = new ChatOverlay(qs('chatOverlay') ?? dockFallback('chatOverlay'), qs('dock'));

  /** 速度读数的显隐跟随当前上场会话有没有内容（比对会话使用底部比对栏与当前帧表，不显示单轨速度）。 */
  function syncTelemetry(): void {
    const s = activeSession();
    telemetry.setTracks(s !== null && s.ready);
  }

  // 独立双轨比对会话（VW-03 侧栏 + 单层比对底栏 + 3D 双模型/偏差连线）
  const compareSession = new CompareSession(scene, qs('session-compare') ?? dockFallback('session-compare'));
  const compareDock = new CompareDock(qs('compareDock') ?? dockFallback('compareDock'), compareSession);
  const directorCam = new DirectorFollowCam();
  directorCam.attach(gameCanvas, () => activeKind === 'compare' && compareSession.followSide !== null);
  let lastFollowSide: CompareSide | null = null;
  compareSession.subscribe(() => {
    const next = compareSession.followSide;
    if (next !== lastFollowSide) {
      if (next !== null) {
        const pose = compareSession.getFollowPose();
        if (pose) directorCam.beginFollow(pose, scene.camera, lastFollowSide !== null);
      } else {
        directorCam.reset();
      }
      lastFollowSide = next;
    }
  });
  const comparePane = qs('pane-compare');
  let activeTabName = 'map';

  async function importCompareSlotFile(side: CompareSide, file: File): Promise<void> {
    const kind = await sniffFileKind(file);
    if (kind !== 'replay' && kind !== 'rec') {
      await routeFile(file);
      return;
    }
    hud.hideGuide();
    hud.flashReplayStatus(`正在导入比对槽位 ${side}：${file.name}…`, 8000);
    try {
      const result = await importer.import(file, defaultRule(), file.name, (phase, done, total) => {
        if (phase === 'parse' && total > 1) {
          hud.flashReplayStatus(`解析 ${file.name}… ${Math.round((done / total) * 100)}%`, 8000);
        }
      });
      compareSession.setSlotClip(side, result.clip, file.name);
      hud.flashReplayStatus('');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      hud.flashReplayStatus(`槽位 ${side} 导入失败：${msg}`, 6000);
    }
  }

  const comparePanel = comparePane
    ? new ComparePanel(comparePane, compareSession, {
        onImportSlotFile: importCompareSlotFile,
        getReplayTracks: () => sessions.replay.tracks,
        onFocusCamera: (pose) => applyPose(pose),
      }, gameCanvas)
    : null;
  fly.onLockChange = (locked) => comparePanel?.setPointerLocked(locked);
  fly.shouldInterceptCanvasClick = (e) => (
    directorCam.consumeJustDragged()
    || (activeKind === 'compare' && (comparePanel?.tryHandleCanvasClick(e.clientX, e.clientY) ?? false))
  );

  /** 会话状态变化后的统一收尾：同步本会话的 3D / 时间轴 / 信息条，并按需刷新全局遥测显隐。 */
  function syncSession(kind: SessionKind): void {
    sessions[kind].sync();
    if (kind === 'replay') comparePanel?.refreshReplaySources();
    if (activeKind === kind) syncTelemetry();
  }

  /** 会话上场（唯一的状态切换原语；`deactivate` 对已下场的会话是空操作）。 */
  function setActiveSession(kind: ActiveSessionKind): void {
    if (activeKind !== kind) {
      if (activeKind === 'compare') compareSession.deactivate();
      else sessions[activeKind].deactivate();
    }
    activeKind = kind;
    if (kind === 'compare') {
      compareSession.activate();
      compareDock.refresh();
    } else {
      sessions[kind].activate();
      sessions[kind].timeline.refresh();
    }
    for (const t of tabButtons) {
      const dt = t.dataset.tab;
      if (dt === 'replay' || dt === 'demo' || dt === 'compare') {
        t.classList.toggle('session-live', dt === kind);
      }
    }
    syncTelemetry();
    // 对话浮层只在录像会话上场时露面（记录链路没有对话数据；数据留着，切回来立刻恢复）。
    chatOverlay.setShown(kind === 'demo');
  }

  // 标签页
  const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'));
  const tabPanes = Array.from(document.querySelectorAll<HTMLElement>('.tabpane'));

  /** 唯一的 tab 切换点：切到工作模式会切换会话，切到「地图 / 显示」保持当前会话不变。 */
  function switchTab(name: string): void {
    activeTabName = name;
    for (const t of tabButtons) t.classList.toggle('active', t.dataset.tab === name);
    for (const pane of tabPanes) pane.classList.toggle('active', pane.id === `pane-${name}`);
    if (name === 'replay' || name === 'demo' || name === 'compare') setActiveSession(name);
    if (name !== 'map' && sidebarEl?.classList.contains('hidden')) {
      sidebarEl.classList.remove('hidden');
      sidebarToggle?.classList.add('active');
      dockEl?.classList.remove('full');
      telemetryEl?.classList.remove('full');
      loadingOverlayEl?.classList.remove('full');
    }
  }

  for (const tab of tabButtons) {
    tab.addEventListener('click', () => {
      const name = tab.dataset.tab;
      if (name) switchTab(name);
    });
  }

  function activateTab(name: string): void {
    switchTab(name);
  }

  // 地图信息 / 出生点
  const mapPane = qs('pane-map');

  /** 当前地图包围盒（记录轨迹地图贴合检查用）。 */
  let currentBox: WorldBox | null = null;

  function applyPose(pose: Pose): void {
    fly.setPose(pose);
  }

  const mapPanel =
    mapPane &&
    new MapPanel(
      mapPane,
      (pose) => {
        // 回放中相机由活动会话驱动，出生点跳转不抢镜头（想自由观察请切第三人称）
        const s = activeSession();
        if (s?.cameraSample()) {
          hud.flashStatus('当前处于第一人称回放，请先切到第三人称（自由观察）再跳转出生点', 4000);
          return;
        }
        applyPose(pose);
      },
    );

  // 启动时先渲染一次「无地图」空态：`MapPanel` 的两个子渲染都有「尚未加载地图」的占位分支，需要有调用点在启动时走到它们，否则「出生点导航」分节只有标题、底下为空。
  mapPanel?.setMap(null, null);

  // 记录会话（Shavit `.replay`）
  const importer = new ReplayImporter();
  const replay = sessions.replay;
  const replayPane = qs('pane-replay');
  let replayPanel: ReplayPanel | null = null;

  /** 地图贴合检查，合并成一条 HUD 提醒（只写 `#replayStatus`；用户未必停在记录页，故走跨面提醒）。 */
  function updateReplayMapStatus(): void {
    const tracks = replay.player.tracks.tracks;
    if (tracks.length === 0) {
      hud.setReplayStatus('');
      return;
    }
    const msgs: string[] = [];

    if (currentBox) {
      const pad = 512;
      const outside = tracks.filter((t) => {
        const b = t.clip.bbox;
        return (
          b.max[0] < currentBox!.min[0] - pad ||
          b.min[0] > currentBox!.max[0] + pad ||
          b.max[1] < currentBox!.min[1] - pad ||
          b.min[1] > currentBox!.max[1] + pad ||
          b.max[2] < currentBox!.min[2] - pad ||
          b.min[2] > currentBox!.max[2] + pad
        );
      });
      if (outside.length > 0) {
        const b = unionBbox(outside.map((t) => t.clip.bbox));
        msgs.push(
          `${outside.map((t) => `「${t.name}」`).join('、')}完全落在地图包围盒外` +
            `（bbox min ${tip(b.min)} / max ${tip(b.max)}）`,
        );
      }
    }

    hud.setReplayStatus(msgs.length > 0 ? '⚠ ' + msgs.join('；') : '');
  }

  function tip(a: [number, number, number]): string {
    return `${a[0].toFixed(0)},${a[1].toFixed(0)},${a[2].toFixed(0)}`;
  }

  if (replayPane) {
    replayPanel = new ReplayPanel(replayPane, importer, replay.player, {
      // 选错文件就改送：记录页的文件框只收 `.replay`，但用户在系统对话框里可以切「所有文件」
      // 硬选一份 `.dem`/`.bsp` ——本面板按内容复核后交回 `routeFile`，由它切到对应页面
      // 由 `routeFile` 按内容改送，避免 `.dem` 在记录页被解析成普通轨道。
      onForeignFile: (f) => void routeFile(f),
      onClip: (clip, _warnings, replaceId) => {
        hud.hideGuide();
        // 改映射/变换后的重新导入 → 替换那条轨道（保留配色/显隐/偏移）；换文件才追加
        let track: Track | null = null;
        if (replaceId && replay.player.tracks.replaceClip(replaceId, clip)) {
          track = replay.player.tracks.tracks.find((t) => t.id === replaceId) ?? null;
        }
        if (!track) track = replay.player.addTrack(clip);
        // 看记录默认第一人称跟随（有轨道后第三人称需手动切回）
        replay.player.mode = 'first';
        syncSession('replay');
        replayPanel?.refreshTracks();
        updateReplayMapStatus();
        return track.id;
      },
      onClearAll: () => {
        replay.player.clearTracks();
        syncSession('replay');
        replayPanel?.refreshTracks();
        hud.setReplayStatus('');
      },
      // 轨道属性变化（显隐 / 偏移 / 跟随 / 重命名）：TrackPanel 自己重绘列表，这里重建 3D、时间轴与信息条
      onTracksChanged: () => syncSession('replay'),
      onStatus: (text) => {
        // 回放域临时消息（导入进度 / 工具结果）走 HUD 提醒行；'' 立即恢复持久内容
        hud.flashReplayStatus(text, 8000);
      },
    });
  }

  // 录像会话（Source `.dem`）
  // 独立于记录会话：`.dem` 给不出定长位姿，录像面板是「时间线 + 玩家标注 + 详情」，不复用轨迹列表布局。
  const demo = sessions.demo;
  // 用户拖进度条的通报：录像会话那条时间轴的滑杆一动就记时刻（见 `userSeekAt` 的说明）。
  // 只挂录像会话 —— 记录（`.replay`）链路没有「按区间换绑视角」这回事，不需要让方向。
  demo.timeline.onUserSeek = () => {
    userSeekAt = performance.now();
  };
  const demoPane = qs('pane-demo');
  /** 录像会话自己建的那条轨道 id：点选是「切换看谁」，复用它做替换（见 `onClip`）。 */
  let demoTrackId: string | null = null;
  /** 该轨道当前呈现的实体号（取自 `clip.id` 尾段）——改名时用它判断该不该改。 */
  let demoTrackEntity: number | null = null;
  /** 自动跟随视角：录像载入后为真 —— 播放头进入谁的活跃区间就切到谁。用户自己点人后置假。 */
  let autoFollow = false;
  /** 自动跟随当前锁定的实体号（null = 还没锁定）。 */
  let autoFollowEntity: number | null = null;
  /** 用户最后一次亲手拖进度条的时刻（`performance.now`）。 */
  let userSeekAt = 0;
  /** 已为「看着的那个人」跳过的重进时刻（tick）——同一段只跳一次。 */
  let autoFollowSkippedTo: number | null = null;
  /** 本次 `pickEntity` 是否由自动跟随发起。 */
  let autoPickInFlight = false;

  const demoPanel = demoPane
    ? new DemoPanel(demoPane, {
        rule: () => defaultRule(),
        // 选错文件就改送：录像页的文件框只收 `.dem`，但用户在系统对话框里可以切「所有文件」
        // 硬选一份 `.replay`/`.bsp` ——本面板按内容复核后交回 `routeFile`，由它切到对应页面。
        onForeignFile: (f) => void routeFile(f),
        // 面板文件框选中的文件也交给 `routeFile`：与拖放同一条入口（先清 tab 状态再 load）。
        onRequestLoad: (f) => void routeFile(f),
        // 录像的秒/tick 交给它自己的时间轴（逐 tick 微调）
        onTickRate: (sec) => demo.timeline.setTickInterval(sec),
        // 名称轮换：把当前播放位置换算成 tick 交给面板 —— 记录机器人会沿用同一个人物改名显示当前记录的关卡，故名字必须按 tick 取。
        currentTick: (): number => Math.round(demo.player.time * (demoPanel?.tickRate() ?? 1)),
        // 悬停录像面板某一行 ⇒ 在进度条上画出那一行的活跃区间；移开清除。
        // 只动录像会话那条时间轴，记录会话那条完全不受影响。
        onHoverSpan: (spans) => demo.timeline.setHighlight(spans),
        // tick 点按人物切换：落到录像会话那条轨道上（录像会话有自己的 3D 呈现实例）。
        onTickToggle: (_entity: number, on: boolean) => {
          if (demoTrackId) demo.visuals.setTickNodesVisibleFor(demoTrackId, on);
        },
        // 信息条的名字要跟着播放头走：`.dem` 的记录机器人会显示「当前记录的关卡」，
        // 而轨道名在建轨道那一刻定死 ⇒ 面板检测到「跟随中那个人」改名时通知这里：
        // 改轨道名 + `syncSession('demo')` 重渲染（未真变时 rename 返回假，跳过刷新）。
        onWhoName: (entity: number, name: string) => {
          if (!demoTrackId || entity !== demoTrackEntity) return;
          if (demo.player.tracks.rename(demoTrackId, name)) syncSession('demo');
        },
        // 录像信息条（底部 dock 上层，`#demoInfo`）：把解析产物交给录像会话那条信息条 ——
        // `.dem` 独有的服务器身份 / 天空盒 / 协议 / 事件 / 实体流规模 / 字符串表 / 包走读。
        // 它只写录像会话容器里的那个元素，记录会话的 `#replayMeta` 由 `ReplayMetaPanel` 管。
        onParsed: (result, file, rosterCount) => {
          if (result) hud.hideGuide();
          // 换文件先拆旧状态：上一份录像建的轨道、跟随实体、人物带/跳转带都属于上一份数据，
          // 不清掉的话第二份会继续用旧实体号去查位姿（表现为视角/人物带错位、甚至看起来"没加载"）。
          if (demoTrackId) {
            demo.player.removeTrack(demoTrackId);
            demoTrackId = null;
          }
          demoTrackEntity = null;
          autoFollowEntity = null;
          autoFollowSkippedTo = null;
          demo.timeline.setActiveSpan(null);
          demo.timeline.setJumpSpan(null);
          demoInfo.set(result ? { fileName: file.name, result, rosterCount } : null);
          // 画面左下角的对话浮层：数据就是同一份解析产物里的 `chat`（每条带 tick），
          // 在这里一次性换算成会话内秒交给浮层；解析失败（`result === null`）⇒ 清空
          // （清空这一步不能交给 `feedChatOverlay`：面板里还留着上一份的 `result`）。
          if (!result) {
            chatOverlay.set(null);
            return;
          }
          // 过滤（面板上那四个勾选框）走 `feedChatOverlay` —— 它取的是面板过滤后的那一份。
          feedChatOverlay();
        },
        // 勾选框变了 ⇒ 浮层跟着换一份（浮层与侧栏列表必须同一口径，否则「滤掉了却还在飘」）。
        onChatFilter: () => feedChatOverlay(),
        // 面板要动播放头时走这里：点花名册一行、播放头又不在该身份任何区间内时，
        // 面板算出「下一段开头」交来这里；播放态不动。
        onSeek: (sec) => demo.player.seek(sec),
        /** 点了一条过关记录 ⇒ 跳到那一跑。 */
        onRecordJump: (toSec, _announceSec, player, level, durationSec) => {
          const who = player.trim();
          // 按名字找人走面板的别名表：服务器改过名的人（记录里是旧名 / 聊天里带前缀）。
          // 按字符串相等会找不到，点了记录只跳时间、不切视角。
          const entity = who.length > 0 ? (demoPanel?.resolveEntityByName(who) ?? null) : null;
          const row = entity !== null ? demoPanel?.roster(0).find((p) => p.entity === entity) : undefined;
          // 顺序不能反：先切视角、最后再定位播放头。
          if (row && row.hasTrack) {
            autoPickInFlight = true;
            demoPanel?.pickEntity(row.entity);
            autoPickInFlight = false;
          }
          demo.player.seek(toSec);
          hud.flashStatus(
            `跳到 ${player || '这一跑'}${level ? ' · ' + level : ''} 的起点 ${fmtClock(toSec)}` +
              `（播报 − ${durationSec.toFixed(3)} 秒 − 5 秒缓冲）`,
          );
        },
        // 行尾按钮：把这一跑标进进度条并跳到它的起点。
        onRecordSpan: (toSec, announceSec, player, level, durationSec) => {
          // 进度条上把这一跑画出来（落点 → 播报时刻）；播放头走过它就消失（帧循环负责清）。
          demo.timeline.setJumpSpan({
            from: toSec,
            to: announceSec,
            title:
              `这一跑 ${player || '这一跑'}${level ? ' · ' + level : ''}：用时 ${durationSec.toFixed(3)} 秒` +
              `（播报 ${fmtClock(announceSec)} − 用时 − 5 秒缓冲 = ${fmtClock(toSec)}）` +
              ' —— 播放头走过这一段它就消失',
          });
          // 跳到这一跑起点（播放态不动，与跳转那条同一规矩）
          demo.player.seek(toSec);
          hud.flashStatus(
            `标出这一跑 ${fmtClock(toSec)} → ${fmtClock(announceSec)}，已跳到起点` +
              `（${player || '这一跑'}${level ? ' · ' + level : ''}，用时 ${durationSec.toFixed(3)} 秒 + 5 秒缓冲）`,
          );
        },
        onLoaded: () => {
          // 无轨道也能播放/暂停：把录像总时长写进本会话播放器的时长兜底
          // （否则载入完 play 直接返回）。它只影响录像会话，记录会话的总长仍由自己的轨道决定。
          demo.player.sessionLength = demoPanel?.totalSeconds() ?? 0;
          syncSession('demo');
          // 载入完成后从 0s 开始播，并按播放头自动跟随视角：不预先跳到任何人，而是播到谁的区间就切到谁 —— 先是最早那位，再往后遇到第一位真人时自动切到真人。
          autoFollow = true;
          demo.player.seek(0);
          demo.player.play();
        },
        // 点选有轨迹的一行 → 建轨道 + 切第一人称 + 立刻播放
        onClip: (clip) => {
          // 点选是「切换看谁」，不是「再叠一条」：复用同一条录像轨道替换内容，避免每次点击多出一条轨道。
          if (!autoPickInFlight) autoFollow = false;
          let track: Track | null = demoTrackId ? (demo.player.tracks.tracks.find((t) => t.id === demoTrackId) ?? null) : null;
          if (track && demo.player.tracks.replaceClip(track.id, clip, clip.name)) {
            // 替换成功：沿用原 id
          } else {
            track = demo.player.addTrack(clip);
            demoTrackId = track.id;
          }
          // 给这条录像轨道写上「当前这个人」的颜色：录像复用同一条轨道（切人只换数据），
          // 轨道色不会自己变，必须由这里按人物写入 —— 否则所有人共用第一个人的颜色。
          // 写入后，3D 里的轨迹线与面板色点取自同一个值（同一张 `TRACK_PALETTE`、同一取模口径）。
          const demEntity = Number(clip.id.split(':').pop());
          demoTrackEntity = demEntity;
          const demColor = demoPanel?.colorFor(demEntity) ?? track.color;
          demo.player.tracks.setColor(track.id, demColor);
          demoPanel?.setTrackColor(demColor);
          demo.player.followTrack(track.id);
          demo.player.mode = 'first';
          syncSession('demo');
          const start = clip.count > 0 ? clip.t[0] : 0;
          const end = clip.count > 0 ? clip.t[clip.count - 1] : 0;
          // 条上画出「当前视角人物」的活跃区间（录像会话时间轴的 `.tl-zone-active`）。
          // 按身份给全部区间：同一个人会中途退出又进来（两段甚至更多），压成一段会把那个断口抹掉；
          // 拿不到身份行时退回这条轨道自己的区间（那是「这条轨迹在这段时间有位姿」的口径）。
          const who = demoPanel?.identityAtTick(demEntity, Math.round(demo.player.time * demoPanel.tickRate())) ?? demoPanel?.rosterFor(demEntity);
          // 人物带画连接区间（在服务器上），不是只画有位姿的段：被连踢的几次重连各只有几秒、
          // 且没有位姿，只画 spans 会在进度条上完全消失。
          const whoSpans = who === null || who === undefined ? null : who.connected.length > 0 ? who.connected : who.spans.length > 0 ? who.spans : null;
          demo.timeline.setActiveSpan(
            clip.count > 0
              ? whoSpans
                ? whoSpans.map((sp): [number, number] => [
                    demoPanel?.secondsAt(sp.from) ?? 0,
                    demoPanel?.secondsAt(sp.to) ?? 0,
                  ])
                : [[start, end]]
              : null,
          );
          // 时间怎么动：当前时间早于他进服时刻 ⇒ 跳到他进服那一刻（否则要空等他几十分钟）；当前时间在他活跃区间内 ⇒ 不动时间，只换视角（即「播放期间点击不要回到区间开头重播」）；
          if (demoTrackId) demo.visuals.setTickNodesVisibleFor(demoTrackId, demoPanel?.tickVisibleFor(demEntity) ?? true);
          if (demo.player.time < start || demo.player.time > end) demo.player.seek(start);
          // 只有「用户自己点人」那一次才自动开播（`autoPickInFlight` 为假）。
          if (!demo.player.playing && !autoPickInFlight) demo.player.play();
        },
      })
    : null;

  // BSP 加载
  const bspFileInput = qs<HTMLInputElement>('bspFile');
  /** 引导层「导入记录 / 录像」用的隐藏输入。 */
  const importFileInput = qs<HTMLInputElement>('importFile');
  /** 首访卡片上的两个选择按钮（`label.filebtn`，靠 `for` 转发到隐藏 input）；`guideBtns` 用于切换 busy 态。 */
  const guideBtns = Array.from(document.querySelectorAll<HTMLElement>('#guide .filebtn'));

  let bspLoading = false;

  /** 已装载的地图名。 */
  let loadedMapName = '';

  /** 加载中：首访卡两个按钮 / 地图页「更换地图」都进 busy 态（`.busy` = 半透明 + 禁点）。 */
  function setLoadBusy(busy: boolean): void {
    for (const b of guideBtns) b.classList.toggle('busy', busy);
    mapPanel?.setLoadBusy(busy);
    if (bspFileInput) bspFileInput.disabled = busy;
  }

  /** 最近一次载入的 BSP（面板重载类项改完要重建它）。 */
  let lastBspFile: File | null = null;
  /** 面板「重载类」项改完后的重建计时器（250 ms 内多次写入只重建一次）。 */

  /** 重载类面板项改完后自动重建地图。 */
  const mapReloader = createMapReloadScheduler({
    getFile: () => lastBspFile,
    onNoMap: () => hud.flashStatus('面板已改；当前未载入地图，载入后生效', 5000),
    onReload: (file) => loadBsp(file),
  });
  function scheduleMapReload(): void {
    mapReloader.schedule();
  }

  const loadingOverlay = createLoadingOverlay(() => ({
    overlay: loadingOverlayEl,
    sub: document.getElementById('loadingSub'),
    fill: document.getElementById('loadingFill'),
    stage: document.getElementById('loadingStage'),
    pct: document.getElementById('loadingPct'),
  }));

  async function loadBsp(file: File): Promise<void> {
    lastBspFile = file;
    if (bspLoading) return;
    bspLoading = true;
    // 关闭确认（Ctrl+W）在这里就武装：与 game 的 `handleLoadBsp`、debug 的 `routeFile` 同口径（两边都在解析之前赋值）。
    loadedMapName = file.name;
    displayPanelHandle?.sync(); // 顶部「未载入地图」状态行随之收起
    setLoadBusy(true);
    hud.hideGuide();
    loadingOverlay.show(file.name);
    const prevStatus = hud.statusText(); // 换图失败后要还原的旧地图摘要
    try {
      hud.setStatus(`正在解析 ${file.name}（主线程 BSP 解析）…`);
      const result: BspLoadResult = await loadBspFile(bindings, file, (stage) => {
        hud.setStatus(`${file.name} · ${stage}…`);
        loadingOverlay.advance(stage);
      });
      loadingOverlay.advance('构建渲染场景 (GLB)');
      await scene.mountGlb(result.glbBytes, result.skyboxTexture, { fogParams: result.fogParams, skyCamera: result.skyCamera, pvsJson: result.pvsJson, mosaicManifest: result.mosaicManifest, entityIoJson: result.entityIoJson ?? null });
      loadingOverlay.advance('装配实体与视角');
      setupEntitySystem(result.entityIoJson);

      const box = scene.worldBox();
      if (box && Number.isFinite(box.min.x)) {
        currentBox = {
          min: [box.min.x, box.min.y, box.min.z],
          max: [box.max.x, box.max.y, box.max.z],
        };
      } else {
        currentBox = null;
      }
      // 初始视角回退需要几何 bbox，故必须在 worldBox 之后解析；面板 ★ 推荐标记与初始视角同源
      // （都走 resolveInitialSpawn 这一个入口）。
      const init = resolveInitialSpawn(result.spawnPoints, result.primary, currentBox);
      mapPanel?.setMap(result, currentBox, init?.index);
      loadedMapName = file.name; // 与换图入口同口径（守卫在交文件时就已武装，这里只是重复一次同名赋值）
      updateReplayMapStatus();

      const glbKb = Math.round(result.glbBytes.byteLength / 1024);
      applyInitialPose(init);
      hud.setStatus(
        `${file.name}：${result.meta.magic ?? 'VBSP'}，${result.meta.num_brushes ?? 0} brushes，` +
          `${result.spawnPoints.length} 出生点，GLB ${glbKb} KB${initialPoseNote(init)}`,
      );
      loadingOverlay.finish();
    } catch (e) {
      loadingOverlay.hide();
      const [human, raw] = humanizeBspError(e);
      console.error('[viewer] BSP 加载失败:', e);
      if (!scene.hasModel()) {
        hud.setStatus(`BSP 加载失败：${human}`);
        hud.showGuide();
        hud.showGuideError(human, raw);
      } else {
        // 换图失败：临时提示 5s，然后还原旧地图的常驻摘要（不把「正在解析」卡在状态行）
        hud.setStatus(prevStatus);
        hud.flashStatus(`新地图加载失败：${human}`, 5000);
      }
    } finally {
      bspLoading = false;
      setLoadBusy(false);
    }
  }

  /** 本次地图的初始视角来源（window.viewer.map.pose 内省用）。 */
  let lastSpawnSource: SpawnSource | null = null;

  /** 应用初始视角。来源解析收敛在 `resolveInitialSpawn` 单点：出生点实体 → bbox 内的 `info_teleport_destination` → bbox 中心高位俯瞰（后者的 `index` 为 −1）。 */
  function applyInitialPose(init: ResolvedSpawn | null): void {
    lastSpawnSource = init?.source ?? null;
    if (init) applyPose({ pos: init.pos, ang: init.ang });
  }

  /** HUD 状态行的初始视角注记：正常命中出生点不加注，回退路径说明来源。 */
  function initialPoseNote(init: ResolvedSpawn | null): string {
    if (!init) return '（无出生点，初始视角不变）';
    switch (init.source) {
      case 'teleport-dest':
        return '（无玩家出生点，初始视角 = 传送目标）';
      case 'bbox-vantage':
        return '（无可用出生点，初始视角 = 包围盒高位俯瞰）';
      default:
        return '';
    }
  }

  bspFileInput?.addEventListener('change', () => {
    const file = bspFileInput.files?.[0];
    bspFileInput.value = '';
    if (file) {
      void loadBsp(file);
    }
  });
  // 引导层第二条按钮走的输入：不预设类型，一律按内容分派
  importFileInput?.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    importFileInput.value = '';
    if (file) void routeFile(file);
  });
  // 首访卡按钮不需要 click 转发：它们是 `label[for]`，浏览器原生把点击交给对应 input

  // 导入分派：按文件内容（魔数）决定去向，不看扩展名
  /** 所有导入入口的唯一分派点：拖拽、引导层的「导入记录 / 录像」、两个面板的文件框、都把手上的文件交给它；判据是文件内容（`sniffFileKind` 读文件头魔数），不是扩展名。 */
  /** 清空录像 tab 的会话状态（换 dem 时先调用，再 `demoPanel.load`）。 */
  function resetDemoSession(): void {
    demo.player.load(null);
    if (demoTrackId) {
      demo.player.removeTrack(demoTrackId);
      demoTrackId = null;
    }
    demoTrackEntity = null;
    autoFollowEntity = null;
    autoFollowSkippedTo = null;
    demo.timeline.setActiveSpan(null);
    demo.timeline.setJumpSpan(null);
    chatOverlay.set(null);
    demoInfo.set(null);
    demoPanel?.reset();
  }

  async function routeFile(file: File): Promise<void> {
    const kind = await sniffFileKind(file);
    if (kind === 'bsp') {
      await loadBsp(file);
      return;
    }
    if (kind === 'replay' || kind === 'rec') {
      if (activeTabName === 'compare') {
        await importCompareSlotFile(compareSession.nextEmptySlot(), file);
        return;
      }
      activateTab('replay');
      await replayPanel?.loadFile(file);
      return;
    }
    if (kind === 'demo') {
      // 先清空录像 tab 的旧状态，再正式载入：上一份的轨道 / 跟随实体 / 人物带 / 对话浮层 / 面板 DOM
      // 都属于上一份数据，留着会让用户看到旧详情与旧花名册（连续载入两份 .dem 时的实际表现）。
      resetDemoSession();
      activateTab('demo');
      await demoPanel?.load(file);
      return;
    }
    const msg =
      `未加载：${file.name} 不是 .bsp / .replay / .rec / .dem` +
      `（按文件头魔数识别：VBSP / {SHAVITREPLAYFORMAT} / KSF .rec / HL2DEMO）`;
    if (!scene.hasModel()) hud.showGuideError(msg);
    else hud.flashStatus(msg, 5000);
  }

  // 拖拽：按内容分派（.bsp 加载地图，.replay 载入记录，.dem 载入录像）
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    hud.setDropActive(true);
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) hud.setDropActive(false);
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    hud.setDropActive(false);
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    void routeFile(file);
  });

  // JS 接口：`globalThis.viewer`（地图内省 / 两个会话各自的内省与播放控制），供外部脚本与 headless 冒烟断言用
  /** 一个会话的只读快照 + 播放控制（两个会话形状一致，各自操作自己的播放器）。 */
  function sessionApi(kind: SessionKind): Record<string, unknown> {
    const s = sessions[kind];
    const p = s.player;
    return {
      // 内省字段（只读快照，取值即当前状态）
      kind,
      /** 本会话是否上场。 */
      active: s.isActive,
      /** 本会话是否已有可播放内容（记录 = 有轨道；录像 = 已载入整段或已有轨道）。 */
      ready: s.ready,
      trackCount: p.tracks.tracks.length,
      duration: p.duration,
      /** 录像会话的整段时长兜底；记录会话恒 0（总长完全由轨道决定）。 */
      sessionLength: p.sessionLength,
      time: p.time,
      playing: p.playing,
      /** A-B 播放区间（秒，主时钟）；`rangeEnd <= rangeStart` 表示未设区间、按整段播放。 */
      rangeStart: p.rangeStart,
      rangeEnd: p.rangeEnd,
      speed: p.speed,
      mode: p.mode,
      followId: p.tracks.followId,
      /** 场景根(`THREE.Scene`)的子节点数（冒烟断言用；两个会话的对象都在同一个场景里）。 */
      sceneObjects: scene.scene.children.length,
      /** 各轨道只读信息（id / 名 / 帧数 / 时长 / 偏移 / 显隐 / 配色 / 首帧坐标）。 */
      tracks: () =>
        p.tracks.tracks.map((t) => ({
          id: t.id,
          name: t.name,
          frames: t.clip.count,
          duration: t.clip.duration,
          offset: t.offset,
          visible: t.visible,
          color: t.color,
          firstPos:
            t.clip.count > 0
              ? ([t.clip.pos[0], t.clip.pos[1], t.clip.pos[2]] as [number, number, number])
              : ([0, 0, 0] as [number, number, number]),
        })),
      /** 跟随轨道的 `.replay` 头部元信息（Clip.meta；无轨道 / 无元信息 / 录像会话 → null）。 */
      meta: () => s.metaOfFollow(),
      // 播放控制（时间单位 = 秒，主时钟；seek 夹到当前区间 [rangeStart, rangeStop]）
      play: () => p.play(),
      pause: () => p.pause(),
      seek: (sec: number) => p.seek(sec),
      setSpeed: (x: number) => {
        p.speed = Math.max(0.1, Math.min(16, Number(x) || 1));
      },
      /** 视角模式：只有 'third' 按第三人称处理，其余入参一律落到 'first'。 */
      setMode: (m: 'first' | 'third') => {
        p.mode = m === 'third' ? 'third' : 'first';
      },
      /** 切换第一人称跟随目标；null = 回到第一条轨道。 */
      follow: (trackId: string | null) => {
        const before = p.tracks.followId;
        if (trackId === null) {
          const t0 = p.tracks.tracks[0];
          if (t0) p.followTrack(t0.id);
        } else {
          p.followTrack(trackId);
        }
        // API 跟随切换与面板 ◎ 按钮同语义：3D / 时间轴 / 信息条 / 轨迹列表都要刷新
        if (p.tracks.followId !== before) {
          syncSession(kind);
          if (kind === 'replay') replayPanel?.refreshTracks();
        }
      },
    };
  }

  (globalThis as unknown as { viewer?: unknown }).viewer = {
    /** 地图与相机位姿内省（headless 冒烟断言用；只读）。 */
    get map() {
      return {
        /** 相机脚底位姿（度）+ 本次地图初始视角来源（未加载地图时 source=null）。 */
        pose: () => {
          const p = fly.getPose();
          return {
            pos: [p.pos[0], p.pos[1], p.pos[2]] as [number, number, number],
            yawDeg: p.ang[0],
            pitchDeg: p.ang[1],
            spawnSource: lastSpawnSource,
          };
        },
        /** 当前地图几何包围盒（GLB 场景 worldBox；无地图 → null）。 */
        mapBox: (): { min: [number, number, number]; max: [number, number, number] } | null =>
          currentBox,
      };
    },
    /** 记录会话（`.replay`）内省 + 播放控制。 */
    get replay() {
      return sessionApi('replay');
    },
    /** 录像会话（`.dem`）内省 + 播放控制。 */
    get demo() {
      return sessionApi('demo');
    },
    /** 独立双轨比对会话内省 + 播放控制。 */
    get compare() {
      const p = compareSession.player;
      return {
        active: compareSession.isActive,
        ready: compareSession.ready,
        hasA: compareSession.getSlot('A') !== null,
        hasB: compareSession.getSlot('B') !== null,
        time: p.time,
        duration: p.duration,
        playing: p.playing,
        alignMode: compareSession.currentAlignMode,
        spatialTrusted: compareSession.isSpatialTrusted,
        followSide: compareSession.followSide,
        setFollow: (side: CompareSide | null) => compareSession.setFollowSide(side),
        play: () => p.play(),
        pause: () => p.pause(),
        seek: (sec: number) => compareSession.seek(sec),
        setSpeed: (x: number) => { p.speed = Math.max(0.1, Math.min(16, Number(x) || 1)); },
        swap: () => compareSession.swapSlots(),
        clear: () => compareSession.clearAll(),
      };
    },
    /** 当前上场的会话与两侧的就绪情况（切换正确性的只读内省）。 */
    get session() {
      return {
        active: activeKind,
        replay: { active: sessions.replay.isActive, ready: sessions.replay.ready, trackCount: sessions.replay.tracks.length },
        demo: { active: sessions.demo.isActive, ready: sessions.demo.ready, trackCount: sessions.demo.tracks.length },
        compare: {
          active: compareSession.isActive,
          ready: compareSession.ready,
          hasA: compareSession.getSlot('A') !== null,
          hasB: compareSession.getSlot('B') !== null,
        },
      };
    },
  };

  // URL 深链：?bsp=&replay=（.replay = Shavit 原生记录；打包部署 / 示例直开）
  async function loadUrlAssets(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const bspUrl = params.get('bsp');
    const replayUrl = params.get('replay');
    if (!bspUrl && !replayUrl) return;
    const nameOf = (u: string): string => u.split('/').pop()?.split('?')[0] ?? 'asset';
    try {
      if (bspUrl) {
        const resp = await fetch(bspUrl);
        if (!resp.ok) throw new Error(`BSP → HTTP ${resp.status}（${bspUrl}）`);
        const file = new File([await resp.arrayBuffer()], nameOf(bspUrl));
        await loadBsp(file);
      }
      if (replayUrl) {
        activateTab('replay');
        const resp = await fetch(replayUrl);
        if (!resp.ok) throw new Error(`录像 → HTTP ${resp.status}（${replayUrl}）`);
        // 深链只走 Shavit 原生 .replay：先拿原始字节嗅探，再按二进制解析，不按文本读
        const buf = await resp.arrayBuffer();
        if (!looksLikeShavitReplay(new Uint8Array(buf.slice(0, SHAVIT_SNIFF_BYTES)))) {
          throw new Error(
            `${nameOf(replayUrl)} 不是 Shavit .replay 记录（深链只支持 Shavit 原生 .replay）`,
          );
        }
        await replayPanel?.loadFile(new File([buf], nameOf(replayUrl)));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[viewer] URL 深链加载失败:', e);
      if (!scene.hasModel()) {
        hud.showGuide();
        hud.showGuideError(`URL 资源加载失败：${msg}`, String(e));
      } else {
        hud.flashStatus(`URL 资源加载失败：${msg}`, 6000);
      }
    }
  }
  void loadUrlAssets();

  // 渲染循环
  window.addEventListener('resize', () => scene.resize(gameCanvas));

  let lastNow = performance.now();
  let hudAt = 0;
  /** HUD「呈现 fps」自采样（viewer 无主线程模拟时钟 / 无 rendererMain，只显示呈现侧；计算侧不伪造）。 */
  let hudFpsAt = performance.now();
  let hudFpsFrames = 0;


  function frame(now: number): void {
    requestAnimationFrame(frame);
    dprWatcher.poll(); // 跨屏 DPR：每 30 帧读一次（变化在回调里重设画布尺寸）

    // HUD「呈现 xxxfps」——每 ~500ms 用 rAF 帧数折算（viewer 没有权威模拟时钟，
    // 计算侧读数只在 debug/game 端存在；本端只显示呈现侧，不伪造「计算 —」以外的东西）。
    hudFpsFrames += 1;
    if (now - hudFpsAt >= 500) {
      const fpsEl = document.getElementById('computeStats');
      if (fpsEl) fpsEl.textContent = `呈现 ${Math.round((hudFpsFrames * 1000) / (now - hudFpsAt))}fps`;
      hudFpsFrames = 0;
      hudFpsAt = now;
    }

    const s = activeSession();

    // 录像会话的逐帧面板刷新（只有它上场时才做）
    // 记录会话上场时这里整段不执行：花名册的在线态与名称轮换是录像页自己的事，
    // 不该在记录页白白遍历几十万条采样（本仓夹具曾因此在帧循环里做上千万次浮点运算）。
    if (s?.kind === 'demo' && demoPanel) {
      // 名称轮换：记录机器人沿用同一人物改名显示当前关卡 ⇒ 每帧按当前 tick 刷新玩家行名字。
      demoPanel.refreshNames();
      demoPanel.refreshRoster();
      // 画面左下角的对话浮层：同一帧里按当前播放头推进（15 秒淡出 / 最多 5 条 / 超出丢最早的）。
      // 只有录像会话上场时才推 —— 记录（`.replay`）没有对话数据，浮层保持空。
      chatOverlay.update(s.player.time);
      // 一次性「跳到这一跑」区间带：在进度条上把刚跳到的那一段画出来，过掉就消失；
      // 播放头走过区间的末端（+0.2s 容差）就撤掉；还在这一段里（哪怕用户往回拖了一点）就一直留着。
      const jumpSeg = demo.timeline.jumpSpanRange;
      if (jumpSeg && s.player.time > jumpSeg.to + 0.2) demo.timeline.setJumpSpan(null);

      const nowSec = s.player.time;
      const nowTick = Math.round(nowSec * demoPanel.tickRate());
      // 进度条的人物带随当前身份更新：同一实体号被先后不同玩家占用时，
      // 只按实体号取行会一直画「进场最早那条」的区间。这里每帧按 tick 查当前身份，再写活跃区间。
      if (demoTrackEntity !== null) {
        const band = demoPanel.identityAtTick(demoTrackEntity, nowTick);
        if (band) {
          const bandSpans = band.connected.length > 0 ? band.connected : band.spans;
          demo.timeline.setActiveSpan(bandSpans.map((sp): [number, number] => [demoPanel.secondsAt(sp.from), demoPanel.secondsAt(sp.to)]));
        }
      }

      // 按区间把视角绑到「正在看的那个人」此刻那一段（每帧都做，与播放/暂停、自动跟随开关无关）：
      // 进入其区间就呈现他在该区间内正在活跃的视角。
      if (demoTrackEntity !== null) {
        const seg = demoPanel.spanAt(demoTrackEntity, nowTick);
        if (seg && seg.entity !== demoTrackEntity) {
          autoFollowEntity = seg.entity;
          autoFollowSkippedTo = null; // 他在这一段里确实在场 ⇒ 允许为下一次退出再跳
          autoPickInFlight = true; // 自动换绑不算「用户自己点的」，不解除自动跟随
          demoPanel.pickEntity(seg.entity);
          autoPickInFlight = false;
        }
      }

      // 自动跟随视角的优先级：① 第一位真人的优先级最高：播放头走到他在场的时刻就切到他，并且不再被后进来的机器人抢走；② 他不在场时（还没进服，或中途退出去了）跟着「此刻真的在动」的那位，至少让观看者有点东西看。
      if (autoFollow && s?.player.playing) {
        const roster = demoPanel.roster(0);
        // 第一位真人 = 进场时刻最早、且本工程采到了位姿的那位真人（没有人选时为 null）。
        let firstHuman: { entity: number; from: number } | null = null;
        for (const p of roster) {
          if (!p.human || !p.hasTrack) continue;
          if (!firstHuman || p.from < firstHuman.from) firstHuman = { entity: p.entity, from: p.from };
        }
        // 他现在到底在不在场（逐段判断，不看行的并集区间）：真人会中途退出又进来。
        const here = firstHuman ? demoPanel.spanAt(firstHuman.entity, nowTick) : null;
        // 我们是不是「一直在看这位真人」（上一次自动跟的就是他，任一段的实体），
        // 以及他后面还会不会回来（下一段的起点）。
        const hisRow = firstHuman ? demoPanel.rosterFor(firstHuman.entity) : null;
        const watchingHim = !!hisRow && autoFollowEntity !== null && hisRow.entities.includes(autoFollowEntity);
        const nextSpan = hisRow ? (hisRow.spans.find((s) => s.from > nowTick) ?? null) : null;
        // 用户自己在动进度条（拖着滑杆，或刚拖完 0.7 秒内）⇒ 这一帧什么都不抢：不替他跳缺口、也不换去跟机器人 —— 他拖到哪儿就看哪儿。
        const dragging = demo.timeline.scrubbing || performance.now() - userSeekAt < 700;
        let want: number | null = null;
        if (dragging) {
          if (watchingHim && nextSpan) autoFollowSkippedTo = nextSpan.from;
        } else if (here) {
          want = here.entity; // ① 真人此刻在场 ⇒ 锁定他（的这一段）
          autoFollowSkippedTo = null; // 他回来了 ⇒ 允许为下一次退出再跳
        } else if (watchingHim && hisRow && nextSpan && autoFollowSkippedTo !== nextSpan.from) {
          // ② 他退出了，但我们一直在看他，而且他后面还会回来 ⇒ 不切别人：直接把播放头跳到他重进那一刻接着看（`pickEntity` → `jumpTo` 发现当前时间在他区间之外时会 `seek(那一段的起点)`），这样「一直盯着这个人看」的感觉不被打断。
          autoFollowSkippedTo = nextSpan.from;
          autoFollowEntity = nextSpan.entity;
          autoPickInFlight = true;
          demoPanel.pickEntity(nextSpan.entity);
          autoPickInFlight = false;
          hud.flashStatus(
            `已跳过 ${hisRow.name} 不在场的一段，接上他重进的 ${fmtClock(demoPanel.secondsAt(nextSpan.from))}`,
            4000,
          );
          want = null; // 已就地处理，跳过下面的通用切换
        } else {
          // ② 真人还没来 ⇒ 跟着「此刻真的在动」的那位，至少有点东西看。
          const fast = demoPanel.fastestAt(Math.round(nowSec * demoPanel.tickRate()), false);
          if (fast !== null && fast !== autoFollowEntity) {
            autoFollowEntity = fast;
            autoPickInFlight = true; // 自动挑的人不算「用户自己点的」，不解除自动跟随
            demoPanel.pickEntity(fast);
            autoPickInFlight = false;
          }
          want = null; // 已就地处理，跳过下面的通用切换
        }
        if (want !== null && want !== autoFollowEntity) {
          autoFollowEntity = want;
          autoPickInFlight = true;
          demoPanel.pickEntity(want);
          autoPickInFlight = false;
        }
      }
    }

    const dt = Math.min((now - lastNow) / 1000, 0.05); // 帧间隔（秒），上限 50 ms
    lastNow = now;

    // 只有活动会话推进主时钟并刷新 3D 呈现：其余会话停表（时间与轨道全部保留）。
    if (activeKind === 'compare') {
      compareSession.tick(dt);
    } else if (s) {
      s.tick(dt);
    }

    const sample = s ? s.cameraSample() : null;
    const followPose = activeKind === 'compare' ? compareSession.getFollowPose() : null;
    if (sample) {
      // 第一人称：相机完全由该会话驱动（鼠标视角不介入，想自由观察请切第三人称）
      fly.drivesCamera = false;
      fly.allowMove = false;
      // 同步飞行状态（含 roll）：切回第三人称 / 自由飞行时可原地接管
      fly.setWorld(
        { x: sample.pos[0], y: sample.pos[1], z: sample.pos[2] },
        sample.ang[0] * DEG2RAD,
        sample.ang[1] * DEG2RAD,
        sample.ang[2] * DEG2RAD,
      );
      fly.applyToWithRoll(scene.camera, sample.eyeHeight);
    } else if (followPose) {
      // 第三人称导播惯性跟随：由 DirectorFollowCam 驱动相机并回写 fly 位姿以保持 HUD 与退出无缝衔接
      fly.drivesCamera = false;
      fly.allowMove = false;
      fly.roll = 0;
      const delta = fly.locked ? fly.consumeMouseDelta() : ([0, 0] as const);
      const res = directorCam.update(dt, followPose, delta, fly.mouseSensScale, scene.camera);
      fly.setWorld(res.feetPos, res.yawRad, res.pitchRad, 0);
    } else {
      fly.roll = 0; // 退出回放：清掉 roll 残留，避免自由飞行相机倾斜
      fly.drivesCamera = true;
      fly.allowMove = true;
      fly.update(dt);
      fly.applyTo(scene.camera);
    }

    scene.render(now);
    if (activeKind === 'compare') {
      compareSession.visuals.renderOverlay(scene.renderer, scene.camera);
      comparePanel?.refreshHover();
    }
    topbarContrast.tick(now);

    // Source 实体运行期：与渲染同帧推进（相机位姿即玩家状态，0 延迟输出当帧消费）。
    entitySystem?.frame(dt);

    if (now - hudAt >= 80) {
      hudAt = now;
      hud.setPose(poseText(fly.getPose()));
      if (activeKind === 'compare') {
        compareDock.refresh();
        comparePanel?.updateCurrentReadout();
      } else if (s) {
        s.timeline.refresh();
        // 遥测 HUD：速度双读数（横向/竖向）+ 按键可视化（跟随轨道当前帧）。
        const follow = s.player.tracks.follow;
        const frameButtons = follow?.clip.buttons ?? null;
        const fi = s.player.indexAt(s.player.time);
        telemetry.update(s.player.sample(), frameButtons ? frameButtons[fi] ?? null : null);
      }
    }
  }

  // 出生点/位姿跳转后立刻刷新一次 HUD
  hud.setPose(poseText(fly.getPose()));
  // 启动即让记录会话上场（`#session-replay` 在 HTML 里就是 `.active`）
  replay.activate();
  syncTelemetry();
  requestAnimationFrame(frame);

  /** 秒 → `m:ss`（与录像时间轴、面板读数同一口径；用于「已跳过…接上他重进的 4:36」这类状态提示）。 */
  function fmtClock(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  /** 把面板过滤后的消息推给画面左下角的浮层（`#chatOverlay`）。 */
  function feedChatOverlay(): void {
    if (!demoPanel) {
      chatOverlay.set(null);
      return;
    }
    chatOverlay.set(demoPanel.filteredChat().map((m) => ({ t: demoPanel!.secondsAt(m.tick), text: m.text })));
  }

  /** 位姿读数行格式化（唯一实现，frame 循环与启动刷新共用）。 */
  function poseText(p: Pose): string {  return (
      `pos (${p.pos[0].toFixed(1)}, ${p.pos[1].toFixed(1)}, ${p.pos[2].toFixed(1)})  ` +
      `ang (yaw ${p.ang[0].toFixed(1)}°, pitch ${p.ang[1].toFixed(1)}°)`
    );
  }

  // 显示设置
  // 渲染项清单来自共享规格表 src/renderer-shared/config/render-panel-spec.ts，落键 vbsp:renderPrefs:viewer；
  // 导演工具、性能开关与自由飞行参数落独立键 vbsp:viewerPrefs（不与 game/debug 串端）。

  const VIEWER_PREFS_KEY = inspect ? 'vbsp:debugObserver' : 'vbsp:viewerPrefs:v2';
  const VIEWER_PREFS_VERSION = 1;

  interface ViewerPrefs {
    version: number;
    optimize: OptimizeFlags;
    flySpeed: number;
    mouseSensScale: number;
  }

  function defaultViewerPrefs(): ViewerPrefs {
    return {
      version: VIEWER_PREFS_VERSION,
      optimize: productOptimize('viewer'),
      flySpeed: FLY_SPEED,
      mouseSensScale: 1,
    };
  }

  function readViewerPrefs(): ViewerPrefs {
    const def = defaultViewerPrefs();
    try {
      const raw = preferences().getItem(VIEWER_PREFS_KEY) ?? (inspect ? null : preferences().getItem('vbsp:viewerPrefs'));
      if (!raw) return def;
      const parsed = JSON.parse(raw) as Partial<ViewerPrefs>;
      if (parsed.version !== VIEWER_PREFS_VERSION) return def;
      def.optimize = inspect ? mergeOptimizeFlags(def.optimize, parsed.optimize) : productOptimize('viewer', parsed.optimize);
      if (typeof parsed.flySpeed === 'number' && Number.isFinite(parsed.flySpeed)) {
        def.flySpeed = Math.min(3000, Math.max(100, parsed.flySpeed));
      }
      if (typeof parsed.mouseSensScale === 'number' && Number.isFinite(parsed.mouseSensScale)) {
        def.mouseSensScale = Math.min(5, Math.max(0.1, parsed.mouseSensScale));
      }
    } catch {
      /* 读取失败回落默认 */
    }
    return def;
  }

  function writeViewerPrefs(prefs: ViewerPrefs): void {
    try {
      preferences().setItem(VIEWER_PREFS_KEY, JSON.stringify(prefs));
    } catch (err) {
      console.warn('[viewer] 面板偏好保存失败:', err);
    }
  }

  /** 共享面板句柄（载图后调 sync 刷新顶部「未载图」状态行）。 */
  let displayPanelHandle: { sync: () => void; resetAll: () => void } | null = null;

  function setupDisplayPanel(): void {
    const host = document.getElementById('pane-display');
    if (!host) return;
    const prefs = readViewerPrefs();
    setOptimizeFlags(prefs.optimize);
    fly.flySpeed = prefs.flySpeed;
    fly.mouseSensScale = prefs.mouseSensScale;

    // 1. 导演工具（纯净画面 H + 复制当前机位）
    const toolsBody = section(host, '导演工具');
    const toolbar = el('div', 'vw-toolbar');
    const cinemaBtn = el('button', 'btn small', '纯净画面 (H)', {
      id: 'viewerCinemaBtn',
      type: 'button',
      title: '隐藏左上状态、速度遥测与左下聊天浮层，便于截图或录屏（快捷键 H）',
    });
    const cinemaTopBtn = document.getElementById('cinemaToggle') as HTMLButtonElement | null;
    const toggleCinema = (): void => {
      const on = document.body.classList.toggle('cinema-mode');
      cinemaBtn.classList.toggle('active', on);
      cinemaTopBtn?.classList.toggle('active', on);
    };
    cinemaBtn.addEventListener('click', toggleCinema);
    cinemaTopBtn?.addEventListener('click', toggleCinema);
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'KeyH' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as Element | null;
      if (t && typeof t.closest === 'function' && t.closest('input, textarea, select')) return;
      toggleCinema();
    });

    const copyPoseBtn = el('button', 'btn small', '复制当前机位', {
      id: 'viewerCopyPoseBtn',
      type: 'button',
      title: '把当前相机位置与偏航/俯仰角复制到剪贴板',
    });
    copyPoseBtn.addEventListener('click', () => {
      const text = poseText(fly.getPose());
      void navigator.clipboard?.writeText(text).catch(() => {});
      hud.flashStatus('已复制当前机位：' + text, 3000);
    });
    toolbar.append(cinemaBtn, copyPoseBtn);
    toolsBody.appendChild(toolbar);

    // 2. 性能与特效（预设与单项开关）
    const optBody = section(host, '性能与特效');
    const presetRow = el('div', 'vw-preset-row');
    presetRow.id = 'viewerOptPresets';
    const presetBtns = new Map<string, HTMLButtonElement>();
    const optCheckboxes = new Map<keyof OptimizeFlags, HTMLInputElement>();

    const syncOptUi = (): void => {
      for (const [key, chk] of optCheckboxes) chk.checked = prefs.optimize[key];
      const matched = matchOptimizePreset(prefs.optimize);
      for (const [id, btn] of presetBtns) btn.classList.toggle('active', id === matched);
    };
    const commitOpt = (): void => {
      setOptimizeFlags(prefs.optimize);
      writeViewerPrefs(prefs);
      syncOptUi();
    };

    for (const preset of OPTIMIZE_PRESETS) {
      const label = preset.id === 'competitive' ? '极速浏览' : preset.id === 'quality' ? '满血截图' : preset.label;
      const btn = el('button', 'btn small', label, {
        type: 'button',
        'data-preset': preset.id,
        title: preset.desc,
      });
      btn.addEventListener('click', () => {
        prefs.optimize = { ...preset.flags };
        commitOpt();
      });
      presetBtns.set(preset.id, btn);
      presetRow.appendChild(btn);
    }
    optBody.appendChild(presetRow);

    const primaryOptItems: Array<{ key: keyof OptimizeFlags; label: string; hint: string }> = [
      { key: 'predictiveBudget', label: 'PVS 前瞻与高速急转自动保帧', hint: '静置满画质，进重载区或高速旋转前主动让路' },
      { key: 'skipWaterRt', label: '简化水体（关闭实时折射/镜像）', hint: '关闭水下折射与 512² 平面镜像 RT' },
      { key: 'skipBloom', label: '关闭泛光后处理', hint: '去掉光效软晕，省深度预渲与模糊 pass' },
      { key: 'skip3dSkybox', label: '关闭 3D 天空盒', hint: '仅保留 2D 天空背景，省远景微缩场景绘制' },
      { key: 'skipDecorEffects', label: '关闭装饰粒子与光束', hint: '隐藏并暂停粒子/激光/聚光束/资产标牌' },
    ];
    if (inspect) for (const item of primaryOptItems) {
      const chk = checkField(optBody, item.label, prefs.optimize[item.key], (on) => {
        prefs.optimize[item.key] = on;
        commitOpt();
      }, item.hint);
      chk.id = 'vwOpt_' + item.key;
      chk.closest('.field')?.classList.add('diagnostic-only');
      optCheckboxes.set(item.key, chk);
    }
    syncOptUi();

    // 3. 自由飞行相机（速度 + 鼠标灵敏度倍率）
    const flyBody = section(host, '自由飞行相机');
    const bindFlySlider = (
      id: string,
      label: string,
      min: number,
      max: number,
      step: number,
      unit: string,
      getVal: () => number,
      setVal: (v: number) => void,
      defVal: number,
    ): { sync: () => void } => {
      const row = el('div', 'field rp-field');
      const lbl = el('span', 'field-label', label);
      const range = el('input', 'field-range', undefined, { id, type: 'range', min, max, step });
      const wrap = el('span', 'rp-value');
      const num = el('input', 'field-input field-num', undefined, { id: id + 'Num', type: 'number', min, max, step });
      const unitEl = el('span', 'rp-unit', unit);
      wrap.append(num, unitEl);
      const rst = el('button', 'btn small rp-reset', '默认', { type: 'button', title: '恢复默认值' });

      const sync = (): void => {
        const v = String(getVal());
        range.value = v;
        if (document.activeElement !== num) num.value = v;
        num.classList.remove('rp-invalid');
      };
      range.addEventListener('input', () => {
        const v = parseFloat(range.value);
        if (!Number.isFinite(v)) return;
        num.value = String(v);
        setVal(v);
        writeViewerPrefs(prefs);
      });
      num.addEventListener('input', () => {
        const raw = num.value.trim();
        const v = Number(raw);
        num.classList.toggle('rp-invalid', raw === '' || !Number.isFinite(v) || v < min || v > max);
      });
      num.addEventListener('change', () => {
        const v = Number(num.value);
        if (!Number.isFinite(v)) { sync(); return; }
        const clamped = Math.min(max, Math.max(min, v));
        setVal(clamped);
        writeViewerPrefs(prefs);
        sync();
      });
      rst.addEventListener('click', () => {
        setVal(defVal);
        writeViewerPrefs(prefs);
        sync();
      });
      row.append(lbl, range, wrap, rst);
      flyBody.appendChild(row);
      sync();
      return { sync };
    };

    const flySpeedSlider = bindFlySlider(
      'viewerFlySpeed',
      '飞行速度',
      100,
      3000,
      50,
      'u/s',
      () => prefs.flySpeed,
      (v) => {
        prefs.flySpeed = v;
        fly.flySpeed = v;
      },
      FLY_SPEED,
    );
    const mouseSensSlider = bindFlySlider(
      'viewerMouseSens',
      '鼠标灵敏度',
      0.1,
      5.0,
      0.05,
      '×',
      () => prefs.mouseSensScale,
      (v) => {
        prefs.mouseSensScale = v;
        fly.mouseSensScale = v;
      },
      1,
    );

    const resetViewerDisplayPrefs = (): void => {
      prefs.optimize = productOptimize('viewer');
      prefs.flySpeed = FLY_SPEED;
      prefs.mouseSensScale = 1;
      document.body.classList.remove('cinema-mode');
      cinemaBtn.classList.remove('active');
      document.getElementById('cinemaToggle')?.classList.remove('active');
      setOptimizeFlags(prefs.optimize);
      fly.flySpeed = FLY_SPEED;
      fly.mouseSensScale = 1;
      writeViewerPrefs(prefs);
      syncOptUi();
      flySpeedSlider.sync();
      mouseSensSlider.sync();
    };

    // 共享画面设置
    const rpHost = el('div');
    rpHost.id = 'viewerRenderPanel';
    host.appendChild(rpHost);

    const api = createRenderPanelApi({
      app: 'viewer',
      allowGlobalSwitches: inspect,
      hasMap: () => loadedMapName !== '',
      onPrefApplied(item, value) {
        const s = scene as ViewerScene | undefined;
        if (item.pref === 'culling.distance') s?.setCullDistance(Number(value));
        if (item.pref === 'camera.fov') s?.setFov(Number(value));
        if (item.pref === 'lighting.mode') s?.setLightingMode(value === 'texture' ? 'texture' : 'baked');
        if (item.pref === 'textureQuality') void s?.applyTextureQuality(value === 'mini' ? 'mini' : 'original');
      },
      onScheduleRebuild: () => scheduleMapReload(),
      onResetAll: () => resetViewerDisplayPrefs(),
    });
    displayPanelHandle = buildRenderPanel(rpHost, { ...api, hideResetAll: true, inspectViewer: inspect, simulate: simulate ? 'viewer' : undefined });
    const resetAllBtn = el('button', 'rp-reset-all', '重置显示与相机设置', {
      id: 'viewerResetAll',
      type: 'button',
      title: '将全部显示、性能与自由相机设置恢复为默认值',
    });
    host.appendChild(resetAllBtn);
    bindTwoStepReset(resetAllBtn, {
      idleText: '重置显示与相机设置',
      confirmText: '确认重置?',
      doneText: '已重置 ✓',
      onConfirm: () => {
        displayPanelHandle?.resetAll();
        hud.flashStatus('已重置全部显示与相机设置', 3000);
      },
    });
  }

  setupDisplayPanel();

  // 关闭确认兜底（Ctrl+W 防误关）浏览器不允许页面用 keydown preventDefault 拦截 Ctrl+W 这类浏览器快捷键，但 beforeunload 可以：标签页关闭 / 刷新 / 离开前弹原生确认框
  installCloseGuard(() => ({
    hasMap: loadedMapName !== '',
    hasSession: sessions.replay.ready || sessions.demo.ready || compareSession.ready,
  }));
}
