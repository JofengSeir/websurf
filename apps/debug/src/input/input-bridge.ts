/** 配置与状态桥：把面板参数、重生/传送/死亡阈值及地图 convar 同步给主线程单权威物理。 */

import type { PhysWorld } from '../../pkg/websurf_wasm.js';
import type { PhysicsSnapshotMessage } from '../../../../src/debug-tools/types.js';
import { BaseInputBridge } from '../../../../src/ts-shared/app/input-bridge-base.js';
import type { RuntimeConfig } from '../config/index.js';
import { applyConfigPatch } from '../config/index.js';
import { buildDebugPredictionParams } from '../../../../src/debug-tools/physics/prediction-params.js';
import { PhysicsParams } from '../../../../src/debug-tools/physics/physics-params.js';
import { PHYSICS_PARAM_DEFAULTS } from '../../../../src/ts-shared/phys/param-defaults.js';
import type { RendererMain } from '../renderer/renderer-main.js';

/** 面板参数与碰撞箱的唯一主线程实例；面板改动即时写渲染物理并回传快照。 */
export class InputBridge extends BaseInputBridge<RuntimeConfig, RendererMain> {
  private readonly physicsParams: PhysicsParams;

  constructor(
    renderer: RendererMain,
    config: RuntimeConfig,
    private readonly onSnapshot: (snapshot: PhysicsSnapshotMessage) => void,
  ) {
    super(renderer, config);
    // 面板默认碰撞箱跟随 player 段。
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

  sendSetPhysicsParam(name: string, value: number | boolean): void {
    this.physicsParams.setParam(name, value);
    this.emitSnapshot();
  }

  sendResetPhysicsParam(name?: string): void {
    this.physicsParams.resetParam(name);
    this.emitSnapshot();
  }

  /** 面板/地图覆盖后的跳跃物理快照，供 ZE 路线与玩家用同一份跳高、重力、地速验证可达跳跃。 */
  getJumpSimulationParams(): { apexHu: number; gravity: number; maxHorizontalSpeed: number } {
    const values = new Map(this.physicsParams.snapshot().map(p => [p.name, p.value]));
    const num = (name: string, fallback: number): number => {
      const value = values.get(name);
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    };
    const apexHu = Math.max(1, num('jumpHeight', PHYSICS_PARAM_DEFAULTS.jumpHeight));
    const gravity = Math.max(1, num('gravity', PHYSICS_PARAM_DEFAULTS.gravity));
    const maxHorizontalSpeed = Math.max(0, num('maxSpeed', PHYSICS_PARAM_DEFAULTS.maxSpeed));
    return { apexHu, gravity, maxHorizontalSpeed };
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

  /** 回传当前 `physics-snapshot`（含参数与碰撞箱来源），供面板渲染。 */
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
