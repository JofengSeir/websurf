/** 地图资产实体图元（`entity-extras`）：从实体 lump 装配 env_sprite / point_worldtext / move_rope+keyframe_rope / env_beam / func_dustmotes 等资产图元，三端共用。 */

import * as THREE from 'three';

import type { EntityBlockRecords } from '../particles.js';
import { Beams, collectBeamEntities } from './beams.js';
import { collectRopeChains, collectRopeMaterials, Ropes, type RopeCollectResult, type RopeTextureSpec } from './ropes.js';
export { collectRopeMaterials, type RopeTextureSpec };
import { collectDustMoteVolumes, DustMotes, parseEntityVolumeBoxes, type DustVolumeBox } from './dustmotes.js';
export { parseEntityVolumeBoxes, type DustVolumeBox };
import { collectSpriteEntities, SpriteGlows } from './sprites.js';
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
  /** 新增的 draw call 数。 */
  draws: number;
  /** 绳索链数。 */
  ropeChains: number;
  /** 实际画出的绳段数。 */
  ropeSegments: number;
}

/** 零统计（没有资产实体 / A/B 关闭时写入 `globalThis`）。每次返回新对象，避免被外部改写共享实例。 */
export function emptyEntityExtrasStats(): EntityExtrasStats {
  return { sprite: 0, worldtext: 0, rope: 0, beam: 0, dustmotes: 0, draws: 0, ropeChains: 0, ropeSegments: 0 };
}

/** 四类子图元的装配产物（null = 该类没有实体或装配失败）。 */
interface EntityExtrasParts {
  sprites: SpriteGlows | null;
  worldTexts: WorldTexts | null;
  ropes: Ropes | null;
  beams: Beams | null;
  dustMotes: DustMotes | null;
}

/** 采集到的实体计数（构造 `EntityExtras` 前已经确定，用于统计口）。 */
interface EntityExtrasCounts {
  sprite: number;
  worldtext: number;
  rope: number;
  beam: number;
  dustmotes: number;
  ropeChains: number;
  ropeSegments: number;
}

/** 供场景扩展图元（sprite / beam）做 PVS 房间剔除的最小查询接口。 */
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

  private constructor(parts: EntityExtrasParts, counts: EntityExtrasCounts) {
    this.root = new THREE.Group();
    this.root.name = 'entity-extras';
    this.sprites = parts.sprites;
    this.worldTexts = parts.worldTexts;
    this.ropes = parts.ropes;
    this.beams = parts.beams;
    this.dustMotes = parts.dustMotes;
    if (parts.sprites) this.root.add(parts.sprites.root);
    if (parts.worldTexts) this.root.add(parts.worldTexts.root);
    if (parts.ropes) this.root.add(parts.ropes.root);
    if (parts.beams) this.root.add(parts.beams.root);
    if (parts.dustMotes) this.root.add(parts.dustMotes.root);
    this.stats = {
      sprite: counts.sprite,
      worldtext: counts.worldtext,
      rope: counts.rope,
      beam: counts.beam,
      dustmotes: counts.dustmotes,
      draws:
        (parts.sprites ? parts.sprites.draws : 0) +
        (parts.worldTexts ? parts.worldTexts.draws : 0) +
        (parts.ropes ? parts.ropes.draws : 0) +
        (parts.beams ? parts.beams.draws : 0) +
        (parts.dustMotes ? parts.dustMotes.draws : 0),
      ropeChains: counts.ropeChains,
      ropeSegments: counts.ropeSegments,
    };
  }

  /** 从实体键值块装配。四类实体都没有时返回 `null`（零新增对象/贴图）。 `onWarn(label, err)` 供调用方把「单类装配失败」打到自己的日志前缀下。 */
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
    const total =
      spriteEntities.length +
      worldTextEntities.length +
      ropeResult.entityCount +
      beamEntities.length +
      dustMoteVolumes.length;
    // 零实体：不建任何 three 对象/贴图（没有这些实体的地图零新增对象、零新增 draw）。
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

    return new EntityExtras(
      { sprites, worldTexts, ropes, beams, dustMotes },
      {
        sprite: spriteEntities.length,
        worldtext: worldTextEntities.length,
        rope: ropeResult.entityCount,
        beam: beamEntities.length,
        dustmotes: dustMoteVolumes.length,
        ropeChains: ropeResult.chains.length,
        ropeSegments: ropes ? ropes.segmentCount : ropeResult.segmentCount,
      },
    );
  }

  /** 运行期 `ShowSprite` / `HideSprite` / `ToggleSprite`（`Sprite.cpp:77-79,590-602`）。 */
  setSpriteVisible(entityIndex: number, visible: boolean): boolean {
    return this.sprites ? this.sprites.setEntityVisible(entityIndex, visible) : false;
  }

  /** 单个 sprite 的可见性；null = 该下标不是 env_sprite 图元。 */
  spriteVisible(entityIndex: number): boolean | null {
    return this.sprites ? this.sprites.isEntityVisible(entityIndex) : null;
  }

  /** 当前点亮的 sprite 数（初态按 `CSprite::Spawn`，之后随 I/O 变）。 */
  get spriteVisibleCount(): number {
    return this.sprites ? this.sprites.visibleCount : 0;
  }

  /** 运行期 point_worldtext Set*：实体下标不存在或没有文字图元时返回 false。 */
  setWorldText(entityIndex: number, update: Partial<WorldTextUpdate>): boolean {
    return this.worldTexts ? this.worldTexts.setEntityText(entityIndex, update) : false;
  }

  /** 运行期 `env_beam` 的 TurnOn / TurnOff / Toggle；未知下标返回 false。 */
  setBeamVisible(entityIndex: number, visible: boolean): boolean {
    return this.beams ? this.beams.setEntityVisible(entityIndex, visible) : false;
  }

  /** 每帧推进：sprite / beam 按相机矩阵重写四边形，worldtext 按其 orientation（屏幕朝向或实体朝向），并按 PVS 隐藏不可见房间图元。 */
  update(camera: THREE.Camera, pvs: EntityExtrasPvs | null = null, dt = 1 / 64): void {
    this.sprites?.update(camera, pvs);
    this.worldTexts?.update(camera, dt);
    this.beams?.update(camera, pvs);
    this.dustMotes?.update(camera, pvs, dt);
  }

  /** 释放几何/材质/贴图；幂等。 */
  dispose(): void {
    this.sprites?.dispose();
    this.worldTexts?.dispose();
    this.ropes?.dispose();
    this.beams?.dispose();
    this.dustMotes?.dispose();
    this.root.clear();
  }
}
