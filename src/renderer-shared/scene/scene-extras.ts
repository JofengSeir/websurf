/** 场景扩展图元管理器：统一管理 `env_laser` 光束、PCF 粒子与地图资产实体（sprite/worldtext/rope/beam/dustmotes）的装配、运行期显隐、逐帧更新与释放。 */
import * as THREE from 'three';
import type { PvsManager } from '../../ts-shared/world/pvs-manager.js';
import { collectLaserBeams, LaserBeams } from './lasers.js';
import { collectParticleEntities, ParticleSystems, type EntityBlockRecords } from './particles.js';
import type { PcfEffectProfile } from './particle-profiles.js';
import type { WorldTextUpdate } from '../../ts-shared/entity/types.js';
import {
  emptyEntityExtrasStats,
  EntityExtras,
  type DustVolumeBox,
  type EntityExtrasStats,
  type RopeTextureSpec,
} from './entity-extras/index.js';

export type LaserPhysicsTraceFn = (start: THREE.Vector3, end: THREE.Vector3) => number;

export class SceneExtrasManager {
  private laserBeams: LaserBeams | null = null;
  private particleSystems: ParticleSystems | null = null;
  private entityExtras: EntityExtras | null = null;
  private laserPhysTrace: LaserPhysicsTraceFn | null = null;

  get physicsTrace(): LaserPhysicsTraceFn | null {
    return this.laserPhysTrace;
  }

  get hasAny(): boolean {
    return this.laserBeams !== null || this.particleSystems !== null || this.entityExtras !== null;
  }

  isOwnRoot(obj: THREE.Object3D): boolean {
    return (
      obj === this.laserBeams?.root ||
      obj === this.particleSystems?.root ||
      obj === this.entityExtras?.root
    );
  }

  setEffectSize(kind: 'beam-width' | 'smoke-size' | 'smoke-opacity', entityIndex: number, size: number): void {
    this.entityExtras?.setEffectSize(kind, entityIndex, size);
  }

  setBeamVisible(entityIndex: number, visible: boolean): boolean {
    if (this.entityExtras?.setBeamVisible(entityIndex, visible)) return true;
    return this.laserBeams?.setEntityVisible(entityIndex, visible) ?? false;
  }

  resetRoundState(): void {
    this.entityExtras?.resetRoundState();
    this.laserBeams?.resetRoundState();
    this.particleSystems?.resetRoundState();
  }

  setSmokeActive(entityIndex: number, active: boolean): boolean {
    return this.entityExtras?.setSmokeActive(entityIndex, active) ?? false;
  }

  setHidden(hidden: boolean): void {
    if (this.particleSystems) this.particleSystems.root.visible = !hidden;
    if (this.laserBeams) this.laserBeams.root.visible = !hidden;
    if (this.entityExtras) this.entityExtras.root.visible = !hidden;
  }

  /** 装配 `env_laser` 光束、PCF 粒子与地图资产实体图元，并先推一拍 `update` 以覆盖预编译。 */
  setup(
    app: string,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    root: THREE.Object3D | null,
    entityBlocks?: EntityBlockRecords | null,
    ropeMaterials?: Map<string, RopeTextureSpec>,
    volumeBoxes?: Map<number, DustVolumeBox>,
    mapPcfProfiles?: ReadonlyMap<string, PcfEffectProfile>,
    sky?: Parameters<typeof EntityExtras.fromBlocks>[4],
  ): void {
    this.dispose(scene);
    if (!entityBlocks || entityBlocks.length === 0) return;
    try {
      const beams = collectLaserBeams(entityBlocks, true);
      if (beams.length > 0) {
        this.laserBeams = new LaserBeams(beams);
        scene.add(this.laserBeams.root);
        this.laserBeams.trace(root, this.laserPhysTrace ?? undefined);
      }
      const entities = collectParticleEntities(entityBlocks);
      if (entities.length > 0) {
        const systems = new ParticleSystems(entities, mapPcfProfiles, sky);
        if (systems.root.children.length > 0) {
          this.particleSystems = systems;
          scene.add(systems.root);
        } else {
          systems.dispose();
        }
      }
      const g = globalThis as {
        __vbspParticles?: ParticleSystems | null;
        __vbspLasers?: LaserBeams | null;
        __vbspEntityExtras?: EntityExtras | null;
        __vbspEntityExtrasStats?: EntityExtrasStats;
      };
      g.__vbspParticles = this.particleSystems;
      g.__vbspLasers = this.laserBeams;
      const extrasOff =
        (globalThis as { __vbspEntityExtrasOff?: boolean }).__vbspEntityExtrasOff === true;
      this.entityExtras = extrasOff
        ? null
        : EntityExtras.fromBlocks(
            entityBlocks,
            (label, err) => {
              console.warn(`[${app}][extras] ${label} 装配失败（跳过该类）：`, err);
            },
            ropeMaterials,
            volumeBoxes,
            sky,
          );
      if (this.entityExtras) {
        scene.add(this.entityExtras.root);
        camera.updateMatrixWorld();
        this.entityExtras.update(camera);
      }
      g.__vbspEntityExtras = this.entityExtras;
      g.__vbspEntityExtrasStats = this.entityExtras
        ? this.entityExtras.stats
        : emptyEntityExtrasStats();
      if (!this.hasAny) return;
      const t = 1 / 64;
      this.laserBeams?.update(t, camera);
      this.particleSystems?.update(t, camera);
      const extrasStats = this.entityExtras?.stats;
      console.info(
        `[${app}][extras] env_laser ${beams.length} 条 / PCF 粒子 ${entities.length} 组 / ` +
          `资产实体 sprite ${extrasStats?.sprite ?? 0} · lightglow/sun ${extrasStats?.lightglow ?? 0} · ` +
          `smoke/steam ${extrasStats?.smoke ?? 0} · light_dynamic ${extrasStats?.dlight ?? 0} · ` +
          `worldtext ${extrasStats?.worldtext ?? 0} · rope ${extrasStats?.rope ?? 0} · ` +
          `beam ${extrasStats?.beam ?? 0} · dustmotes ${extrasStats?.dustmotes ?? 0} ` +
          `（新增 draws ${extrasStats?.draws ?? 0}）已挂入场景`,
      );
    } catch (err) {
      console.warn(`[${app}][extras] 场景扩展装配失败（跳过）：`, err instanceof Error ? err.stack ?? err.message : err);
      this.dispose(scene);
    }
  }

  /** 释放场景扩展图元及其根节点；幂等。 */
  dispose(scene: THREE.Scene): void {
    this.laserPhysTrace = null;
    if (this.laserBeams) {
      scene.remove(this.laserBeams.root);
      this.laserBeams.dispose();
      this.laserBeams = null;
    }
    if (this.particleSystems) {
      scene.remove(this.particleSystems.root);
      this.particleSystems.dispose();
      this.particleSystems = null;
    }
    if (this.entityExtras) {
      scene.remove(this.entityExtras.root);
      this.entityExtras.dispose();
      this.entityExtras = null;
    }
    const g = globalThis as {
      __vbspParticles?: ParticleSystems | null;
      __vbspLasers?: LaserBeams | null;
      __vbspEntityExtras?: EntityExtras | null;
      __vbspEntityExtrasStats?: EntityExtrasStats;
    };
    g.__vbspParticles = null;
    g.__vbspLasers = null;
    g.__vbspEntityExtras = null;
    g.__vbspEntityExtrasStats = emptyEntityExtrasStats();
  }

  update(animDt: number, camera: THREE.PerspectiveCamera, activePvs: PvsManager | null, viewH: number): void {
    if (this.laserBeams) this.laserBeams.update(animDt, camera, viewH);
    if (this.particleSystems) this.particleSystems.update(animDt, camera);
    if (this.entityExtras) this.entityExtras.update(camera, activePvs, animDt);
  }

  updateMatrixWorld(): void {
    if (this.laserBeams) this.laserBeams.root.updateMatrixWorld(true);
    if (this.particleSystems) this.particleSystems.root.updateMatrixWorld(true);
    if (this.entityExtras) this.entityExtras.root.updateMatrixWorld(true);
  }

  setLaserPhysicsTrace(trace: LaserPhysicsTraceFn | null): void {
    this.laserPhysTrace = trace;
    this.laserBeams?.trace(null, trace ?? undefined);
  }

  setLaserClipFractions(fractions: readonly number[]): void {
    this.laserBeams?.applyClipFractions(fractions);
  }

  setSpriteVisible(entityIndex: number, visible: boolean): boolean {
    return this.entityExtras ? this.entityExtras.setSpriteVisible(entityIndex, visible) : false;
  }

  spriteVisible(entityIndex: number): boolean | null {
    return this.entityExtras ? this.entityExtras.spriteVisible(entityIndex) : null;
  }

  setParticleActive(entityIndex: number, active: boolean): boolean {
    return this.particleSystems ? this.particleSystems.setEntityActive(entityIndex, active) : false;
  }

  /** 运行期 point_worldtext 文本/样式更新；无对应文字图元时不创建资源。 */
  setWorldText(entityIndex: number, update: Partial<WorldTextUpdate>): boolean {
    return this.entityExtras ? this.entityExtras.setWorldText(entityIndex, update) : false;
  }

  particleActive(entityIndex: number): boolean | null {
    return this.particleSystems ? this.particleSystems.isEntityActive(entityIndex) : null;
  }

  get dynamicLightInputs() {
    return this.entityExtras ? this.entityExtras.dynamicLightInputs : null;
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    this.particleSystems?.setEntityOffset(entityIndex, offset);
    this.entityExtras?.setEntityOffset(entityIndex, offset);
  }

  setEntityRotation(entityIndex: number, angles: readonly [number, number, number]): void {
    this.particleSystems?.setEntityRotation(entityIndex, angles);
    this.entityExtras?.setEntityRotation(entityIndex, angles);
  }

  setDynamicLightActive(entityIndex: number, active: boolean): boolean {
    return this.entityExtras ? this.entityExtras.setDynamicLightActive(entityIndex, active) : false;
  }

  cloneExtraEntity(
    srcIndex: number,
    dstIndex: number,
    offset: readonly [number, number, number],
    anchors?: readonly [number | null, number | null],
    rotation?: readonly [number, number, number],
    pivot?: readonly [number, number, number],
  ): boolean {
    if (this.particleSystems?.cloneEntity(srcIndex, dstIndex, offset, rotation)) return true;
    return this.entityExtras ? this.entityExtras.cloneEntity(srcIndex, dstIndex, offset, anchors, rotation, pivot) : false;
  }

  removeExtraEntity(entityIndex: number): boolean {
    if (this.particleSystems?.removeEntity(entityIndex)) return true;
    return this.entityExtras ? this.entityExtras.removeEntity(entityIndex) : false;
  }

  /** 把一条源实体输入事件映射到图元显隐/启停。 */
  applyEntityInput(event: { classname: string; entityIndex: number; detail?: string }): boolean {
    const detail = event.detail ?? '';
    const dot = detail.lastIndexOf('.');
    const input = dot >= 0 ? detail.slice(dot + 1) : detail;
    if (event.classname === 'env_sprite' || event.classname === 'env_sprite_clientside') {
      if (input === 'ShowSprite') return this.setSpriteVisible(event.entityIndex, true);
      if (input === 'HideSprite') return this.setSpriteVisible(event.entityIndex, false);
      if (input === 'ToggleSprite') {
        const current = this.spriteVisible(event.entityIndex);
        return current === null ? false : this.setSpriteVisible(event.entityIndex, !current);
      }
      return false;
    }
    if (event.classname === 'info_particle_system') {
      if (input === 'Start') return this.setParticleActive(event.entityIndex, true);
      if (input === 'Stop') return this.setParticleActive(event.entityIndex, false);
      return false;
    }
    if (event.classname === 'env_lightglow') {
      if (input === 'ShowSprite' || input === 'TurnOn') return this.entityExtras?.setLightGlowVisible(event.entityIndex, true) ?? false;
      if (input === 'HideSprite' || input === 'TurnOff') return this.entityExtras?.setLightGlowVisible(event.entityIndex, false) ?? false;
      return false;
    }
    if (
      event.classname === 'env_smokestack'
      || event.classname === 'env_steam'
      || event.classname === 'func_smokevolume'
      || event.classname === 'func_dustcloud'
    ) {
      if (input === 'TurnOn' || input === 'Enable') return this.entityExtras?.setSmokeActive(event.entityIndex, true) ?? false;
      if (input === 'TurnOff' || input === 'Disable') return this.entityExtras?.setSmokeActive(event.entityIndex, false) ?? false;
      if (input === 'Toggle') {
        const cur = this.entityExtras?.smokeActive(event.entityIndex) ?? null;
        return cur === null ? false : (this.entityExtras?.setSmokeActive(event.entityIndex, !cur) ?? false);
      }
      return false;
    }
    if (event.classname === 'light_dynamic') {
      if (input === 'TurnOn') return this.entityExtras?.setDynamicLightActive(event.entityIndex, true) ?? false;
      if (input === 'TurnOff') return this.entityExtras?.setDynamicLightActive(event.entityIndex, false) ?? false;
      if (input === 'Toggle') {
        const cur = this.entityExtras?.dynamicLightActive(event.entityIndex) ?? null;
        return cur === null ? false : (this.entityExtras?.setDynamicLightActive(event.entityIndex, !cur) ?? false);
      }
      return false;
    }
    return false;
  }
}
