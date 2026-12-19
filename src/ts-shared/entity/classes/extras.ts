/** 装饰 / 特效实体：`env_sprite`、`prop_dynamic`、`info_particle_system`、`point_worldtext`。 */
import type { Entity, EntityClass } from '../base-entity.js';
import type { WorldTextUpdate } from '../types.js';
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
    { name: 'EnableCollision', type: FIELD_VOID, handler: (e) => e.set('collisionEnabled', true) },
    { name: 'DisableCollision', type: FIELD_VOID, handler: (e) => e.set('collisionEnabled', false) },
  ],
  spawn: (e) => {
    // StartDisabled 只影响可见性（EF_NODRAW），不影响碰撞；初态的渲染隐藏由
    // EntityGameplay 复用 brush 事件链交给宿主（BrushEntityVisibility 支持 `prop_<i>`）。
    e.set('propvisible', !e.getBool('startdisabled', false));
  },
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

/** 注册四类装饰/特效实体；由 `classes/index.ts` 在 Misc 之后调用（Misc 不注册同名类）。 */
export function registerExtrasClasses(): void {
  registerClass(EnvSpriteClass);
  registerClass(EnvSpriteClientsideClass);
  registerClass(PropDynamicClass);
  registerClass(InfoParticleSystemClass);
  registerClass(PointWorldTextClass);
}
