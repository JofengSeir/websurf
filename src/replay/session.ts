/** 回放会话：一次「导入 → 播放」的全部私有状态。 */

import type { ReplaySceneHost } from './visuals.js';
export type { ReplaySceneHost };
type ViewerScene = ReplaySceneHost;
import type { ReplayHeaderMeta, Sample, Track } from './types.js';
import { ReplayPlayer } from './player.js';
import { ReplayVisuals } from './visuals.js';
import { Timeline } from './timeline.js';
import type { TimelineProfile } from './timeline.js';
import { ReplayMetaPanel } from './support/replaymeta.js';

/** 会话种类：记录（Shavit `.replay`）/ 录像（Source `.dem`）。 */
export type SessionKind = 'replay' | 'demo';

/** 两条链路的能力档 —— 全仓唯一一处声明「哪种会话有哪些控件 / 画哪些叠加带」。 */
export const SESSION_PROFILES: Record<SessionKind, TimelineProfile> = {
  replay: {
    clock: 'run',
    frameStep: true,
    step: 'frame',
    abRange: true,
    runZone: true,
    personZones: false,
  },
  demo: {
    clock: 'wall',
    frameStep: false,
    step: 'tick',
    abRange: false,
    runZone: false,
    personZones: true,
  },
};

export class ReplaySession {
  /** 本会话的主时钟、区间、轨道集与视角模式。 */
  readonly player = new ReplayPlayer();
  /** 本会话的 3D 呈现（轨迹线 / tick 点 / 幽灵 / 起终点标记）。 */
  readonly visuals: ReplayVisuals;
  /** 本会话的底部时间轴（自己一份 DOM，挂在 `host` 里）。 */
  readonly timeline: Timeline;
  /** 时间轴容器元素（遥测的按键簇挂进记录会话这一个）。 */
  readonly timelineRoot: HTMLElement;
  /** 头部信息条；只有记录会话有（录像的元信息由录像页看板自己展示）。 */
  readonly meta: ReplayMetaPanel | null;

  /** 本会话当前是否上场（决定 3D 对象显隐与是否推进主时钟）。 */
  private active = false;
  /** 上一次 sync 时的「轨道数:跟随 id」（变化 ⇒ 多轨时把窗口收到正在看的那一条）。 */
  private lastWindowKey = '';

  constructor(
    readonly kind: SessionKind,
    scene: ViewerScene,
    /** dock 里本会话的容器（带 `.session-pane`，切换时切 `.active`）。 */
    private readonly host: HTMLElement,
    timelineRoot: HTMLElement,
    metaRoot: HTMLElement | null,
  ) {
    this.timelineRoot = timelineRoot;
    this.visuals = new ReplayVisuals(scene);
    this.timeline = new Timeline(timelineRoot, this.player, this.visuals, SESSION_PROFILES[kind]);
    this.meta = kind === 'replay' && metaRoot ? new ReplayMetaPanel(metaRoot) : null;
    this.visuals.setActive(false);
  }

  get isActive(): boolean {
    return this.active;
  }

  /** 本会话是否已有可播放的内容：记录 = 至少一条轨道；录像 = 已解析出整段时长（`sessionLength`）或已有轨道。为真时时间轴可见、可拖、可播放 —— 录像「载入完但还没点任何人」也在其中。 */
  get ready(): boolean {
    return this.kind === 'demo'
      ? this.player.sessionLength > 0 || !this.player.tracks.isEmpty
      : !this.player.tracks.isEmpty;
  }

  /** 本会话的上场标记（`host.classList` 上的 `.active`，样式在 `apps/viewer/web/styles.css`）。 */
  activate(): void {
    if (this.active) return;
    this.active = true;
    this.host.classList.add('active');
    this.timeline.setReady(this.ready);
    // 上场才响应快捷键：两条时间轴各绑一份 window keydown，下场的那条必须闭嘴（见 Timeline.setOnStage）
    this.timeline.setOnStage(true);
    this.visuals.setActive(true, this.player.sampleAll(), this.player.mode, this.player.tracks.followId);
  }

  /** 下场：只停表，不销毁任何东西。 */
  deactivate(): void {
    if (!this.active) return;
    this.active = false;
    this.host.classList.remove('active');
    this.timeline.setOnStage(false);
    this.player.pause();
    this.visuals.setActive(false);
  }

  /** 轨道增删 / 跟随切换 / 会话长度变化后同步：3D、时间轴可见性与读数、信息条。 */
  sync(): void {
    // 多轨时窗口跟着「正在看的那条」走：否则 rec + replay 同时载入时进度条按最长轨道显示，
    // 短的那条被压扁。只在跟随目标真的变了时收窗一次，避免每帧改用户设的 A-B 区间。
    const tracks0 = this.player.tracks.tracks;
    const windowKey = tracks0.length + ':' + this.player.tracks.followId;
    if (windowKey !== this.lastWindowKey) {
      this.lastWindowKey = windowKey;
      this.player.focusFollowWindow();
    }
    const tracks = this.player.tracks.tracks;
    this.visuals.setTracks(tracks);
    if (this.active) {
      this.visuals.setActive(true, this.player.sampleAll(), this.player.mode, this.player.tracks.followId);
    }
    this.timeline.setReady(this.ready);
    this.meta?.setTracks(this.player.tracks.follow);
  }

  /** 本会话的全部轨道（只读视图，供外部内省）。 */
  get tracks(): readonly Track[] {
    return this.player.tracks.tracks;
  }

  /** 跟随轨道的 `.replay` 头部元信息；录像会话恒 `null`。 */
  metaOfFollow(): ReplayHeaderMeta | null {
    return this.player.tracks.follow?.clip.meta ?? null;
  }

  /** 帧循环：推进主时钟并刷新本会话的 3D 呈现。只有活动会话会被调用。 */
  tick(dt: number): void {
    this.player.update(dt);
    this.visuals.update(this.player.sampleAll(), this.player.mode, this.player.tracks.followId);
  }

  /** 第一人称相机要跟随的采样；不在第一人称 / 没有轨道 / 不在场时返回 `null`（相机交回自由飞行）。 */
  cameraSample(): Sample | null {
    if (!this.active) return null;
    if (this.player.mode !== 'first' || !this.player.clip) return null;
    return this.player.sample();
  }
}
