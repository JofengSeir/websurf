/** 地图资产实体图元（`entity-extras`）：从实体 lump 装配 env_sprite / env_lightglow / env_sun / point_worldtext / move_rope+keyframe_rope / env_beam / func_dustmotes / env_smokestack / env_steam / func_smokevolume / func_dustcloud / light_dynamic 等资产图元，三端共用。 */

import * as THREE from 'three';

import type { DLightInput } from '../../shader/lightmap-shader.js';
import type { EntityBlockRecords } from '../particles.js';
import { Beams, collectBeamEntities } from './beams.js';
import { DynamicPointLights } from './dynamic-lights-rig.js';
import { collectDustMoteVolumes, DustMotes, parseEntityVolumeBoxes, type DustVolumeBox } from './dustmotes.js';
export { parseEntityVolumeBoxes, type DustVolumeBox };
import { collectLightGlowsAndSuns, LightGlows } from './lightglows.js';
import { collectRopeChains, collectRopeMaterials, Ropes, type RopeCollectResult, type RopeTextureSpec } from './ropes.js';
export { collectRopeMaterials, type RopeTextureSpec };
import { collectSpriteEntities, SpriteGlows } from './sprites.js';
import { collectVolumetricSmokeEmitters, VolumetricSmoke } from './volumetric-smoke.js';
import { collectWorldTextEntities, WorldTexts } from './worldtext.js';
import type { WorldTextUpdate } from '../../../ts-shared/entity/types.js';

/** 验收/面板用的装配统计（`globalThis.__vbspEntityExtrasStats`）。 */
export interface EntityExtrasStats {
  /** `env_sprite` + `env_sprite_clientside` 实体数。 */
  sprite: number;
  /** `point_worldtext` 实体数（含没有 `message` 的条目）。 */
  worldtext: number;
  /** 参与 `NextKey` 链的 `move_rope` + `keyframe_rope` 实体数。 */
  rope: number;
  /** `env_beam` 实体数。 */
  beam: number;
  /** `func_dustmotes` 体积数。 */
  dustmotes: number;
  /** `env_lightglow` + `env_sun` 实体数。 */
  lightglow: number;
  /** `env_smokestack` + `env_steam` + `func_smokevolume` + `func_dustcloud` 实体数。 */
  smoke: number;
  /** `light_dynamic` 动态点光源数。 */
  dlight: number;
  /** 新增的 draw call 数。 */
  draws: number;
  /** 绳索链数。 */
  ropeChains: number;
  /** 实际画出的绳段数。 */
  ropeSegments: number;
}

/** 零统计（没有资产实体 / A/B 关闭时写入 `globalThis`）。每次返回新对象，避免被外部改写共享实例。 */
export function emptyEntityExtrasStats(): EntityExtrasStats {
  return {
    sprite: 0,
    worldtext: 0,
    rope: 0,
    beam: 0,
    dustmotes: 0,
    lightglow: 0,
    smoke: 0,
    dlight: 0,
    draws: 0,
    ropeChains: 0,
    ropeSegments: 0,
  };
}

interface EntityExtrasParts {
  sprites: SpriteGlows | null;
  worldTexts: WorldTexts | null;
  ropes: Ropes | null;
  beams: Beams | null;
  dustMotes: DustMotes | null;
  lightGlows: LightGlows | null;
  volumetricSmoke: VolumetricSmoke | null;
  dynamicLights: DynamicPointLights | null;
}

interface EntityExtrasCounts {
  sprite: number;
  worldtext: number;
  rope: number;
  beam: number;
  dustmotes: number;
  lightglow: number;
  smoke: number;
  dlight: number;
  ropeChains: number;
  ropeSegments: number;
}

/** 供场景扩展图元（sprite / beam / lightglow / smoke）做 PVS 房间剔除的最小查询接口。 */
export interface EntityExtrasPvs {
  isVisible(clusterId: number): boolean;
  getClusterAt(pos: { x: number; y: number; z: number }): number;
}

export class EntityExtras {
  /** 挂到 `scene` 的根节点（三端共用；不挂 `this.root`，故不参与 chunk 剔除）。 */
  readonly root: THREE.Group;
  readonly stats: EntityExtrasStats;
  private readonly sprites: SpriteGlows | null;
  private readonly worldTexts: WorldTexts | null;
  private readonly ropes: Ropes | null;
  private readonly beams: Beams | null;
  private readonly dustMotes: DustMotes | null;
  private readonly lightGlows: LightGlows | null;
  private readonly volumetricSmoke: VolumetricSmoke | null;
  private readonly dynamicLights: DynamicPointLights | null;
  private activeDlights: readonly DLightInput[] = [];

  private constructor(parts: EntityExtrasParts, counts: EntityExtrasCounts) {
    this.root = new THREE.Group();
    this.root.name = 'entity-extras';
    this.sprites = parts.sprites;
    this.worldTexts = parts.worldTexts;
    this.ropes = parts.ropes;
    this.beams = parts.beams;
    this.dustMotes = parts.dustMotes;
    this.lightGlows = parts.lightGlows;
    this.volumetricSmoke = parts.volumetricSmoke;
    this.dynamicLights = parts.dynamicLights;
    if (parts.sprites) this.root.add(parts.sprites.root);
    if (parts.worldTexts) this.root.add(parts.worldTexts.root);
    if (parts.ropes) this.root.add(parts.ropes.root);
    if (parts.beams) this.root.add(parts.beams.root);
    if (parts.dustMotes) this.root.add(parts.dustMotes.root);
    if (parts.lightGlows) this.root.add(parts.lightGlows.root);
    if (parts.volumetricSmoke) this.root.add(parts.volumetricSmoke.root);
    this.stats = {
      sprite: counts.sprite,
      worldtext: counts.worldtext,
      rope: counts.rope,
      beam: counts.beam,
      dustmotes: counts.dustmotes,
      lightglow: counts.lightglow,
      smoke: counts.smoke,
      dlight: counts.dlight,
      draws:
        (parts.sprites ? parts.sprites.draws : 0) +
        (parts.worldTexts ? parts.worldTexts.draws : 0) +
        (parts.ropes ? parts.ropes.draws : 0) +
        (parts.beams ? parts.beams.draws : 0) +
        (parts.dustMotes ? parts.dustMotes.draws : 0) +
        (parts.lightGlows ? parts.lightGlows.draws : 0) +
        (parts.volumetricSmoke ? parts.volumetricSmoke.draws : 0),
      ropeChains: counts.ropeChains,
      ropeSegments: counts.ropeSegments,
    };
  }

  /** 从实体键值块装配。所有受支持实体均为空时返回 `null`（零新增对象/贴图）。 */
  static fromBlocks(
    blocks: EntityBlockRecords,
    onWarn?: (label: string, err: unknown) => void,
    ropeMaterials?: Map<string, RopeTextureSpec>,
    volumeBoxes?: Map<number, DustVolumeBox>,
  ): EntityExtras | null {
    if (blocks.length === 0) return null;
    const attempt = <T>(label: string, build: () => T): T | null => {
      try {
        return build();
      } catch (err) {
        onWarn?.(label, err);
        return null;
      }
    };

    const spriteEntities = attempt('env_sprite', () => collectSpriteEntities(blocks, ropeMaterials)) ?? [];
    const worldTextEntities = attempt('point_worldtext', () => collectWorldTextEntities(blocks)) ?? [];
    const ropeResult: RopeCollectResult =
      attempt('move_rope/keyframe_rope', () => collectRopeChains(blocks)) ?? {
        chains: [],
        entityCount: 0,
        segmentCount: 0,
      };
    const beamEntities = attempt('env_beam', () => collectBeamEntities(blocks)) ?? [];
    const dustMoteVolumes = attempt('func_dustmotes', () => collectDustMoteVolumes(blocks, volumeBoxes)) ?? [];
    const glowAndSun = attempt('env_lightglow/env_sun', () => collectLightGlowsAndSuns(blocks)) ?? {
      glows: [],
      suns: [],
    };
    const smokeEmitters = attempt('volumetric-smoke', () => collectVolumetricSmokeEmitters(blocks, volumeBoxes)) ?? [];
    const dynamicLightsRaw = attempt('light_dynamic', () => new DynamicPointLights(blocks));
    const dynamicLights = dynamicLightsRaw && dynamicLightsRaw.count > 0 ? dynamicLightsRaw : null;

    const lightglowCount = glowAndSun.glows.length + glowAndSun.suns.length;
    const total =
      spriteEntities.length +
      worldTextEntities.length +
      ropeResult.entityCount +
      beamEntities.length +
      dustMoteVolumes.length +
      lightglowCount +
      smokeEmitters.length +
      (dynamicLights ? dynamicLights.count : 0);
    if (total === 0) return null;

    const sprites =
      spriteEntities.length > 0
        ? attempt('env_sprite build', () => new SpriteGlows(spriteEntities, ropeMaterials))
        : null;
    const worldTexts =
      worldTextEntities.length > 0
        ? attempt('point_worldtext build', () => new WorldTexts(worldTextEntities))
        : null;
    const ropes =
      ropeResult.chains.length > 0
        ? attempt('move_rope build', () => new Ropes(ropeResult.chains, ropeMaterials))
        : null;
    const beams =
      beamEntities.length > 0 ? attempt('env_beam build', () => new Beams(beamEntities)) : null;
    const dustMotes =
      dustMoteVolumes.length > 0 ? attempt('func_dustmotes build', () => new DustMotes(dustMoteVolumes)) : null;
    const lightGlows =
      lightglowCount > 0 ? attempt('env_lightglow build', () => new LightGlows(glowAndSun.glows, glowAndSun.suns)) : null;
    const volumetricSmoke =
      smokeEmitters.length > 0 ? attempt('volumetric-smoke build', () => new VolumetricSmoke(smokeEmitters)) : null;

    return new EntityExtras(
      { sprites, worldTexts, ropes, beams, dustMotes, lightGlows, volumetricSmoke, dynamicLights },
      {
        sprite: spriteEntities.length,
        worldtext: worldTextEntities.length,
        rope: ropeResult.entityCount,
        beam: beamEntities.length,
        dustmotes: dustMoteVolumes.length,
        lightglow: lightglowCount,
        smoke: smokeEmitters.length,
        dlight: dynamicLights ? dynamicLights.count : 0,
        ropeChains: ropeResult.chains.length,
        ropeSegments: ropes ? ropes.segmentCount : ropeResult.segmentCount,
      },
    );
  }

  /** 运行期 `ShowSprite` / `HideSprite` / `ToggleSprite`。 */
  setSpriteVisible(entityIndex: number, visible: boolean): boolean {
    return this.sprites ? this.sprites.setEntityVisible(entityIndex, visible) : false;
  }

  spriteVisible(entityIndex: number): boolean | null {
    return this.sprites ? this.sprites.isEntityVisible(entityIndex) : null;
  }

  get spriteVisibleCount(): number {
    return this.sprites ? this.sprites.visibleCount : 0;
  }

  setWorldText(entityIndex: number, update: Partial<WorldTextUpdate>): boolean {
    return this.worldTexts ? this.worldTexts.setEntityText(entityIndex, update) : false;
  }

  setBeamVisible(entityIndex: number, visible: boolean): boolean {
    return this.beams ? this.beams.setEntityVisible(entityIndex, visible) : false;
  }

  setLightGlowVisible(entityIndex: number, visible: boolean): boolean {
    return this.lightGlows ? this.lightGlows.setEntityVisible(entityIndex, visible) : false;
  }

  setSmokeActive(entityIndex: number, active: boolean): boolean {
    return this.volumetricSmoke ? this.volumetricSmoke.setEntityActive(entityIndex, active) : false;
  }

  smokeActive(entityIndex: number): boolean | null {
    return this.volumetricSmoke ? this.volumetricSmoke.isEntityActive(entityIndex) : null;
  }

  setDynamicLightActive(entityIndex: number, active: boolean): boolean {
    return this.dynamicLights ? this.dynamicLights.setEntityActive(entityIndex, active) : false;
  }

  dynamicLightActive(entityIndex: number): boolean | null {
    return this.dynamicLights ? this.dynamicLights.isEntityActive(entityIndex) : null;
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    this.dynamicLights?.setEntityOffset(entityIndex, offset);
    this.sprites?.setEntityOffset(entityIndex, offset);
    this.beams?.setEntityOffset(entityIndex, offset);
    this.volumetricSmoke?.setEntityOffset(entityIndex, offset);
  }

  setEntityRotation(entityIndex: number, angles: readonly [number, number, number]): void {
    this.dynamicLights?.setEntityRotation(entityIndex, angles);
  }

  cloneEntity(srcIndex: number, dstIndex: number, offset: readonly [number, number, number]): boolean {
    const a = this.dynamicLights?.cloneEntity(srcIndex, dstIndex, offset) ?? false;
    const b = this.sprites?.cloneEntity(srcIndex, dstIndex, offset) ?? false;
    const c = this.beams?.cloneEntity(srcIndex, dstIndex, offset) ?? false;
    return a || b || c;
  }

  removeEntity(entityIndex: number): boolean {
    const a = this.dynamicLights?.removeEntity(entityIndex) ?? false;
    const b = this.sprites?.removeEntity(entityIndex) ?? false;
    const c = this.beams?.removeEntity(entityIndex) ?? false;
    return a || b || c;
  }

  /** 返回当前帧活跃的 `light_dynamic` 列表供 `SpotLightSelector` 合并写入着色器。 */
  get dynamicLightInputs(): readonly DLightInput[] {
    return this.activeDlights;
  }

  update(camera: THREE.Camera, pvs: EntityExtrasPvs | null = null, dt = 1 / 64): void {
    this.sprites?.update(camera, pvs, dt);
    this.worldTexts?.update(camera, dt);
    this.beams?.update(camera, pvs);
    this.dustMotes?.update(camera, pvs, dt);
    this.lightGlows?.update(camera, pvs);
    this.volumetricSmoke?.update(camera, pvs, dt);
    if (this.dynamicLights) {
      this.activeDlights = this.dynamicLights.update(dt);
    }
  }

  dispose(): void {
    this.sprites?.dispose();
    this.worldTexts?.dispose();
    this.ropes?.dispose();
    this.beams?.dispose();
    this.dustMotes?.dispose();
    this.lightGlows?.dispose();
    this.volumetricSmoke?.dispose();
    this.activeDlights = [];
    this.root.clear();
  }
}
