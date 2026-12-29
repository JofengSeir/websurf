/** 共享烟雾实体分类，供地图装配、模板、实体 I/O 与观察渲染使用。 */
export const SMOKE_CLASSES = [
  'env_smokestack', 'env_steam', 'env_smoketrail', 'func_smokevolume', 'func_dustcloud',
] as const;

export function isSmokeClass(name: string): boolean {
  return SMOKE_CLASSES.some(cls => cls === name);
}

export function smokeStartsActive(name: string, initialState?: string, startDisabled?: string): boolean {
  if (name.startsWith('func_')) return startDisabled?.trim() !== '1';
  return name === 'env_smoketrail' || initialState?.trim() !== '0';
}
