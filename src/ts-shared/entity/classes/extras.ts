/** 装饰 / 特效实体：`env_sprite`、`prop_dynamic`、`info_particle_system`、`point_worldtext`。 */
import { SMOKE_CLASSES, smokeStartsActive } from '../smoke.js';
import type { Entity, EntityClass } from '../base-entity.js';
import type { ColorCorrectionAction, WorldTextUpdate } from '../types.js';
import { FIELD_COLOR32, FIELD_FLOAT, FIELD_STRING, FIELD_VOID } from '../variant.js';
import { input } from './common.js';
import { registerClass } from './registry.js';

/** `Sprite.h:17` 的 spawnflags 位。 */
const SPRITE_STARTON_BIT = 0x0001;
const SF_SPRITE_ONCE = 0x0002;
const SF_SPRITE_TEMPORARY = 0x8000;

/** CSprite::Spawn 的初始可见性：无 targetname 恒亮；有名字则看 bit0。 */
function spriteSpawnsVisible(entity: Entity): boolean {
  if (!entity.targetname) return true;
  return (entity.spawnflags & SPRITE_STARTON_BIT) !== 0;
}

function setSpriteVisible(entity: Entity, visible: boolean): void {
  if (entity.getBool('spritevisible', true) === visible) return;
  entity.set('spritevisible', visible);
  entity.runtime.host.setSpriteVisible?.(entity.index, visible);
}

/** `env_sprite`（CSprite）；`env_sprite_clientside` 在 SDK 里复用同一份实现。 */
export const EnvSpriteClass: EntityClass = {
  name: 'env_sprite',
  base: 'point',
  spawnFlags: { STARTON: SPRITE_STARTON_BIT, ONCE: SF_SPRITE_ONCE, TEMPORARY: SF_SPRITE_TEMPORARY },
  keyfields: [
    { name: 'model', type: 'string', defaultValue: '' },
    { name: 'scale', type: 'float', defaultValue: 1 },
    { name: 'rendercolor', type: 'string', defaultValue: '255 255 255' },
    { name: 'renderamt', type: 'int', defaultValue: 255 },
    { name: 'framerate', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    { name: 'ShowSprite', type: FIELD_VOID, handler: (e) => setSpriteVisible(e, true) },
    { name: 'HideSprite', type: FIELD_VOID, handler: (e) => setSpriteVisible(e, false) },
    input('ToggleSprite', FIELD_VOID, (e) => setSpriteVisible(e, !e.getBool('spritevisible', true))),
  ],
  spawn: (e) => {
    // 只记录状态：渲染侧的初态由 KV 直接判定（`spriteStartsVisible`），
    // 这里再调宿主会在装配顺序上产生一次无意义的「先关后开」。
    e.set('spritevisible', spriteSpawnsVisible(e));
  },
};

export const EnvSpriteClientsideClass: EntityClass = {
  ...EnvSpriteClass,
  name: 'env_sprite_clientside',
};

/** `props.cpp:1830` 的 StartDisabled；`Enable`/`Disable` 即 TurnOn/TurnOff。 */
function setPropDynamicVisible(entity: Entity, visible: boolean): void {
  if (entity.getBool('propvisible', true) === visible) return;
  entity.set('propvisible', visible);
  entity.disabled = !visible;
  // 只动可见性：`StartDisabled` 的 prop 在 Source 里仍占碰撞（EF_NODRAW 不改 solid）。
  entity.runtime.host.setPropVisible?.(entity.index, visible);
}

export const PropDynamicClass: EntityClass = {
  name: 'prop_dynamic',
  base: 'point',
  keyfields: [
    { name: 'model', type: 'string', defaultValue: '' },
    { name: 'StartDisabled', type: 'bool', defaultValue: false },
    { name: 'solid', type: 'int', defaultValue: 6 },
    { name: 'rendercolor', type: 'string', defaultValue: '255 255 255' },
    { name: 'renderamt', type: 'int', defaultValue: 255 },
    { name: 'skin', type: 'int', defaultValue: 0 },
    { name: 'disablereceiveshadows', type: 'bool', defaultValue: false },
  ],
  inputs: [
    { name: 'TurnOn', type: FIELD_VOID, handler: (e) => setPropDynamicVisible(e, true) },
    { name: 'TurnOff', type: FIELD_VOID, handler: (e) => setPropDynamicVisible(e, false) },
    // props.cpp:1838-1843：Enable → InputTurnOn，Disable → InputTurnOff。
    { name: 'Enable', type: FIELD_VOID, handler: (e) => setPropDynamicVisible(e, true) },
    { name: 'Disable', type: FIELD_VOID, handler: (e) => setPropDynamicVisible(e, false) },
    { name: 'Break', type: FIELD_VOID, handler: (e) => { setPropDynamicVisible(e, false); e.kill(); } },
    { name: 'EnableCollision', type: FIELD_VOID, handler: (e) => e.runtime.host.setPropCollision?.(e.index, true) },
    { name: 'DisableCollision', type: FIELD_VOID, handler: (e) => e.runtime.host.setPropCollision?.(e.index, false) },
  ],
  spawn: (e) => {
    // StartDisabled 只影响可见性（EF_NODRAW），不影响碰撞；初态的渲染隐藏由
    // EntityGameplay 复用 brush 事件链交给宿主（BrushEntityVisibility 支持 `prop_<i>`）。
    e.set('propvisible', !e.getBool('startdisabled', false));
  },
};

export const PropDynamicOverrideClass: EntityClass = {
  name: 'prop_dynamic_override',
  base: 'prop_dynamic',
};

export const PropDynamicGlowClass: EntityClass = {
  name: 'prop_dynamic_glow',
  base: 'prop_dynamic',
};

export const PropPhysicsClass: EntityClass = {
  name: 'prop_physics',
  base: 'prop_dynamic',
};

export const PropPhysicsMultiplayerClass: EntityClass = {
  name: 'prop_physics_multiplayer',
  base: 'prop_dynamic',
};

export const PropPhysicsOverrideClass: EntityClass = {
  name: 'prop_physics_override',
  base: 'prop_dynamic',
};

/** `particle_system.cpp:36` 的键名是小写 `start_active`，不是 `StartActive`。 */
function setParticleActive(entity: Entity, active: boolean): void {
  if (entity.getBool('particleactive', false) === active) return;
  entity.set('particleactive', active);
  entity.runtime.host.setParticleActive?.(entity.index, active);
}

export const InfoParticleSystemClass: EntityClass = {
  name: 'info_particle_system',
  base: 'point',
  keyfields: [
    { name: 'effect_name', type: 'string', defaultValue: '' },
    { name: 'start_active', type: 'bool', defaultValue: false },
    { name: 'cpoint1', type: 'string', defaultValue: '' },
    { name: 'cpoint2', type: 'string', defaultValue: '' },
    { name: 'cpoint3', type: 'string', defaultValue: '' },
    { name: 'cpoint4', type: 'string', defaultValue: '' },
  ],
  inputs: [
    { name: 'Start', type: FIELD_VOID, handler: (e) => setParticleActive(e, true) },
    { name: 'Stop', type: FIELD_VOID, handler: (e) => setParticleActive(e, false) },
  ],
  spawn: (e) => {
    // Activate 只在 start_active 为真时启动一次。运行期状态必须与初始发射一致，
    // 否则开局就发射的系统收到第一个 Stop 时会因「状态没变」被早退掉。
    e.set('particleactive', e.getBool('start_active', false));
  },
};

function finiteEntityNumber(entity: Entity, key: string, fallback: number): number {
  const value = entity.get<unknown>(key);
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/** 从实体字段生成渲染端可订阅的完整文本样式快照；数字输入键也接受字符串。 */
export function worldTextSnapshot(entity: Entity): WorldTextUpdate {
  return {
    message: entity.getString('message', ''),
    textsize: finiteEntityNumber(entity, 'textsize', 10),
    textSpacingX: finiteEntityNumber(entity, 'textSpacingX', 0),
    textSpacingY: finiteEntityNumber(entity, 'textSpacingY', 0),
    orientation: finiteEntityNumber(entity, 'orientation', 0),
    font: finiteEntityNumber(entity, 'font', 0),
    rainbow: entity.getBool('rainbow', false),
    color: entity.getString('color', '255 255 255'),
  };
}

function notifyWorldText(entity: Entity): void {
  entity.runtime.host.setWorldText?.(entity.index, worldTextSnapshot(entity));
}

function setWorldTextField(entity: Entity, key: string, value: unknown): void {
  entity.set(key, value);
  notifyWorldText(entity);
}

/** `point_worldtext`：没有显隐/启停语义（SDK 里就恒可见）；Set* 修改字段后才通知可选的渲染宿主。 */
export const PointWorldTextClass: EntityClass = {
  name: 'point_worldtext',
  base: 'point',
  keyfields: [
    { name: 'message', type: 'string', defaultValue: '' },
    { name: 'textsize', type: 'float', defaultValue: 10 },
    { name: 'textspacingX', type: 'float', defaultValue: 0 },
    { name: 'textspacingY', type: 'float', defaultValue: 0 },
    { name: 'orientation', type: 'int', defaultValue: 0 },
    { name: 'font', type: 'int', defaultValue: 0 },
    { name: 'rainbow', type: 'bool', defaultValue: false },
    { name: 'color', type: 'string', defaultValue: '255 255 255' },
  ],
  inputs: [
    input('SetText', FIELD_STRING, (e, d) => setWorldTextField(e, 'message', d.value.string())),
    input('SetTextSize', FIELD_FLOAT, (e, d) => setWorldTextField(e, 'textsize', d.value.float())),
    input('SetTextSpacingX', FIELD_FLOAT, (e, d) => setWorldTextField(e, 'textspacingX', d.value.float())),
    input('SetTextSpacingY', FIELD_FLOAT, (e, d) => setWorldTextField(e, 'textspacingY', d.value.float())),
    input('SetOrientation', FIELD_STRING, (e, d) => setWorldTextField(e, 'orientation', d.value.string())),
    input('SetFont', FIELD_STRING, (e, d) => setWorldTextField(e, 'font', d.value.string())),
    input('SetRainbow', FIELD_VOID, (e) => setWorldTextField(e, 'rainbow', true)),
    input('SetColor', FIELD_COLOR32, (e, d) => {
      const c = d.value.color32();
      setWorldTextField(e, 'color', `${c.r} ${c.g} ${c.b} ${c.a}`);
    }),
  ],
  // Spawn 只依赖地图键的初态，布告板初始化前没有可通知的会话；运行期只由 Set* 输入推送。
};

const SF_ENVEXPLOSION_REPEATABLE = 0x00000002;

/** `env_explosion`：支持 `Explode` 范围伤害（作用于范围内测试人物）与爆炸事件广播。 */
export const EnvExplosionClass: EntityClass = {
  name: 'env_explosion',
  base: 'base',
  keyfields: [
    { name: 'iMagnitude', type: 'int', defaultValue: 100 },
    { name: 'iRadiusOverride', type: 'int', defaultValue: 0 },
  ],
  inputs: [
    input('Explode', FIELD_VOID, (e) => {
      const magnitude = Math.max(1, e.getNumber('imagnitude', 100));
      const radOverride = e.getNumber('iradiusoverride', 0);
      const radius = radOverride > 0 ? radOverride : Math.max(64, magnitude * 2.5);
      const localPlayer = e.runtime.getPlayer();
      for (const actor of e.runtime.entList?.entities ?? []) {
        if (actor === localPlayer || actor.classname !== 'player' || !actor.isAlive()) continue;
        const dx = actor.origin[0] - e.origin[0];
        const dy = (actor.origin[1] + 36) - e.origin[1];
        const dz = actor.origin[2] - e.origin[2];
        const dist = Math.hypot(dx, dy, dz);
        if (dist <= radius) {
          const nextHp = Math.max(0, actor.getNumber('health', 100) - magnitude);
          actor.set('health', nextHp);
        }
      }
      e.runtime.emit({
        kind: 'entity:explosion',
        entityIndex: e.index,
        classname: e.classname,
        targetname: e.targetname,
        detail: JSON.stringify({
          origin: [e.origin[0], e.origin[1], e.origin[2]],
          radius,
          magnitude,
        }),
      });
      if ((e.spawnflags & SF_ENVEXPLOSION_REPEATABLE) === 0) {
        e.runtime.removeEntity(e);
      }
    }),
  ],
};

/** `env_physexplosion`：响应 `Explode` 径向击退范围内测试人物并广播冲击波事件。 */
export const EnvPhysExplosionClass: EntityClass = {
  name: 'env_physexplosion',
  base: 'base',
  keyfields: [
    { name: 'magnitude', type: 'float', defaultValue: 100 },
    { name: 'radius', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    input('Explode', FIELD_VOID, (e) => {
      const magnitude = Math.max(1, e.getNumber('magnitude', 100));
      const rawRadius = e.getNumber('radius', 0);
      const radius = rawRadius > 0 ? rawRadius : Math.max(96, magnitude * 2.5);
      const localPlayer = e.runtime.getPlayer();
      for (const actor of e.runtime.entList?.entities ?? []) {
        if (actor === localPlayer || actor.classname !== 'player' || !actor.isAlive()) continue;
        const dx = actor.origin[0] - e.origin[0];
        const dy = (actor.origin[1] + 36) - e.origin[1];
        const dz = actor.origin[2] - e.origin[2];
        const dist = Math.hypot(dx, dy, dz);
        if (dist <= radius) {
          const hLen = Math.hypot(dx, dz) || 1;
          const push = Math.min(200, Math.max(36, magnitude * 0.6));
          actor.origin[0] += (dx / hLen) * push;
          actor.origin[2] += (dz / hLen) * push;
        }
      }
      e.runtime.emit({
        kind: 'entity:explosion',
        entityIndex: e.index,
        classname: e.classname,
        targetname: e.targetname,
        detail: JSON.stringify({
          origin: [e.origin[0], e.origin[1], e.origin[2]],
          radius,
          magnitude,
        }),
      });
    }),
  ],
};

/** `color_correction` 的输入 → 宿主 sink：状态字段同步 + 把动作转发给渲染端 LUT 权重管理器。 */
function pushColorCorrection(entity: Entity, action: ColorCorrectionAction, weight?: number): void {
  if (action === 'setweight') {
    if (typeof weight !== 'number' || !Number.isFinite(weight)) return;
    const clamped = Math.max(0, Math.min(1, weight));
    entity.set('maxweight', clamped);
    entity.runtime.host.setColorCorrection?.(entity.index, action, clamped);
    return;
  }
  entity.set('colorcorrectionenabled', action === 'enable');
  entity.runtime.host.setColorCorrection?.(entity.index, action);
}

/** `color_correction`：Source 32³ `.raw` LUT 的启停与权重；渲染端按实体下标匹配 `export_color_corrections()` 载荷。 */
export const ColorCorrectionClass: EntityClass = {
  name: 'color_correction',
  base: 'point',
  keyfields: [
    { name: 'filename', type: 'string', defaultValue: '' },
    { name: 'maxweight', type: 'float', defaultValue: 1 },
    { name: 'fadeInDuration', type: 'float', defaultValue: 0 },
    { name: 'fadeOutDuration', type: 'float', defaultValue: 0 },
    { name: 'minfalloff', type: 'float', defaultValue: 0 },
    { name: 'maxfalloff', type: 'float', defaultValue: 1000 },
    { name: 'StartDisabled', type: 'bool', defaultValue: false },
  ],
  inputs: [
    { name: 'Enable', type: FIELD_VOID, handler: (e) => pushColorCorrection(e, 'enable') },
    { name: 'Disable', type: FIELD_VOID, handler: (e) => pushColorCorrection(e, 'disable') },
    input('SetWeight', FIELD_FLOAT, (e, d) => pushColorCorrection(e, 'setweight', d.value.float())),
  ],
  spawn: (e) => {
    // 初态权重由 wasm 导出的 startDisabled 载荷直接给定，渲染侧无需出生事件；这里只镜像实体字段。
    e.set('colorcorrectionenabled', !e.getBool('startdisabled', false));
  },
};

/** `env_tonemap_controller`：运行期曝光区间与泛光倍率调整。 */
export const EnvTonemapControllerClass: EntityClass = {
  name: 'env_tonemap_controller',
  base: 'point',
  inputs: [
    input('SetAutoExposureMin', FIELD_FLOAT, (e, d) => {
      const v = d.value.float();
      e.runtime.host.setTonemap?.(Number.isFinite(v) && v > 0 ? { minExposure: v } : { minExposure: null });
    }),
    input('SetAutoExposureMax', FIELD_FLOAT, (e, d) => {
      const v = d.value.float();
      e.runtime.host.setTonemap?.(Number.isFinite(v) && v > 0 ? { maxExposure: v } : { maxExposure: null });
    }),
    input('UseDefaultAutoExposure', FIELD_VOID, (e) => {
      e.runtime.host.setTonemap?.({ resetExposure: true });
    }),
    input('SetBloomScale', FIELD_FLOAT, (e, d) => {
      const v = d.value.float();
      e.runtime.host.setTonemap?.(Number.isFinite(v) && v >= 0 ? { bloomScale: v } : { bloomScale: null });
    }),
    input('UseDefaultBloomScale', FIELD_VOID, (e) => {
      e.runtime.host.setTonemap?.({ resetBloom: true });
    }),
  ],
};

/** `light_dynamic`：运行期动态点光源的 TurnOn / TurnOff / Toggle。 */
function setDynamicLightActive(entity: Entity, active: boolean): void {
  if (entity.getBool('dlightactive', true) === active) return;
  entity.set('dlightactive', active);
  entity.runtime.host.setDynamicLightActive?.(entity.index, active);
}

export const LightDynamicClass: EntityClass = {
  name: 'light_dynamic',
  base: 'point',
  inputs: [
    { name: 'TurnOn', type: FIELD_VOID, handler: (e) => setDynamicLightActive(e, true) },
    { name: 'TurnOff', type: FIELD_VOID, handler: (e) => setDynamicLightActive(e, false) },
    input('Toggle', FIELD_VOID, (e) => setDynamicLightActive(e, !e.getBool('dlightactive', true))),
  ],
  spawn: (e) => {
    e.set('dlightactive', true);
  },
};

/** Source SDK `lights.cpp` `CLight`：`SF_LIGHT_START_OFF = 1` 及内建预设样式表。 */
const SF_LIGHT_START_OFF = 1;
const DEFAULT_LIGHT_STYLES: readonly string[] = [
  'm',
  'mmnmmommommnonmmonqnmmo',
  'abcdefghijklmnopqrstuvwxyzyxwvutsrqponmlkjihgfedcba',
  'mmmmmaaaaammmmmaaaaaabcdefgabcdefg',
  'mamamamamama',
  'jklmnopqrstuvwxyzyxwvutsrqponmlkj',
  'nmonqnmomnmomomno',
  'mmmaaaabcdefgmmmmaaaammmaamm',
  'mmmaaammmaaammmabcdefaaaammmmabcdefmmmaaaa',
  'aaaaaaaazzzzzzzz',
  'mmamammmmammamamaaamammma',
  'abcdefghijklmnopqrrqponmlkjihgfedcba',
  'm',
];

function emitLightStyle(entity: Entity, pattern: string): void {
  const style = entity.getNumber('style', 0);
  if (style < 32 || style >= 64) return;
  entity.set('lastpattern', pattern);
  entity.runtime.host.setLightStyle?.(style, pattern);
}

function startLightFade(entity: Entity, targetPattern: string): void {
  const style = entity.getNumber('style', 0);
  if (style < 32 || style >= 64) return;
  const target = targetPattern || 'm';
  const curStr = entity.getString('lastpattern', entity.hasSpawnFlags(SF_LIGHT_START_OFF) ? 'a' : 'm');
  entity.removeSpawnFlags(SF_LIGHT_START_OFF);
  entity.set('pattern', target);
  const startCode = (curStr.charCodeAt(0) || 97) | 32;
  const endCode = (target.charCodeAt(0) || 109) | 32;
  if (startCode === endCode) {
    entity.setContextThink('light_fade', null);
    emitLightStyle(entity, target);
    return;
  }

  let cur = Math.max(97, Math.min(122, startCode));
  const goal = Math.max(97, Math.min(122, endCode));
  const dir = cur < goal ? 1 : -1;

  const step = (e: Entity): void => {
    cur += dir;
    if (cur === goal) {
      e.setContextThink('light_fade', null);
      emitLightStyle(e, target);
      return;
    }
    emitLightStyle(e, String.fromCharCode(cur));
    e.setContextThink('light_fade', step, 0.1);
  };
  entity.setContextThink('light_fade', step, 0.1);
}

export const LightClass: EntityClass = {
  name: 'light',
  base: 'point',
  spawnFlags: { START_OFF: SF_LIGHT_START_OFF },
  keyfields: [
    { name: 'style', type: 'int', defaultValue: 0 },
    { name: 'defaultstyle', type: 'int', defaultValue: 0 },
    { name: 'pattern', type: 'string', defaultValue: '' },
  ],
  inputs: [
    {
      name: 'TurnOn',
      type: FIELD_VOID,
      handler: (e) => {
        e.setContextThink('light_fade', null);
        e.removeSpawnFlags(SF_LIGHT_START_OFF);
        emitLightStyle(e, e.getString('pattern', '') || 'm');
      },
    },
    {
      name: 'TurnOff',
      type: FIELD_VOID,
      handler: (e) => {
        e.setContextThink('light_fade', null);
        e.addSpawnFlags(SF_LIGHT_START_OFF);
        emitLightStyle(e, 'a');
      },
    },
    input('Toggle', FIELD_VOID, (e) => {
      e.setContextThink('light_fade', null);
      if (e.hasSpawnFlags(SF_LIGHT_START_OFF)) {
        e.removeSpawnFlags(SF_LIGHT_START_OFF);
        emitLightStyle(e, e.getString('pattern', '') || 'm');
      } else {
        e.addSpawnFlags(SF_LIGHT_START_OFF);
        emitLightStyle(e, 'a');
      }
    }),
    input('SetPattern', FIELD_STRING, (e, d) => {
      const pat = d.value.string();
      e.setContextThink('light_fade', null);
      e.removeSpawnFlags(SF_LIGHT_START_OFF);
      e.set('pattern', pat);
      emitLightStyle(e, pat || 'm');
    }),
    input('FadeToPattern', FIELD_STRING, (e, d) => {
      startLightFade(e, d.value.string());
    }),
  ],
  spawn: (e) => {
    e.setContextThink('light_fade', null);
    const style = e.getNumber('style', 0);
    if (style < 32 || style >= 64) return;
    let pattern = e.getString('pattern', '');
    const defaultStyle = e.getNumber('defaultstyle', 0);
    if (!pattern && defaultStyle > 0 && defaultStyle < DEFAULT_LIGHT_STYLES.length) {
      pattern = DEFAULT_LIGHT_STYLES[defaultStyle];
      e.set('pattern', pattern);
    }
    if (e.hasSpawnFlags(SF_LIGHT_START_OFF)) {
      emitLightStyle(e, 'a');
    } else {
      emitLightStyle(e, pattern || 'm');
    }
  },
};

export const LightSpotClass: EntityClass = {
  name: 'light_spot',
  base: 'light',
};

export const LightGlSpotClass: EntityClass = {
  name: 'light_glspot',
  base: 'light',
};

export const LightEnvironmentClass: EntityClass = {
  name: 'light_environment',
  base: 'light',
};

function setSmokeActive(entity: Entity, on: boolean): void {
  if (entity.getBool('smokeactive', false) === on) return;
  entity.set('smokeactive', on);
  entity.runtime.host.setSmokeActive?.(entity.index, on);
}

/** 注册装饰/特效实体；由 `classes/index.ts` 在 Misc 之后调用（Misc 不注册同名类）。 */
export function registerExtrasClasses(): void {
  registerClass(EnvSpriteClass);
  registerClass(EnvSpriteClientsideClass);
  registerClass(PropDynamicClass);
  registerClass(PropDynamicOverrideClass);
  registerClass(PropDynamicGlowClass);
  registerClass(PropPhysicsClass);
  registerClass(PropPhysicsMultiplayerClass);
  registerClass(PropPhysicsOverrideClass);
  registerClass(InfoParticleSystemClass);
  for (const name of SMOKE_CLASSES) {
    const brush = name.startsWith('func_');
    registerClass({
      name, brush, base: brush ? 'base' : 'point',
      spawn: e => e.set('smokeactive', smokeStartsActive(name, e.getRaw('initialstate'), e.getRaw('startdisabled'))),
      inputs: [
        input('TurnOn', FIELD_VOID, e => setSmokeActive(e, true)),
        input('TurnOff', FIELD_VOID, e => setSmokeActive(e, false)),
        input('Enable', FIELD_VOID, e => setSmokeActive(e, true)),
        input('Disable', FIELD_VOID, e => setSmokeActive(e, false)),
        input('Toggle', FIELD_VOID, e => setSmokeActive(e, !e.getBool('smokeactive', false))),
      ],
    });
  }
  registerClass(PointWorldTextClass);
  registerClass(EnvExplosionClass);
  registerClass(EnvPhysExplosionClass);
  registerClass(ColorCorrectionClass);
  registerClass(EnvTonemapControllerClass);
  registerClass(LightDynamicClass);
  registerClass(LightClass);
  registerClass(LightSpotClass);
  registerClass(LightGlSpotClass);
  registerClass(LightEnvironmentClass);
}
