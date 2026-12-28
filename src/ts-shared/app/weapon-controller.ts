/** 核心第一人称武器控制器：拾取入队、连续射击、HUD 与三维叠加层注册（不再依赖插件宿主）。 */
import type { EntityEvent } from '../entity/types.js';
import type { RoundTransitionKind } from '../gameplay/round-controller.js';
import { WEAPON_ELITE } from '../gameplay/weapons/weapon-state.js';
import type {
  AttackResult,
  FrameOverlay,
  ViewHit,
  ViewRay,
  WeaponControllerLike,
  WeaponSnapshot,
  WeaponVisualsLike,
} from '../gameplay/weapons/weapon-types.js';

import { FIRE_REACH, WeaponSimulation } from '../gameplay/weapons/weapon-simulation.js';
const HUD_ID = 'weapons-hud';

/** 由端渲染器提供的攻击/视线能力；控制器不依赖具体渲染器类。 */
export interface WeaponControllerHost {
  attack(damage: number, reach: number): AttackResult;
  viewRay(): ViewRay | null;
  raycastView(maxDistance: number): ViewHit | null;
  setFrameOverlay(overlay: FrameOverlay | null): void;
  dropWeapon?(): number;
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

export class WeaponController implements WeaponControllerLike {
  private readonly host: WeaponControllerHost;
  private readonly simulation: WeaponSimulation;
  private get state() { return this.simulation.state; }
  private get inventory() { return this.simulation.inventory; }
  private readonly visuals: WeaponVisualsLike | null;
  private readonly debugGrant: boolean;
  private readonly isLocked: () => boolean;
  private loaded = false;
  private disposed = false;
  private hud: HTMLDivElement | null = null;
  private hudCurEl: HTMLSpanElement | null = null;
  private hudMaxEl: HTMLSpanElement | null = null;
  private hudBarFill: HTMLDivElement | null = null;
  private lastHudKey = '';
  private shotTimer: ReturnType<typeof setTimeout> | null = null;
  private hitTimer: ReturnType<typeof setTimeout> | null = null;
  private hudFadeTimer: ReturnType<typeof setTimeout> | null = null;
  private hudKickTimer: ReturnType<typeof setTimeout> | null = null;
  private overlayArmed = false;
  private nextSide = 0;
  private showModel = true;
  private showEffects = true;
  private onStateChange: (() => void) | null = null;

  constructor(options: WeaponControllerOptions) {
    this.host = options.host;
    this.simulation = new WeaponSimulation((damage, reach) => this.host.attack(damage, reach));
    this.visuals = options.visuals ?? null;
    this.debugGrant = options.debugGrant === true;
    this.isLocked = options.isPointerLocked ?? (() =>
      typeof document !== 'undefined' && document.pointerLockElement !== null);
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.addEventListener('mousedown', this.onMouseDown);
      window.addEventListener('mouseup', this.onMouseUp);
      window.addEventListener('blur', this.stopFiring);
      window.addEventListener('keydown', this.onKeyDown);
      document.addEventListener('pointerlockchange', this.stopFiring);
    }
  }

  private ensureHud(): HTMLDivElement | null {
    if (this.hud) return this.hud;
    if (typeof document === 'undefined' || !document.body) return null;
    const root = document.createElement('div');
    root.id = HUD_ID;
    root.style.cssText =
      'position:fixed;right:16px;bottom:42px;z-index:2147482000;display:none;pointer-events:none;' +
      'width:clamp(110px,9vw,150px);padding:8px 12px 10px 14px;box-sizing:content-box;user-select:none;' +
      'background:linear-gradient(105deg,#09141dbd,#080f16ed);backdrop-filter:blur(8px);' +
      'clip-path:polygon(12px 0,100% 0,100% 100%,0 100%,0 12px);border-right:3px solid currentColor;' +
      'font:600 11px/1.2 system-ui,sans-serif;letter-spacing:.12em;white-space:nowrap;' +
      'transition:opacity .28s,transform .08s,color .18s;';
    const nameEl = document.createElement('div');
    nameEl.style.cssText = 'display:flex;align-items:center;gap:5px;';
    const icon = document.createElement('span');
    icon.style.cssText = 'width:27px;height:17px;';
    icon.innerHTML = '<svg viewBox="0 0 40 24" fill="currentColor" aria-hidden="true">' +
      '<path opacity=".48" d="M9 1h30v6h-8V4H9z"/>' +
      '<path fill-rule="evenodd" d="M1 6h28v7h-3l3 9h-8l-3-7h-6l-2-3H1zm12 6 1 2h4l-1-2z"/></svg>';
    const label = document.createElement('span');
    label.textContent = WEAPON_ELITE.displayName;
    nameEl.appendChild(icon);
    nameEl.appendChild(label);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:baseline;justify-content:flex-end;gap:7px;font-variant-numeric:tabular-nums;';
    const curEl = document.createElement('span');
    curEl.style.cssText = 'font:700 clamp(26px,2.2vw,36px)/1.1 Consolas,monospace;letter-spacing:-.04em;';
    const maxEl = document.createElement('span');
    maxEl.style.cssText = 'font:600 14px Consolas,monospace;color:#aec1ce;';
    const barTrack = document.createElement('div');
    barTrack.style.cssText =
      'height:6px;margin-top:6px;background:#ffffff32;transform:skewX(-12deg);' +
      `mask-image:repeating-linear-gradient(90deg,#000 0 calc(100% / ${WEAPON_ELITE.magazineSize} - 1px),transparent 0 calc(100% / ${WEAPON_ELITE.magazineSize}));`;
    const barFill = document.createElement('div');
    barFill.style.cssText = 'height:100%;background:currentColor;transform-origin:left;transition:transform .06s linear;';

    row.appendChild(curEl);
    row.appendChild(maxEl);
    barTrack.appendChild(barFill);
    root.appendChild(nameEl);
    root.appendChild(row);
    root.appendChild(barTrack);
    document.body.appendChild(root);

    this.hud = root;
    this.hudCurEl = curEl;
    this.hudMaxEl = maxEl;
    this.hudBarFill = barFill;
    return root;
  }

  /** 开火/换弹/装备时短暂提亮，闲置后自动降不透明度融入视野。 */
  private wakeHud(kick = false): void {
    if (!this.hud) return;
    this.hud.style.opacity = '1';
    if (kick) {
      this.hud.style.transform = 'translateY(2px)';
      if (this.hudKickTimer) clearTimeout(this.hudKickTimer);
      this.hudKickTimer = setTimeout(() => {
        if (this.hud) this.hud.style.transform = 'none';
      }, 75);
    }
    if (this.hudFadeTimer) clearTimeout(this.hudFadeTimer);
    this.hudFadeTimer = setTimeout(() => {
      if (this.hud && this.state.isEquipped && !this.state.reloading) {
        this.hud.style.opacity = '0.86';
      }
    }, 2200);
  }

  private reloadSegments = 0;

  private syncHud(): void {
    const root = this.ensureHud();
    if (!root || !this.hudCurEl || !this.hudMaxEl || !this.hudBarFill) return;
    const { isEquipped, infinite, reloading, magazine } = this.state;
    const capacity = WEAPON_ELITE.magazineSize;
    const key = !this.loaded || !isEquipped ? 'off' : infinite ? 'infinite' : reloading ? 'reload' : String(magazine);
    if (key === this.lastHudKey) return;
    this.lastHudKey = key;
    this.reloadSegments = 0;
    this.visuals?.setReloading?.(reloading);
    root.style.display = key === 'off' ? 'none' : 'block';
    if (key !== 'off') {
      this.wakeHud();
      const ratio = infinite ? 1 : magazine / capacity;
      const low = !reloading && ratio <= 0.2;
      root.style.color = reloading ? '#84caff' : low ? (magazine ? '#ffbf64' : '#ff7474') : '#74efdb';
      this.hudCurEl.style.color = low ? 'inherit' : '#f2f8ff';
      this.hudCurEl.textContent = infinite ? '∞' : String(magazine);
      this.hudMaxEl.textContent = reloading ? '换弹中' : infinite ? '无限' : ` / ${capacity}`;
      this.hudBarFill.style.transform = `scaleX(${reloading ? 0 : ratio})`;
    }
    this.onStateChange?.();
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

  step(dt: number): void {
    if (this.disposed || !this.loaded) return;
    const reloading = this.state.reloading;
    let result: AttackResult | null;
    try {
      result = this.simulation.step(dt, this.isLocked());
    } catch (err) {
      this.host.log(`攻击失败 ${String(err)}`);
      return;
    }
    if (!result) {
      if (reloading !== this.state.reloading) this.syncHud();
      else if (reloading && this.hudBarFill) {
        const progress = Math.floor(this.state.reloadProgress * WEAPON_ELITE.magazineSize);
        if (progress !== this.reloadSegments) {
          this.reloadSegments = progress;
          this.hudBarFill.style.transform = `scaleX(${progress / WEAPON_ELITE.magazineSize})`;
        }
      }
      return;
    }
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
    this.wakeHud(true);
  }

  private readonly onMouseDown = (event: MouseEvent): void => {
    if (!this.loaded || !this.state.isEquipped || !this.isLocked() || event.button !== 0) return;
    event.preventDefault();
    this.simulation.trigger(true);
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.simulation.trigger(false);
  };

  private readonly stopFiring = (): void => {
    this.simulation.cancelInput();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || !this.loaded || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable]')) return;
    if (event.code === 'KeyR' && this.state.isEquipped && this.isLocked()) {
      this.reloadWeapon();
      return;
    }
    if (event.code === 'KeyG' && (this.state.isEquipped || this.inventory.items.length > 0) && this.isLocked()) {
      this.unequipWeapon();
      return;
    }
    if (event.code === 'KeyB') this.grantDebugWeapon();
  };


  /** 换图/重置时调用：收枪、清空装备栏与弹态并刷新 HUD。 */
  onMapLoad(): void {
    this.clearOverlay();
    this.loaded = true;
    this.lastHudKey = '';
    this.simulation.reset();
    this.syncHud();
  }

  /**
   * 回合/关卡切换时同步装备与枪模：
   * - next-round：存活保留已持武器/道具并刷新开局快照；死亡清空。
   * - reset-stage：回滚到本关开局快照（上一关带过来的不丢，本关新捡的随关卡复原）。
   * - restart-map：全部清空。
   */
  onRoundTransition(kind: RoundTransitionKind, playerAlive: boolean): void {
    if (!this.loaded) return;
    this.simulation.transition(kind, playerAlive);
    if (this.state.isEquipped) this.armOverlay();
    else this.clearOverlay();
    this.lastHudKey = '';
    this.syncHud();
    this.onStateChange?.();
  }

  /** 宿主把所有实体事件转发到这里；消费地图武器与神器道具拾取。 */
  onEntityEvent(event: EntityEvent): void {
    if (event.kind !== 'weapon:picked' || !this.loaded) return;
    const classname = (event as { classname?: unknown }).classname;
    if (typeof classname !== 'string') return;
    const targetname = typeof (event as { targetname?: unknown }).targetname === 'string'
      ? (event as { targetname: string }).targetname
      : '';
    const pickup = this.simulation.pickup(classname, targetname);
    if (!pickup) return;
    const { item, equipped } = pickup;
    if (equipped) {
      this.armOverlay();
      this.host.log(`已装备 ${WEAPON_ELITE.displayName}（${targetname || '未命名'}）`);
    } else {
      this.host.log(`已拾取 ${item.displayName}${targetname ? `（${targetname}）` : ''}`);
    }
    this.syncHud();
    this.onStateChange?.();
  }

  canUsePrimaryAttack(): boolean {
    return this.loaded && this.state.isEquipped;
  }

  /** 面板按钮或快捷键触发调试领取双持贝瑞塔（仅 debugGrant 开启且已载图时生效）。 */
  grantDebugWeapon(): boolean {
    if (!this.debugGrant || !this.loaded || this.state.isEquipped) return false;
    if (!this.simulation.pickup(WEAPON_ELITE.classname)?.equipped) return false;
    this.armOverlay();
    this.host.log(`调试领取 ${WEAPON_ELITE.displayName}`);
    this.syncHud();
    return true;
  }

  /** 面板按钮或快捷键触发主动换弹。 */
  reloadWeapon(): boolean {
    if (!this.loaded || !this.state.isEquipped) return false;
    return this.simulation.requestReload();
  }

  /** 丢出/收起当前持有的武器与绑定神器（地图武器会落到前方地面，冷却后可重新捡回）。 */
  unequipWeapon(): boolean {
    if (!this.loaded || (!this.state.isEquipped && this.inventory.items.length === 0)) return false;
    const dropped = this.host.dropWeapon?.() ?? 0;
    this.simulation.unequip(dropped);
    this.clearOverlay();
    this.host.log(dropped > 0 ? '已丢出武器与绑定神器（落点在前方地面）' : `调试收起 ${WEAPON_ELITE.displayName}`);
    this.syncHud();
    this.onStateChange?.();
    return true;
  }

  /** 调试面板原地触发一次纯视觉击发（无需锁鼠标，便于观察套筒后坐与抛壳）。 */
  testFireVisual(): boolean {
    if (!this.loaded || !this.state.isEquipped || !this.visuals) return false;
    const side = this.nextSide;
    this.nextSide = 1 - side;
    this.visuals.fire(side, false, null, null);
    return true;
  }

  /** 调试面板切换枪模可见性与瞬时火光/抛壳特效。 */
  setVisualOptions(opts: { showModel?: boolean; showEffects?: boolean }): void {
    if (opts.showModel !== undefined) {
      this.showModel = opts.showModel;
      this.visuals?.setModelVisible?.(this.showModel);
    }
    if (opts.showEffects !== undefined) {
      this.showEffects = opts.showEffects;
      this.visuals?.setEffectsEnabled?.(this.showEffects);
    }
    this.onStateChange?.();
  }

  /** 调试面板开关无限子弹（不扣弹匣、不换弹）。 */
  setInfiniteAmmo(enabled: boolean): void {
    this.state.setInfinite(enabled);
    this.lastHudKey = '';
    this.syncHud();
    this.onStateChange?.();
  }

  getSnapshot(): WeaponSnapshot {
    return {
      loaded: this.loaded,
      equipped: this.state.isEquipped,
      reloading: this.state.reloading,
      magazine: this.state.magazine,
      magazineSize: WEAPON_ELITE.magazineSize,
      infiniteAmmo: this.state.infinite,
      showModel: this.showModel,
      showEffects: this.showEffects,
      items: this.inventory.items(),
    };
  }

  setOnStateChange(cb: (() => void) | null): void {
    this.onStateChange = cb;
  }

  /** 诊断用状态行（控制台/测试）。 */
  statusText(): string {
    if (!this.loaded) return '';
    return this.state.isEquipped
      ? `已装备 ${WEAPON_ELITE.displayName}；左键由调试武器控制器接管`
      : this.debugGrant ? '未装备枪械；按 B 领取测试枪（仅 debug）；左键仍为默认攻击' : '未装备枪械；左键为默认攻击';
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.shotTimer) clearTimeout(this.shotTimer);
    if (this.hitTimer) clearTimeout(this.hitTimer);
    if (this.hudFadeTimer) clearTimeout(this.hudFadeTimer);
    if (this.hudKickTimer) clearTimeout(this.hudKickTimer);
    this.shotTimer = null;
    this.hitTimer = null;
    this.hudFadeTimer = null;
    this.hudKickTimer = null;
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.removeEventListener('mousedown', this.onMouseDown);
      window.removeEventListener('mouseup', this.onMouseUp);
      window.removeEventListener('blur', this.stopFiring);
      window.removeEventListener('keydown', this.onKeyDown);
      document.removeEventListener('pointerlockchange', this.stopFiring);
    }
    this.hud?.remove();
    this.hud = null;
    this.hudCurEl = null;
    this.hudMaxEl = null;
    this.hudBarFill = null;
    if (this.overlayArmed) this.host.setFrameOverlay(null);
    this.overlayArmed = false;
    this.visuals?.dispose();
    this.lastHudKey = '';
    this.simulation.cancelInput();
    this.loaded = false;
    this.state.reset();
  }
}
