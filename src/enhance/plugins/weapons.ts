/** 增强插件：debug 专用枪械玩法（拾取 weapon_elite 后按住左键连续射击）。 */
import type { EnhanceAttackResult, EnhancePlugin, EnhanceRuntime } from '../../ts-shared/enhance/plugin.js';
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
const FX_ROOT_ID = 'enhance-weapons-fx';
const FX_STYLE_ID = 'enhance-weapons-fx-style';
const FX_CSS =
  '#enhance-weapons-fx{position:fixed;inset:0;z-index:2147481900;pointer-events:none;overflow:hidden}' +
  '.enh-weapon-flash{position:absolute;left:0;top:0;width:96px;height:60px;margin:-30px 0 0 -8px;opacity:0;' +
  'background:radial-gradient(ellipse at 20% 50%,#fff 0 12%,#fff2b8 24%,rgba(255,190,80,.85) 42%,rgba(255,120,30,0) 70%);' +
  'clip-path:polygon(0 50%,18% 38%,10% 0,33% 30%,45% 5%,52% 34%,94% 24%,72% 47%,100% 50%,70% 54%,88% 78%,55% 66%,42% 96%,34% 66%,10% 100%,22% 61%);' +
  'transform-origin:8px 50%;filter:drop-shadow(0 0 6px rgba(255,220,130,.85))}' +
  '.enh-weapon-tracer{position:absolute;left:0;top:0;height:2px;margin-top:-1px;border-radius:2px;opacity:0;transform-origin:0 50%;' +
  'background:linear-gradient(90deg,rgba(255,237,179,.2),rgba(255,246,207,.95) 55%,rgba(255,196,99,.6));' +
  'box-shadow:0 0 6px rgba(255,206,114,.65)}' +
  '.enh-weapon-hit{position:absolute;left:0;top:0;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;opacity:0;' +
  'background:radial-gradient(circle,#fff 0 24%,rgba(255,230,140,.9) 45%,rgba(255,190,70,0) 70%);box-shadow:0 0 10px rgba(255,220,130,.8)}' +
  '@keyframes enh-weapon-flash-on{0%{opacity:0}18%{opacity:1}100%{opacity:0}}' +
  '@keyframes enh-weapon-tracer-on{0%{opacity:0}12%{opacity:.95}60%{opacity:.6}100%{opacity:0}}' +
  '@keyframes enh-weapon-hit-on{0%{opacity:0;transform:scale(.4)}18%{opacity:1}100%{opacity:0;transform:scale(1.8)}}' +
  '.enh-weapon-flash.on{animation:enh-weapon-flash-on .09s ease-out both}' +
  '.enh-weapon-tracer.on{animation:enh-weapon-tracer-on .095s linear both}' +
  '.enh-weapon-hit.on{animation:enh-weapon-hit-on .16s ease-out both}';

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

  canFire(): boolean {
    return this.equipped && this.cooldown <= 0 && this.reloadLeft <= 0 && this.ammo > 0;
  }

  consumeShot(): boolean {
    if (!this.canFire()) return false;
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
  let fxRoot: HTMLDivElement | null = null;
  let fxFlash: HTMLDivElement | null = null;
  let fxTracer: HTMLDivElement | null = null;
  let fxHit: HTMLDivElement | null = null;
  let fxStyle: HTMLStyleElement | null = null;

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
    const text = !loaded
      ? ''
      : !state.isEquipped
        ? `${WEAPON_ELITE.displayName} · 未装备 · 按 B 领取测试枪`
        : state.reloading
          ? `${WEAPON_ELITE.displayName} · 换弹中…`
          : `${WEAPON_ELITE.displayName} · ${state.magazine} / ${WEAPON_ELITE.magazineSize}`;
    if (text === lastHudText) return;
    lastHudText = text;
    root.style.display = text ? 'block' : 'none';
    if (text) root.textContent = text;
  };

  /** 纯 DOM 的枪口闪光/曳光/命中闪光；只有宿主确认已经开火后才显示。 */
  const ensureFx = (): void => {
    if (fxRoot) return;
    if (typeof document === 'undefined' || !document.body) return;
    if (!fxStyle) {
      const style = document.createElement('style');
      style.id = FX_STYLE_ID;
      style.textContent = FX_CSS;
      (document.head ?? document.body).appendChild(style);
      fxStyle = style;
    }
    const root = document.createElement('div');
    root.id = FX_ROOT_ID;
    root.setAttribute('aria-hidden', 'true');
    const flash = document.createElement('div');
    flash.className = 'enh-weapon-flash';
    const tracer = document.createElement('div');
    tracer.className = 'enh-weapon-tracer';
    const hit = document.createElement('div');
    hit.className = 'enh-weapon-hit';
    root.appendChild(flash);
    root.appendChild(tracer);
    root.appendChild(hit);
    document.body.appendChild(root);
    fxRoot = root;
    fxFlash = flash;
    fxTracer = tracer;
    fxHit = hit;
  };

  const restartFx = (el: HTMLDivElement): void => {
    el.classList.remove('on');
    void el.offsetWidth;
    el.classList.add('on');
  };

  const showShotFx = (hit: boolean): void => {
    if (typeof window === 'undefined') return;
    ensureFx();
    if (!fxFlash || !fxTracer || !fxHit) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const cx = vw / 2;
    const cy = vh / 2;
    const mx = cx + Math.min(135, vw * 0.08);
    const my = vh - Math.min(160, vh * 0.16);
    const dx = cx - mx;
    const dy = cy - my;
    const angle = Math.atan2(dy, dx);
    fxFlash.style.left = `${mx}px`;
    fxFlash.style.top = `${my}px`;
    fxFlash.style.transform = `rotate(${angle}rad)`;
    fxTracer.style.left = `${mx}px`;
    fxTracer.style.top = `${my}px`;
    fxTracer.style.width = `${Math.hypot(dx, dy)}px`;
    fxTracer.style.transform = `rotate(${angle}rad)`;
    restartFx(fxFlash);
    restartFx(fxTracer);
    fxHit.classList.remove('on');
    if (hit) {
      fxHit.style.left = `${cx}px`;
      fxHit.style.top = `${cy}px`;
      restartFx(fxHit);
    }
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
    if (!state.canFire()) {
      syncHud();
      return;
    }
    let result: EnhanceAttackResult | null = null;
    try {
      result = runtime.attackFromView(WEAPON_ELITE.damage, FIRE_REACH);
    } catch (err) {
      runtime.log(`枪械攻击异常：${String(err)}`);
      return;
    }
    if (!result?.fired || !state.consumeShot()) return;
    flashCrosshair(result.hit > 0);
    showShotFx(result.hit > 0);
    syncHud();
  };

  const onMouseDown = (event: MouseEvent): void => {
    if (!loaded || !state.isEquipped || !isLocked() || event.button !== 0) return;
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
  /** 仅 debug 的便捷入口：地图本图正常路线拿不到武器时可按 B 直接领取测试枪。 */
  const onDebugGrantKey = (event: KeyboardEvent): void => {
    if (event.code !== 'KeyB' || event.repeat || !loaded || state.isEquipped) return;
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable]')) return;
    if (!state.equip(WEAPON_ELITE.classname)) return;
    runtime.log(`调试领取 ${WEAPON_ELITE.displayName}（按 B）`);
    runtime.refreshStatus?.();
    syncHud();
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
    window.addEventListener('keydown', onDebugGrantKey);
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
      runtime.refreshStatus?.();
      syncHud();
    },
    canUsePrimaryAttack(): boolean {
      return loaded && state.isEquipped;
    },
    statusText(): string {
      if (!loaded) return '';
      return state.isEquipped
        ? `已装备 ${WEAPON_ELITE.displayName}；左键由枪械插件接管`
        : '未装备枪械；按 B 领取测试枪（调试）；左键仍为默认攻击';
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
        window.removeEventListener('keydown', onDebugGrantKey);
        document.removeEventListener('pointerlockchange', stopFiring);
      }
      hud?.remove();
      hud = null;
      fxRoot?.remove();
      fxRoot = null;
      fxFlash = null;
      fxTracer = null;
      fxHit = null;
      fxStyle?.remove();
      fxStyle = null;
      lastHudText = '';
      firing = false;
      loaded = false;
      state.reset();
    },
  };
}
