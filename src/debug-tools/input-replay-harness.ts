/** debug 端确定性输入回放控制器与全局 `__wsInput` 调试 API（不进入 game / viewer 产物）。 */

import {
  InputPlayer,
  InputRecorder,
  INPUT_REPLAY_SCHEMA,
  type InputReplayMeta,
} from './input-recorder.js';

export interface InputReplayRendererLike {
  replayDtS: number | null;
  setPredictionParams(params: Record<string, unknown>): void;
  setPredictionHull(halfWidth: number, standHeight: number, duckHeight: number): void;
  resetTo(pos: [number, number, number], yaw?: number, pitch?: number): void;
  restoreFullPhysState(json: string): boolean;
  setPredictionState(
    px: number,
    py: number,
    pz: number,
    yaw: number,
    pitch: number,
    vx: number,
    vy: number,
    vz: number,
    onGround: boolean,
  ): void;
  syncCameraToCurrentState(): void;
  setReplayMode(on: boolean): void;
  clearPendingInput(): void;
  getCurrentState(): {
    pos: { x: number; y: number; z: number };
    yaw: number;
    pitch: number;
    vel: { x: number; y: number; z: number };
    onGround: boolean;
  } | null;
  isReplayMode(): boolean;
  feedInput(dx: number, dy: number, keys: number): void;
  captureReplayState(): unknown;
  captureFullPhysState(): string | null;
  setManualSteps(n: number): void;
}

export interface InputReplayBridgeLike {
  sendConfig(section: string, patch: Record<string, unknown>): void;
  sendSetHull(hull: { halfWidth: number; standHeight: number; duckHeight: number }): void;
}

export interface InputReplayHarnessDeps {
  getRenderer: () => InputReplayRendererLike | null;
  getInputBridge: () => InputReplayBridgeLike | null;
  getMapName: () => string;
  isPointerLocked: () => boolean;
  resetKeyboard: () => void;
  reloadForTest: () => Promise<unknown>;
}

export interface ReplayFrameOutput {
  dx: number;
  dy: number;
  keys: number;
  feed: boolean;
}

export interface InputReplayHarness {
  isReplaying(): boolean;
  takeSynthetic(): { dx: number; dy: number; keys: number } | null;
  stepReplayFrame(now: number): ReplayFrameOutput;
  finishIfExhausted(): void;
  installGlobalApi(): void;
}

/** 构造确定性输入回放控制器，供 debug 主循环与无头验证脚本 `__wsInput` 共用。 */
export function createInputReplayHarness(deps: InputReplayHarnessDeps): InputReplayHarness {
  const replayCapture = new InputRecorder();
  replayCapture.setAlwaysOn(true);
  const inputPlayer = new InputPlayer();

  let inputReplaying = false;
  let replayCaptureArmed = false;
  let replayLoopFrames = 0;
  let lastFedReplayIndex = -2;
  let playbackMeta: Partial<InputReplayMeta> = {};
  let replayTickWait = 0;
  let externalReplayClock = false;
  let lastSeedRestored = false;
  const syntheticQueue: Array<{ dx: number; dy: number; keys: number }> = [];

  const enqueueSynthetic = (dx: number, dy: number, keys: number): void => {
    syntheticQueue.push({ dx, dy, keys });
  };

  const takeSynthetic = (): { dx: number; dy: number; keys: number } | null => {
    return syntheticQueue.length > 0 ? syntheticQueue.shift() ?? null : null;
  };

  /** 对齐回放起点：把 meta 里的物理参数、碰撞箱与起点状态写回主线程渲染物理。 */
  const armReplay = (meta: Partial<InputReplayMeta>): boolean => {
    const renderer = deps.getRenderer();
    if (!renderer) return false;
    const init = meta.initialState;
    if (!init) return false;
    const bridge = deps.getInputBridge();
    if (meta.physics && Object.keys(meta.physics).length > 0) {
      renderer.setPredictionParams(meta.physics);
      bridge?.sendConfig('physics', meta.physics);
    }
    if (meta.hull) {
      renderer.setPredictionHull(meta.hull.halfWidth, meta.hull.standHeight, meta.hull.duckHeight);
      bridge?.sendSetHull(meta.hull);
    }
    renderer.resetTo([init.pos.x, init.pos.y, init.pos.z], init.yaw, init.pitch);
    const seedRestored = typeof meta.physSeed === 'string' && meta.physSeed.length > 0
      ? renderer.restoreFullPhysState(meta.physSeed)
      : false;
    if (!seedRestored) {
      renderer.setPredictionState(
        init.pos.x, init.pos.y, init.pos.z,
        init.yaw, init.pitch,
        init.vel.x, init.vel.y, init.vel.z,
        init.onGround,
      );
    }
    renderer.syncCameraToCurrentState();
    lastSeedRestored = seedRestored;
    renderer.setReplayMode(true);
    renderer.clearPendingInput();
    return true;
  };

  /** 结束回放：交还设备输入并退出回放模式（可重复调用）。 */
  const endPlayback = (): void => {
    inputReplaying = false;
    replayCaptureArmed = false;
    inputPlayer.stop();
    const renderer = deps.getRenderer();
    renderer?.setReplayMode(false);
    renderer?.clearPendingInput();
  };

  /** 开始回放（`__wsInput.play` 走这里）。 */
  const startPlayback = (deterministic = true): boolean => {
    if (!inputPlayer.counts().total) return false;
    if (inputReplaying) endPlayback();
    const init = playbackMeta.initialState;
    if (!init) {
      console.warn('[input-recorder] 该录制缺少 meta.initialState（起点状态）→ 无法对齐起点，拒绝回放。');
      return false;
    }
    const currentMap = deps.getMapName();
    if (playbackMeta.mapFile && currentMap && playbackMeta.mapFile !== currentMap) {
      console.warn(
        `[input-recorder] 录制地图 ${playbackMeta.mapFile} ≠ 当前地图 ${currentMap}——回放结果不可信。`,
      );
    }
    if (deps.isPointerLocked()) document.exitPointerLock();
    deps.resetKeyboard();
    if (!armReplay(playbackMeta)) return false;
    if (deterministic) inputPlayer.playDeterministic();
    else inputPlayer.playRealtime();
    externalReplayClock = false;
    inputReplaying = true;
    replayCaptureArmed = true;
    replayCapture.clear();
    replayTickWait = 0;
    lastFedReplayIndex = -2;
    return true;
  };

  /** 载入录制 JSON 到回放器（不自动开始；由 `__wsInput.play` 开始）。 */
  const loadPlaybackFromJson = (text: string, override?: Partial<InputReplayMeta>): number => {
    const parsed = (typeof text === 'string' ? JSON.parse(text) : text) as {
      meta?: Partial<InputReplayMeta>;
      schema?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('不是合法 JSON 对象');
    if (parsed.schema !== INPUT_REPLAY_SCHEMA) {
      throw new Error(`schema 不符：期望 ${INPUT_REPLAY_SCHEMA}，实际 ${String(parsed.schema)}`);
    }
    inputPlayer.load(parsed);
    playbackMeta = { ...(parsed.meta ?? {}), ...(override ?? {}) };
    return inputPlayer.counts().total;
  };

  /** 逐帧确定性回放：推进一帧 → 等渲染主循环消费完该帧再结算。 */
  const replayAdvanceAndWait = (): Promise<Record<string, unknown>> => {
    externalReplayClock = true;
    if (!inputReplaying) return Promise.resolve({ frame: null, done: true, reason: 'not-playing' });
    if (replayTickWait > 0) return Promise.resolve({ frame: null, done: false, reason: 'busy' });
    const r = inputPlayer.stepReplay(1 / 64);
    if (!r.frame) return Promise.resolve({ frame: null, done: true, reason: 'exhausted' });
    const renderer = deps.getRenderer();
    if (renderer) renderer.replayDtS = r.dtS;
    const frame = { t: r.frame.t, dx: r.frame.dx, dy: r.frame.dy, keys: r.frame.keys };
    replayTickWait = 1;
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const st = deps.getRenderer()?.getCurrentState() ?? null;
          resolve({
            frame,
            dtS: r.dtS,
            index: r.index,
            total: r.total,
            done: r.done,
            state: st
              ? { pos: st.pos, yaw: st.yaw, pitch: st.pitch, vel: st.vel, onGround: st.onGround }
              : null,
          });
        });
      });
    });
  };

  const stepReplayFrame = (now: number): ReplayFrameOutput => {
    const renderer = deps.getRenderer();
    const canAdvance = !renderer || renderer.replayDtS === null;
    const stepped =
      inputPlayer.isSampleClock() && !externalReplayClock && canAdvance
        ? inputPlayer.stepReplay(1 / 64)
        : null;
    const f = stepped ? stepped.frame : inputPlayer.next(inputPlayer.sampleNow());
    let dx: number;
    let dy: number;
    let keys: number;
    if (f) {
      dx = f.dx;
      dy = f.dy;
      keys = f.keys;
      if (renderer) renderer.replayDtS = stepped ? stepped.dtS : inputPlayer.frameDt(1 / 64);
    } else {
      dx = 0;
      dy = 0;
      keys = 0;
    }
    let feed = true;
    const idx = inputPlayer.state().index;
    if (idx === lastFedReplayIndex) {
      feed = false;
    } else if (replayCaptureArmed) {
      replayCapture.record(now, dx, dy, keys, stepped ? stepped.dtS : inputPlayer.frameDt(1 / 64));
      replayLoopFrames++;
    }
    if (idx !== lastFedReplayIndex) lastFedReplayIndex = idx;
    if (replayTickWait > 0) replayTickWait--;
    return { dx, dy, keys, feed };
  };

  const finishIfExhausted = (): void => {
    if (inputReplaying && inputPlayer.isExhausted()) endPlayback();
  };

  const installGlobalApi = (): void => {
    (globalThis as unknown as { __wsInput?: Record<string, unknown> }).__wsInput = {
      isPlaying: (): boolean => inputReplaying,
      load: (text: string, meta?: Partial<InputReplayMeta>): number => loadPlaybackFromJson(text, meta),
      play: (deterministic = true): boolean => startPlayback(deterministic),
      stopPlay: (): void => endPlayback(),
      tickReplay: replayAdvanceAndWait,
      counts: (): Record<string, unknown> => ({
        playing: inputReplaying,
        playerIndex: inputPlayer.state().index,
        playerTotal: inputPlayer.state().total,
        skipped: inputPlayer.state().skipped,
        captureFrames: replayCapture.counts().frames,
        replayLoopFrames,
        seedRestored: lastSeedRestored,
        replayMode: deps.getRenderer()?.isReplayMode() ?? false,
        syntheticPending: syntheticQueue.length,
      }),
      captureText: (): string => replayCapture.toJson({ capturedAt: new Date().toISOString() }),
      setPlaybackMeta: (patch: Partial<InputReplayMeta>): void => {
        playbackMeta = { ...playbackMeta, ...patch };
      },
      pushSynthetic: (v: { dx?: number; dy?: number; keys?: number }): void =>
        enqueueSynthetic(v.dx ?? 0, v.dy ?? 0, v.keys ?? 0),
      feedDeviceInput: (v: { dx?: number; dy?: number; keys?: number }): void => {
        deps.getRenderer()?.feedInput(v.dx ?? 0, v.dy ?? 0, v.keys ?? 0);
      },
      clearSynthetic: (): number => {
        const n = syntheticQueue.length;
        syntheticQueue.length = 0;
        return n;
      },
      renderer: (): unknown => deps.getRenderer(),
      progress: (): { index: number; total: number; skipped: number; deterministic: boolean } => {
        const s = inputPlayer.state();
        return {
          index: s.index,
          total: s.total,
          skipped: s.skipped,
          deterministic: inputPlayer.isSampleClock(),
        };
      },
      replayState: (): unknown => deps.getRenderer()?.captureReplayState() ?? null,
      physSeed: (): string | null => deps.getRenderer()?.captureFullPhysState() ?? null,
      seedPhys: (json: string): boolean => deps.getRenderer()?.restoreFullPhysState(json) ?? false,
      setManualSteps: (n: number): void => deps.getRenderer()?.setManualSteps(n),
      setReplayMode: (on: boolean): void => deps.getRenderer()?.setReplayMode(on),
      reloadForTest: (): Promise<unknown> => deps.reloadForTest(),
    };
  };

  return {
    isReplaying: () => inputReplaying,
    takeSynthetic,
    stepReplayFrame,
    finishIfExhausted,
    installGlobalApi,
  };
}
