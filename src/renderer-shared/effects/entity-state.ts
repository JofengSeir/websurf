/** 实体初态门控的共用解析。 */

/** 初态门控总开关（A/B 用）。默认开。 */
export function entityStateGatingOn(): boolean {
  return (globalThis as Record<string, unknown>).__vbspEntityStateGating !== false;
}

/** 读布尔键值：KV 键大小写不敏感（BSP 里同一键有 `StartDisabled` / `startdisabled` 两种写法），值只认 Source 的 0/1 以及常见文本真值。缺键返回 `fallback`。 */
export function readBoolKey(
  block: Record<string, string>,
  key: string,
  fallback = false,
): boolean {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(block)) {
    if (k.toLowerCase() !== lower) continue;
    const text = v.trim().toLowerCase();
    if (text === '') return fallback;
    return text === '1' || text === 'true' || text === 'yes' || text === 'on';
  }
  return fallback;
}

/** 读整数键值（大小写不敏感）；缺键或非数字返回 `fallback`。 */
export function readIntKey(
  block: Record<string, string>,
  key: string,
  fallback = 0,
): number {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(block)) {
    if (k.toLowerCase() !== lower) continue;
    const n = Number.parseInt(v.trim(), 10);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/** `SF_SPRITE_STARTON`（`game/shared/Sprite.h:17`）。 */
export const SF_SPRITE_STARTON = 0x0001;

/** `CSprite::Spawn` 的初态：无 targetname 恒亮；有 targetname 时只有 bit0 置位才亮。 */
export function spriteStartsVisible(block: Record<string, string>): boolean {
  if (!entityStateGatingOn()) return true;
  const name = (block['targetname'] ?? '').trim();
  if (name === '') return true;
  return (readIntKey(block, 'spawnflags', 0) & SF_SPRITE_STARTON) !== 0;
}

/** `CParticleSystem::Activate`：`start_active`（小写键）为真才在载入后发射。 */
export function particleStartsActive(block: Record<string, string>): boolean {
  if (!entityStateGatingOn()) return true;
  return readBoolKey(block, 'start_active', false);
}
