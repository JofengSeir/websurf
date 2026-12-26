/** 核心第一人称武器控制器：拾取入队、连续射击、HUD 与三维叠加层注册（不再依赖插件宿主）。 */
import type { EntityEvent } from '../../ts-shared/entity/types.js';
import type { RoundTransitionKind } from '../../ts-shared/gameplay/round-controller.js';
import { PlayerInventory, WEAPON_ELITE, WeaponAmmoState } from '../../ts-shared/gameplay/weapons/weapon-state.js';
import type {
  AttackResult,
  FrameOverlay,
  ViewHit,
  ViewRay,
  WeaponControllerLike,
  WeaponSnapshot,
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
  private readonly state = new WeaponAmmoState();
  private readonly inventory = new PlayerInventory();
  private readonly visuals: WeaponVisualsLike | null;
  private readonly debugGrant: boolean;
  private readonly isLocked: () => boolean;
  private loaded = false;
  private disposed = false;
  private firing = false;
  private rafId = 0;
  private lastFrame = 0;
  private hud: HTMLDivElement | null = null;
  private hudNameEl: HTMLDivElement | null = null;
  private hudCurEl: HTMLSpanElement | null = null;
  private hudMaxEl: HTMLSpanElement | null = null;
  private hudBarTrack: HTMLDivElement | null = null;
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
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  private ensureHud(): HTMLDivElement | null {
    if (this.hud) return this.hud;
    if (typeof document === 'undefined' || !document.body) return null;
    const root = document.createElement('div');
    root.id = HUD_ID;
    root.style.cssText =
      'position:fixed;right:24px;bottom:52px;z-index:2147482000;display:none;pointer-events:none;' +
      'min-width:110px;padding:7px 11px 6px 12px;border-radius:3px;' +
      'border-right:2px solid rgba(196,224,238,.42);' +
      'background:linear-gradient(135deg,rgba(8,12,16,.34),rgba(8,12,16,.14));' +
      'backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);' +
      'color:rgba(234,244,250,.9);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;' +
      'text-align:right;white-space:nowrap;user-select:none;' +
      'transform:perspective(640px) rotateY(-6deg);transform-origin:100% 100%;' +
      'transition:opacity .38s ease,transform .12s ease,border-color .22s ease;';

    const nameEl = document.createElement('div');
    nameEl.style.cssText =
      'font-size:10px;line-height:1.2;letter-spacing:.08em;color:rgba(208,224,236,.58);' +
      'text-shadow:0 1px 2px rgba(0,0,0,.55);';

    const row = document.createElement('div');
    row.style.cssText =
      'display:flex;align-items:baseline;justify-content:flex-end;gap:4px;margin-top:2px;' +
      'font-variant-numeric:tabular-nums;text-shadow:0 1px 3px rgba(0,0,0,.6);';

    const curEl = document.createElement('span');
    curEl.style.cssText = 'font-size:21px;font-weight:500;line-height:1.05;letter-spacing:.02em;';

    const maxEl = document.createElement('span');
    maxEl.style.cssText = 'font-size:11px;font-weight:400;line-height:1;color:rgba(186,206,218,.48);';

    const barTrack = document.createElement('div');
    barTrack.style.cssText =
      'height:2px;margin-top:5px;border-radius:1px;overflow:hidden;background:rgba(255,255,255,.1);';

    const barFill = document.createElement('div');
    barFill.style.cssText =
      'height:100%;width:100%;background:rgba(196,224,238,.68);transform-origin:100% 50%;' +
      'transition:transform .14s ease,background-color .2s ease;';

    row.appendChild(curEl);
    row.appendChild(maxEl);
    barTrack.appendChild(barFill);
    root.appendChild(nameEl);
    root.appendChild(row);
    root.appendChild(barTrack);
    document.body.appendChild(root);

    this.hud = root;
    this.hudNameEl = nameEl;
    this.hudCurEl = curEl;
    this.hudMaxEl = maxEl;
    this.hudBarTrack = barTrack;
    this.hudBarFill = barFill;
    return root;
  }

  /** 开火/换弹/装备时短暂提亮，闲置后自动降不透明度融入视野。 */
  private wakeHud(kick = false): void {
    if (!this.hud) return;
    this.hud.style.opacity = '0.9';
    if (kick) {
      this.hud.style.transform = 'perspective(640px) rotateY(-6deg) translateY(1.5px)';
      if (this.hudKickTimer) clearTimeout(this.hudKickTimer);
      this.hudKickTimer = setTimeout(() => {
        if (this.hud) this.hud.style.transform = 'perspective(640px) rotateY(-6deg)';
      }, 75);
    }
    if (this.hudFadeTimer) clearTimeout(this.hudFadeTimer);
    this.hudFadeTimer = setTimeout(() => {
      if (this.hud && this.state.isEquipped && !this.state.reloading) {
        this.hud.style.opacity = '0.48';
      }
    }, 2200);
  }

  private syncHud(): void {
    const root = this.ensureHud();
    if (!root || !this.hudNameEl || !this.hudCurEl || !this.hudMaxEl || !this.hudBarTrack || !this.hudBarFill) return;
    const key = !this.loaded
      ? 'off'
      : !this.state.isEquipped
        ? (this.debugGrant ? 'hint' : 'off')
        : this.state.infinite
          ? 'infinite'
          : this.state.reloading
            ? 'reload'
            : `ammo:${this.state.magazine}/${WEAPON_ELITE.magazineSize}`;
    if (key === this.lastHudKey) return;
    this.lastHudKey = key;
    this.visuals?.setReloading?.(this.state.reloading);
    if (key === 'off') {
      root.style.display = 'none';
      this.onStateChange?.();
      return;
    }
    root.style.display = 'block';
    if (key === 'hint') {
      if (this.hudFadeTimer) clearTimeout(this.hudFadeTimer);
      root.style.opacity = '0.42';
      root.style.borderRightColor = 'rgba(186,206,218,.24)';
      this.hudNameEl.textContent = WEAPON_ELITE.displayName;
      this.hudCurEl.style.fontSize = '11px';
      this.hudCurEl.style.color = 'rgba(206,222,234,.72)';
      this.hudCurEl.textContent = '按 B 领取';
      this.hudMaxEl.textContent = '';
      this.hudBarTrack.style.display = 'none';
    } else if (key === 'reload') {
      this.wakeHud(false);
      root.style.borderRightColor = 'rgba(196,224,238,.55)';
      this.hudNameEl.textContent = WEAPON_ELITE.displayName;
      this.hudCurEl.style.fontSize = '13px';
      this.hudCurEl.style.color = 'rgba(208,232,244,.86)';
      this.hudCurEl.textContent = '换弹中…';
      this.hudMaxEl.textContent = '';
      this.hudBarTrack.style.display = 'block';
      this.hudBarFill.style.backgroundColor = 'rgba(196,224,238,.45)';
      this.hudBarFill.style.transform = 'scaleX(0.35)';
    } else if (key === 'infinite') {
      this.wakeHud(false);
      root.style.borderRightColor = 'rgba(196,224,238,.55)';
      this.hudNameEl.textContent = WEAPON_ELITE.displayName;
      this.hudCurEl.style.fontSize = '21px';
      this.hudCurEl.style.color = 'rgba(236,245,250,.92)';
      this.hudCurEl.textContent = '∞';
      this.hudMaxEl.textContent = '';
      this.hudBarTrack.style.display = 'block';
      this.hudBarFill.style.backgroundColor = 'rgba(196,224,238,.68)';
      this.hudBarFill.style.transform = 'scaleX(1)';
    } else {
      const ratio = Math.max(0, Math.min(1, this.state.magazine / WEAPON_ELITE.magazineSize));
      const empty = this.state.magazine === 0;
      const low = this.state.magazine <= 6;
      const accent = empty ? 'rgba(229,107,107,.85)' : low ? 'rgba(240,179,92,.85)' : 'rgba(196,224,238,.68)';
      this.wakeHud(false);
      root.style.borderRightColor = empty ? 'rgba(229,107,107,.65)' : low ? 'rgba(240,179,92,.62)' : 'rgba(196,224,238,.42)';
      this.hudNameEl.textContent = WEAPON_ELITE.displayName;
      this.hudCurEl.style.fontSize = '21px';
      this.hudCurEl.style.color = empty ? '#e56b6b' : low ? '#f0b35c' : 'rgba(236,245,250,.92)';
      this.hudCurEl.textContent = String(this.state.magazine);
      this.hudMaxEl.textContent = ` / ${WEAPON_ELITE.magazineSize}`;
      this.hudBarTrack.style.display = 'block';
      this.hudBarFill.style.backgroundColor = accent;
      this.hudBarFill.style.transform = `scaleX(${ratio.toFixed(3)})`;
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
    this.wakeHud(true);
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

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || !this.loaded || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable]')) return;
    if (event.code === 'KeyR' && this.state.isEquipped && this.isLocked()) {
      if (this.state.reload()) {
        this.firing = false;
        this.syncHud();
      }
      return;
    }
    if (event.code === 'KeyG' && (this.state.isEquipped || this.inventory.items.length > 0) && this.isLocked()) {
      this.unequipWeapon();
      return;
    }
    if (!this.debugGrant || event.code !== 'KeyB' || this.state.isEquipped) return;
    if (!this.state.equip(WEAPON_ELITE.classname)) return;
    this.inventory.pickup(WEAPON_ELITE.classname);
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

  /** 换图/重置时调用：收枪、清空装备栏与弹态并刷新 HUD。 */
  onMapLoad(): void {
    this.clearOverlay();
    this.loaded = true;
    this.firing = false;
    this.lastFrame = 0;
    this.lastHudKey = '';
    this.inventory.reset();
    this.state.reset();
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
    this.firing = false;
    this.inventory.onRoundTransition(kind, playerAlive);
    const keepElite = this.inventory.hasClass(WEAPON_ELITE.classname);
    if (keepElite) {
      this.state.equip(WEAPON_ELITE.classname);
      this.armOverlay();
    } else {
      this.state.reset();
      this.clearOverlay();
    }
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
    const item = this.inventory.pickup(classname, targetname);
    if (!item) return;
    if (this.state.equip(classname)) {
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
    if (!this.state.equip(WEAPON_ELITE.classname)) return false;
    this.inventory.pickup(WEAPON_ELITE.classname);
    this.armOverlay();
    this.host.log(`调试领取 ${WEAPON_ELITE.displayName}`);
    this.syncHud();
    return true;
  }

  /** 面板按钮或快捷键触发主动换弹。 */
  reloadWeapon(): boolean {
    if (!this.loaded || !this.state.isEquipped) return false;
    if (!this.state.reload()) return false;
    this.firing = false;
    this.syncHud();
    return true;
  }

  /** 丢出/收起当前持有的武器与绑定神器（地图武器会落到前方地面，冷却后可重新捡回）。 */
  unequipWeapon(): boolean {
    if (!this.loaded || (!this.state.isEquipped && this.inventory.items.length === 0)) return false;
    this.firing = false;
    const dropped = this.host.dropWeapon?.() ?? 0;
    this.inventory.removeByClass(WEAPON_ELITE.classname);
    if (dropped > 0) this.inventory.reset();
    this.state.reset();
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
    if (this.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
    this.rafId = 0;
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
    this.hudNameEl = null;
    this.hudCurEl = null;
    this.hudMaxEl = null;
    this.hudBarTrack = null;
    this.hudBarFill = null;
    if (this.overlayArmed) this.host.setFrameOverlay(null);
    this.overlayArmed = false;
    this.visuals?.dispose();
    this.lastHudKey = '';
    this.firing = false;
    this.loaded = false;
    this.state.reset();
  }
}
