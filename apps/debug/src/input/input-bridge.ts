/**
 * 配置与状态桥：把面板参数、重生/传送/死亡阈值及地图 convar 同步给主线程单权威物理。
 *
 * 与 game 端同形：不持有 Worker，也不保存物理实例——参数管理器（`PhysicsParams`）
 * 直接写渲染器持有的 `PhysWorld`，每次变更后把同一份快照回传面板。
 */

import type { PhysWorld } from '../../pkg/websurf_wasm.js';
import type { PhysicsSnapshotMessage } from '../worker/worker-types.js';
import type { RuntimeConfig } from '../config.js';
import { applyConfigPatch } from '../config.js';
import { buildDebugPredictionParams } from '../physics/prediction-params.js';
import { PhysicsParams } from '../physics/physics-params.js';
import type { RendererMain } from '../renderer/renderer-main.js';

/** 面板参数与碰撞箱的唯一主线程实例；面板改动即时写渲染物理并回传快照。 */
export class InputBridge {
  private readonly physicsParams: PhysicsParams;

  constructor(
    private readonly renderer: RendererMain,
    private readonly config: RuntimeConfig,
    private readonly onSnapshot: (snapshot: PhysicsSnapshotMessage) => void,
  ) {
    // 面板默认碰撞箱跟随 player 段；共享 `DEFAULT_HULL` 只留给旧 Worker（D3 删除）。
    this.physicsParams = new PhysicsParams({
      halfWidth: config.player.radius,
      standHeight: config.player.standHeight,
      duckHeight: config.player.duckHeight,
    });
    this.physicsParams.onTickRateChange = (rate) => this.renderer.setPhysicsTickRate(rate);
  }

  /** 主线程物理世界建好后绑定：重放面板覆盖（含 tickRate 与碰撞箱）并刷新面板。 */
  attachWorld(phys: PhysWorld | null): void {
    this.physicsParams.attach(phys);
    this.syncRendererHull();
    this.emitSnapshot();
  }

  /** 配置段同步：先合并到运行时 config，再把同一份结果写进渲染物理。 */
  sendConfig(section: keyof RuntimeConfig, patch: Record<string, unknown>): void {
    applyConfigPatch(this.config, section, patch);

    if (section === 'player') {
      // 面板手动碰撞箱优先；否则跟随 player 段（半径/站立/蹲下高度）。
      this.syncRendererHull();
      return;
    }

    if (section === 'optimize') return;

    this.renderer.setPredictionParams(buildDebugPredictionParams(this.config));
    // config 先写全量参数，再重放面板覆盖：手动/地图值优先于配置默认值。
    this.physicsParams.attach(this.renderer.getPhysWorld());
    this.syncRendererHull();
  }

  sendRespawn(): void {
    this.renderer.respawn();
  }

  sendTeleport(target: number): void {
    this.renderer.teleportToSpawn(target);
  }

  sendTeleportToPos(pos: [number, number, number], yaw?: number): void {
    this.renderer.teleportToPos(pos, yaw);
  }

  sendSetDeathThreshold(value: number): void {
    this.renderer.setDeathY(value);
  }

  sendSetPhysicsParam(name: string, value: number | boolean): void {
    this.physicsParams.setParam(name, value);
    this.emitSnapshot();
  }

  sendResetPhysicsParam(name?: string): void {
    this.physicsParams.resetParam(name);
    this.emitSnapshot();
  }

  sendSetHull(hull: { halfWidth: number; standHeight: number; duckHeight: number }): void {
    this.physicsParams.setHull(hull);
    this.syncRendererHull();
    this.emitSnapshot();
  }

  sendResetHull(): void {
    this.physicsParams.resetHull();
    this.syncRendererHull();
    this.emitSnapshot();
  }

  sendSetAutoRestoreHull(enabled: boolean): void {
    this.physicsParams.autoRestoreHull = enabled;
    this.physicsParams.attach(this.renderer.getPhysWorld());
    this.syncRendererHull();
    this.emitSnapshot();
  }

  /** 地图 `servercommand` 映射出的物理参数：记「地图」来源并刷新面板。 */
  sendSetMapPhysicsParam(name: string, value: number | boolean): void {
    this.physicsParams.setParamFromMap(name, value);
    this.emitSnapshot();
  }

  /** 把面板碰撞箱（手动优先）同步到渲染器的可视化/回放记录，避免只改 PhysWorld。 */
  private syncRendererHull(): void {
    const state = this.physicsParams.getHullState();
    if (state.source === 'manual') {
      this.renderer.setPredictionHull(state.hull.halfWidth, state.hull.standHeight, state.hull.duckHeight);
      return;
    }
    const p = this.config.player;
    this.renderer.setPredictionHull(p.radius, p.standHeight, p.duckHeight);
  }

  /** 回传与 Worker 时代同形的 `physics-snapshot`，面板渲染逻辑无需分叉。 */
  private emitSnapshot(): void {
    const hullState = this.physicsParams.getHullState();
    this.onSnapshot({
      type: 'physics-snapshot',
      params: this.physicsParams.snapshot().map((p) => ({
        name: p.name,
        value: p.value,
        source: p.source,
      })),
      hull: {
        halfWidth: hullState.hull.halfWidth,
        standHeight: hullState.hull.standHeight,
        duckHeight: hullState.hull.duckHeight,
        source: hullState.source,
        isDefault: hullState.isDefault,
      },
      autoRestoreHull: this.physicsParams.autoRestoreHull,
    });
  }
}
