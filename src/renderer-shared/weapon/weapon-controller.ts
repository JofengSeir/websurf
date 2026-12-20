/** 核心第一人称武器控制器：拾取入队、连续射击、HUD 与三维叠加层注册（不再依赖插件宿主）。 */
import type { EntityEvent } from '../../ts-shared/entity/types.js';
import { WEAPON_ELITE, WeaponAmmoState } from '../../ts-shared/gameplay/weapon-state.js';
import type {
  AttackResult,
  FrameOverlay,
  ViewHit,
  ViewRay,
  WeaponVisualsLike,
} from './types.js';

const FIRE_REACH = 4096;
const HUD_ID = 'weapons-hud';

/** 由端渲染器提供的攻击/视线能力；控制器不依赖具体渲染器类。 */
export interface WeaponControllerHost {
  attack(damage: number, reach: number): AttackResult;
  viewRay(): ViewRay | null;
  raycastView(maxDistance: number): ViewHit | null;
  setFrameOverlay(overlay: FrameOverlay | null): void;
  log(message: string): void;
}

export interface WeaponControllerOptions {
  host: WeaponControllerHost;
  /** 端渲染器按自己的 Three 实例创建的叠加层；纯逻辑/无 Three 环境可省略。 */
  visuals?: WeaponVisualsLike | null;
  /** debug 专用的 B 键测试领取；正式玩法只接受地图 `weapon:picked`。 */
  debugGrant?: boolean;
  /** 测试替换 Pointer Lock 判定；默认读取 document.pointerLockElement。 */
  isPointerLocked?: () => boolean;
}

export class WeaponController {
  private readonly host: WeaponControllerHost;
  private readonly state = new WeaponAmmoState();
  private readonly visuals: WeaponVisualsLike | null;
  private readonly debugGrant: boolean;
  private readonly isLocked: () => boolean;
  private loaded = false;
  private disposed = false;
  private firing = false;
  private rafId = 0;
  private lastFrame = 0;
  private hud: HTMLDivElement | null = null;
  private lastHudText = '';
  private shotTimer: ReturnType<typeof setTimeout> | null = null;
  private hitTimer: ReturnType<typeof setTimeout> | null = null;
  private overlayArmed = false;
  private nextSide = 0;

  constructor(options: WeaponControllerOptions) {
    this.host = options.host;
    this.visuals = options.visuals ?? null;
    this.debugGrant = options.debugGrant === true;
    this.isLocked = options.isPointerLocked ?? (() =>
      typeof document !== 'undefined' && document.pointerLockElement !== null);
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.addEventListener('mousedown', this.onMouseDown);
      window.addEventListener('mouseup', this.onMouseUp);
      window.addEventListener('blur', this.stopFiring);
      if (this.debugGrant) window.addEventListener('keydown', this.onDebugGrantKey);
      document.addEventListener('pointerlockchange', this.stopFiring);
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  private ensureHud(): HTMLDivElement | null {
    if (this.hud) return this.hud;
    if (typeof document === 'undefined' || !document.body) return null;
    const root = document.createElement('div');
    root.id = HUD_ID;
    root.style.cssText =
      'position:fixed;right:18px;bottom:18px;z-index:2147482000;display:none;pointer-events:none;' +
      'padding:8px 12px;border:1px solid rgba(130,225,240,.45);border-radius:4px;background:rgba(8,16,22,.82);' +
      'color:#e7f8ff;font:600 16px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;' +
      'text-shadow:0 1px 2px #000;white-space:nowrap';
    document.body.appendChild(root);
    this.hud = root;
    return root;
  }

  private syncHud(): void {
    const root = this.ensureHud();
    if (!root) return;
    const text = !this.loaded
      ? ''
      : !this.state.isEquipped
        ? this.debugGrant ? `${WEAPON_ELITE.displayName} · 未装备 · 按 B 领取测试枪` : ''
        : this.state.reloading
          ? `${WEAPON_ELITE.displayName} · 换弹中…`
          : `${WEAPON_ELITE.displayName} · ${this.state.magazine} / ${WEAPON_ELITE.magazineSize}`;
    if (text === this.lastHudText) return;
    this.lastHudText = text;
    root.style.display = text ? 'block' : 'none';
    if (text) root.textContent = text;
  }

  /** 三维枪模只在装备后注册叠加绘制；换图/卸载必须注销，避免留下上一张图的回调。 */
  private armOverlay(): void {
    if (!this.visuals || this.overlayArmed) return;
    this.visuals.setActive(true);
    this.host.setFrameOverlay((renderer) => this.visuals?.render(renderer));
    this.overlayArmed = true;
  }

  private clearOverlay(): void {
    if (this.overlayArmed) this.host.setFrameOverlay(null);
    this.overlayArmed = false;
    this.visuals?.setActive(false);
    this.visuals?.reset();
  }

  private flashCrosshair(hit: boolean): void {
    if (typeof document === 'undefined') return;
    const crosshair = document.getElementById('crosshair');
    if (!crosshair) return;
    crosshair.classList.remove('firing');
    void (crosshair as HTMLElement).offsetWidth;
    crosshair.classList.add('firing');
    if (this.shotTimer) clearTimeout(this.shotTimer);
    this.shotTimer = setTimeout(() => crosshair.classList.remove('firing'), 90);
    if (!hit) return;
    crosshair.classList.remove('hit');
    void (crosshair as HTMLElement).offsetWidth;
    crosshair.classList.add('hit');
    if (this.hitTimer) clearTimeout(this.hitTimer);
    this.hitTimer = setTimeout(() => crosshair.classList.remove('hit'), 180);
  }

  private tryFire(): void {
    if (!this.state.canFire()) {
      this.syncHud();
      return;
    }
    let result: AttackResult | null = null;
    try {
      result = this.host.attack(WEAPON_ELITE.damage, FIRE_REACH);
    } catch (err) {
      this.host.log(`枪械攻击异常：${String(err)}`);
      return;
    }
    if (!result?.fired || !this.state.consumeShot()) return;
    try {
      this.flashCrosshair(result.hit > 0);
      if (this.visuals) {
        const surface = this.host.raycastView(FIRE_REACH) ?? null;
        const view = this.host.viewRay() ?? null;
        const side = this.nextSide;
        this.nextSide = 1 - side;
        this.visuals.fire(side, result.hit > 0, view, surface);
      }
    } catch (err) {
      this.host.log(`枪械视觉反馈异常：${String(err)}`);
    }
    this.syncHud();
  }

  private readonly onMouseDown = (event: MouseEvent): void => {
    if (!this.loaded || !this.state.isEquipped || !this.isLocked() || event.button !== 0) return;
    event.preventDefault();
    this.firing = true;
    this.tryFire();
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.firing = false;
  };

  private readonly stopFiring = (): void => {
    this.firing = false;
  };

  private readonly onDebugGrantKey = (event: KeyboardEvent): void => {
    if (event.code !== 'KeyB' || event.repeat || !this.loaded || this.state.isEquipped) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable]')) return;
    if (!this.state.equip(WEAPON_ELITE.classname)) return;
    this.armOverlay();
    this.host.log(`调试领取 ${WEAPON_ELITE.displayName}（按 B）`);
    this.syncHud();
  };

  private readonly tick = (now: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.tick);
    const dt = this.lastFrame === 0 ? 0 : Math.min(0.25, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    this.state.update(dt);
    if (this.loaded && this.firing && this.isLocked()) this.tryFire();
    this.syncHud();
  };

  /** 换图/重置时调用：收枪、清空弹态并刷新 HUD。 */
  onMapLoad(): void {
    this.clearOverlay();
    this.loaded = true;
    this.firing = false;
    this.lastFrame = 0;
    this.lastHudText = '';
    this.state.reset();
    this.syncHud();
  }

  /** 宿主把所有实体事件转发到这里；当前只消费地图武器拾取。 */
  onEntityEvent(event: EntityEvent): void {
    if (event.kind !== 'weapon:picked' || !this.loaded) return;
    const classname = (event as { classname?: unknown }).classname;
    if (typeof classname !== 'string' || !this.state.equip(classname)) return;
    this.armOverlay();
    const targetname = (event as { targetname?: unknown }).targetname;
    this.host.log(`已装备 ${WEAPON_ELITE.displayName}（${typeof targetname === 'string' && targetname ? targetname : '未命名'}）`);
    this.syncHud();
  }

  canUsePrimaryAttack(): boolean {
    return this.loaded && this.state.isEquipped;
  }

  /** 诊断用状态行（控制台/测试）。 */
  statusText(): string {
    if (!this.loaded) return '';
    return this.state.isEquipped
      ? `已装备 ${WEAPON_ELITE.displayName}；左键由核心武器控制器接管`
      : this.debugGrant ? '未装备枪械；按 B 领取测试枪（调试）；左键仍为默认攻击' : '未装备枪械；左键为默认攻击';
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    if (this.shotTimer) clearTimeout(this.shotTimer);
    if (this.hitTimer) clearTimeout(this.hitTimer);
    this.shotTimer = null;
    this.hitTimer = null;
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.removeEventListener('mousedown', this.onMouseDown);
      window.removeEventListener('mouseup', this.onMouseUp);
      window.removeEventListener('blur', this.stopFiring);
      if (this.debugGrant) window.removeEventListener('keydown', this.onDebugGrantKey);
      document.removeEventListener('pointerlockchange', this.stopFiring);
    }
    this.hud?.remove();
    this.hud = null;
    if (this.overlayArmed) this.host.setFrameOverlay(null);
    this.overlayArmed = false;
    this.visuals?.dispose();
    this.lastHudText = '';
    this.firing = false;
    this.loaded = false;
    this.state.reset();
  }
}
