/** 增强插件：debug 专用枪械玩法（拾取 weapon_elite 后按住左键连续射击）。 */
import type { EnhancePlugin, EnhanceRuntime } from '../../ts-shared/enhance/plugin.js';
import type { EntityEvent } from '../../ts-shared/entity/types.js';

/** 只登记本图实际出现的武器；不照搬其它枪械的数值。 */
export const WEAPON_ELITE = {
  classname: 'weapon_elite',
  displayName: '双持贝瑞塔',
  damage: 24,
  fireInterval: 0.12,
  magazineSize: 30,
  reloadTime: 2.2,
} as const;

const FIRE_REACH = 4096;
const HUD_ID = 'enhance-weapons-hud';

/** 弹匣与射速状态：满弹拾取，打空后自动换弹。 */
export class WeaponAmmoState {
  private equipped = false;
  private ammo = 0;
  private cooldown = 0;
  private reloadLeft = 0;

  get isEquipped(): boolean {
    return this.equipped;
  }

  get magazine(): number {
    return this.ammo;
  }

  get reloading(): boolean {
    return this.reloadLeft > 0;
  }

  equip(classname: string): boolean {
    if (classname !== WEAPON_ELITE.classname) return false;
    this.equipped = true;
    this.ammo = WEAPON_ELITE.magazineSize;
    this.cooldown = 0;
    this.reloadLeft = 0;
    return true;
  }

  update(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0 || !this.equipped) return;
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (this.reloadLeft <= 0) return;
    this.reloadLeft = Math.max(0, this.reloadLeft - dt);
    if (this.reloadLeft === 0) this.ammo = WEAPON_ELITE.magazineSize;
  }

  consumeShot(): boolean {
    if (!this.equipped || this.cooldown > 0 || this.reloadLeft > 0) return false;
    if (this.ammo <= 0) return false;
    this.ammo -= 1;
    this.cooldown = WEAPON_ELITE.fireInterval;
    if (this.ammo === 0) this.reloadLeft = WEAPON_ELITE.reloadTime;
    return true;
  }

  reset(): void {
    this.equipped = false;
    this.ammo = 0;
    this.cooldown = 0;
    this.reloadLeft = 0;
  }
}

export function createWeaponsPlugin(runtime: EnhanceRuntime): EnhancePlugin {
  const state = new WeaponAmmoState();
  let loaded = false;
  let disposed = false;
  let firing = false;
  let rafId = 0;
  let lastFrame = 0;
  let hud: HTMLDivElement | null = null;
  let lastHudText = '';
  let shotTimer: ReturnType<typeof setTimeout> | null = null;
  let hitTimer: ReturnType<typeof setTimeout> | null = null;

  const isLocked = (): boolean => typeof document !== 'undefined' && document.pointerLockElement !== null;

  const ensureHud = (): HTMLDivElement | null => {
    if (hud) return hud;
    if (typeof document === 'undefined' || !document.body) return null;
    const root = document.createElement('div');
    root.id = HUD_ID;
    root.style.cssText =
      'position:fixed;right:18px;bottom:18px;z-index:2147482000;display:none;pointer-events:none;' +
      'padding:8px 12px;border:1px solid rgba(130,225,240,.45);border-radius:4px;background:rgba(8,16,22,.82);' +
      'color:#e7f8ff;font:600 16px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;' +
      'text-shadow:0 1px 2px #000;white-space:nowrap';
    document.body.appendChild(root);
    hud = root;
    return root;
  };

  const syncHud = (): void => {
    const root = ensureHud();
    if (!root) return;
    const text = !loaded || !state.isEquipped
      ? ''
      : state.reloading
        ? `${WEAPON_ELITE.displayName} · 换弹中…`
        : `${WEAPON_ELITE.displayName} · ${state.magazine} / ${WEAPON_ELITE.magazineSize}`;
    if (text === lastHudText) return;
    lastHudText = text;
    root.style.display = text ? 'block' : 'none';
    if (text) root.textContent = text;
  };

  const flashCrosshair = (hit: boolean): void => {
    const crosshair = document.getElementById('crosshair');
    if (!crosshair) return;
    crosshair.classList.remove('firing');
    void crosshair.offsetWidth;
    crosshair.classList.add('firing');
    if (shotTimer) clearTimeout(shotTimer);
    shotTimer = setTimeout(() => crosshair.classList.remove('firing'), 90);
    if (!hit) return;
    crosshair.classList.remove('hit');
    void crosshair.offsetWidth;
    crosshair.classList.add('hit');
    if (hitTimer) clearTimeout(hitTimer);
    hitTimer = setTimeout(() => crosshair.classList.remove('hit'), 180);
  };

  const tryFire = (): void => {
    if (!state.consumeShot()) {
      syncHud();
      return;
    }
    let hit = 0;
    try {
      hit = runtime.attackFromView(WEAPON_ELITE.damage, FIRE_REACH);
    } catch (err) {
      runtime.log(`枪械攻击异常：${String(err)}`);
    }
    flashCrosshair(hit > 0);
    syncHud();
  };

  const onMouseDown = (event: MouseEvent): void => {
    if (!loaded || !isLocked() || event.button !== 0) return;
    event.preventDefault();
    firing = true;
    tryFire();
  };
  const onMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) firing = false;
  };
  const stopFiring = (): void => {
    firing = false;
  };

  const tick = (now: number): void => {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);
    const dt = lastFrame === 0 ? 0 : Math.min(0.25, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;
    state.update(dt);
    if (loaded && firing && isLocked()) tryFire();
    syncHud();
  };

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', stopFiring);
    document.addEventListener('pointerlockchange', stopFiring);
    rafId = requestAnimationFrame(tick);
  }

  return {
    id: 'weapons',
    onMapLoad(): void {
      loaded = true;
      firing = false;
      lastFrame = 0;
      lastHudText = '';
      state.reset();
      syncHud();
    },
    onEvent(event: EntityEvent): void {
      if (event.kind !== 'weapon:picked' || !loaded) return;
      if (!state.equip(event.classname)) return;
      runtime.log(`已装备 ${WEAPON_ELITE.displayName}（${event.targetname || '未命名'}）`);
      syncHud();
    },
    statusText(): string {
      if (!loaded) return '';
      return state.isEquipped
        ? `已装备 ${WEAPON_ELITE.displayName}；左键已由枪械插件接管`
        : '未拾取枪械；左键已由枪械插件接管';
    },
    dispose(): void {
      disposed = true;
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      rafId = 0;
      if (shotTimer) clearTimeout(shotTimer);
      if (hitTimer) clearTimeout(hitTimer);
      shotTimer = null;
      hitTimer = null;
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        window.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('mouseup', onMouseUp);
        window.removeEventListener('blur', stopFiring);
        document.removeEventListener('pointerlockchange', stopFiring);
      }
      hud?.remove();
      hud = null;
      firing = false;
      loaded = false;
      state.reset();
    },
  };
}
