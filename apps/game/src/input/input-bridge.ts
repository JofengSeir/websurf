/**
 * 配置与状态桥：把面板参数、重生/传送/死亡阈值及地图 convar 同步给主线程单权威物理。
 */

import type { RuntimeConfig } from '../config.js';
import { applyConfigPatch, applyMapPhysicsParam, buildPhysicsParams } from '../config.js';
import type { RendererMain } from '../renderer/renderer-main.js';

export class InputBridge {
  constructor(
    private readonly renderer: RendererMain,
    private readonly config: RuntimeConfig,
  ) {}

  sendConfig(section: keyof RuntimeConfig, patch: Record<string, unknown>): void {
    applyConfigPatch(this.config, section, patch);

    if (section === 'player') {
      const p = this.config.player;
      this.renderer.setPredictionHull(p.halfWidth, p.standHeight, p.duckHeight);
      return;
    }

    if (section === 'optimize') {
      return;
    }

    const params = buildPhysicsParams(this.config);
    this.renderer.setPredictionParams(params);
  }

  sendRespawn(): void {
    this.renderer.respawn();
  }

  sendTeleport(target: number): void {
    this.renderer.teleportToSpawn(target);
  }

  sendSetDeathThreshold(value: number): void {
    this.renderer.setDeathY(value);
  }

  sendSetMapPhysicsParam(name: string, value: number | boolean): void {
    if (applyMapPhysicsParam(this.config, name, value)) {
      this.renderer.setPredictionParams(buildPhysicsParams(this.config));
    }
  }
}
