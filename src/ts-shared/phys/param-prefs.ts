/** 物理面板参数的持久化（localStorage）。 */

/** localStorage 键前缀；完整键 = 前缀 + app。 */
export const PHYSICS_PREFS_KEY_PREFIX = 'vbsp:physicsPrefs:';

/** 当前存储结构版本。字段语义变化时 +1。 */
export const PHYSICS_PREFS_VERSION = 1;

/** 持久化允许的取值类型（与 ParamDef.value / game config 一致）。 */
export type PhysicsParamValue = number | boolean;

/** 物理参数覆盖表（内存形态，来源一律视为「手动」）。 */
export type PhysicsParamOverrides = Record<string, PhysicsParamValue>;

/** 构造某端的完整存储键。 */
export function physicsPrefsKey(app: string): string {
  return `${PHYSICS_PREFS_KEY_PREFIX}${app}`;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isAllowedValue(value: unknown): value is PhysicsParamValue {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

/** 读取某端持久化的物理参数覆盖。 */
export function loadPhysicsParamPrefs(
  app: string,
  allowedNames: readonly string[],
): PhysicsParamOverrides {
  const store = storage();
  if (!store) return {};
  const raw = store.getItem(physicsPrefsKey(app));
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const record = parsed as { version?: unknown; params?: unknown };
  if (record.version !== PHYSICS_PREFS_VERSION) return {};
  if (!record.params || typeof record.params !== 'object') return {};
  const allowed = new Set(allowedNames);
  const out: PhysicsParamOverrides = {};
  for (const [name, value] of Object.entries(record.params as Record<string, unknown>)) {
    if (!allowed.has(name) || !isAllowedValue(value)) continue;
    out[name] = value;
  }
  return out;
}

/** 保存某端物理参数覆盖。空表等价于清除（避免留下 `{"params":{}}` 的脏键）。 */
export function savePhysicsParamPrefs(
  app: string,
  values: Readonly<PhysicsParamOverrides>,
  allowedNames: readonly string[],
): void {
  const store = storage();
  if (!store) return;
  const allowed = new Set(allowedNames);
  const params: PhysicsParamOverrides = {};
  for (const [name, value] of Object.entries(values)) {
    if (!allowed.has(name) || !isAllowedValue(value)) continue;
    params[name] = value;
  }
  if (Object.keys(params).length === 0) {
    clearPhysicsParamPrefs(app);
    return;
  }
  try {
    store.setItem(
      physicsPrefsKey(app),
      JSON.stringify({ version: PHYSICS_PREFS_VERSION, params }),
    );
  } catch {
    // 配额/隐私模式：不持久化，面板照常工作。
  }
}

/** 清除某端持久化的物理参数缓存（面板「恢复默认」时调用）。 */
export function clearPhysicsParamPrefs(app: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(physicsPrefsKey(app));
  } catch {
    // 忽略：清不掉也不该影响面板。
  }
}
