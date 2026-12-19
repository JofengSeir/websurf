/** 枪械道具的共享运行时：拾取装备、弹匣/备弹、射速冷却与换弹计时。 */

/** 单类枪械的固定数值；地图 `weapon_*` 拾取后按此装备到玩家。 */
export interface WeaponSpec {
  className: string;
  displayName: string;
  damage: number;
  /** 两发之间的最短间隔（秒）。 */
  fireInterval: number;
  magazineSize: number;
  reserveAmmo: number;
  reloadTime: number;
  automatic: boolean;
}

/** 当前枪械的只读 HUD 快照；未装备枪械时为 `null`。 */
export interface WeaponHudState {
  className: string;
  displayName: string;
  magazine: number;
  magazineSize: number;
  reserve: number;
  reloading: boolean;
  automatic: boolean;
}

/** 一次开火尝试的结果；`fired=false` 时 `hit` 恒为 0（空仓、换弹或冷却中）。 */
export interface AttackOutcome {
  fired: boolean;
  hit: number;
}

/**
 * 常用枪械的共享数值表。这里只提供一套轻量玩法数值，复刻的是一次拾取换枪、
 * 单发/连发、弹匣与备弹的交互闭环，而非 CS:S 逐项武器模拟。
 */
const WEAPON_SPECS: Readonly<Record<string, WeaponSpec>> = {
  weapon_elite: { className: 'weapon_elite', displayName: '双持贝瑞塔', damage: 24, fireInterval: 0.12, magazineSize: 30, reserveAmmo: 120, reloadTime: 2.2, automatic: true },
  weapon_deagle: { className: 'weapon_deagle', displayName: '沙漠之鹰', damage: 40, fireInterval: 0.35, magazineSize: 7, reserveAmmo: 35, reloadTime: 2.2, automatic: false },
  weapon_glock: { className: 'weapon_glock', displayName: '格洛克 18 型', damage: 18, fireInterval: 0.15, magazineSize: 20, reserveAmmo: 120, reloadTime: 2.0, automatic: false },
  weapon_usp_silencer: { className: 'weapon_usp_silencer', displayName: 'USP 消音版', damage: 24, fireInterval: 0.17, magazineSize: 12, reserveAmmo: 100, reloadTime: 2.2, automatic: false },
  weapon_hkp2000: { className: 'weapon_hkp2000', displayName: 'P2000', damage: 22, fireInterval: 0.17, magazineSize: 13, reserveAmmo: 52, reloadTime: 2.0, automatic: false },
  weapon_p250: { className: 'weapon_p250', displayName: 'P250', damage: 22, fireInterval: 0.18, magazineSize: 13, reserveAmmo: 26, reloadTime: 2.0, automatic: false },
  weapon_fiveseven: { className: 'weapon_fiveseven', displayName: 'Five-SeveN', damage: 20, fireInterval: 0.15, magazineSize: 20, reserveAmmo: 100, reloadTime: 2.0, automatic: false },
  weapon_tec9: { className: 'weapon_tec9', displayName: 'Tec-9', damage: 18, fireInterval: 0.10, magazineSize: 32, reserveAmmo: 120, reloadTime: 2.3, automatic: false },
  weapon_cz75a: { className: 'weapon_cz75a', displayName: 'CZ75 自动手枪', damage: 24, fireInterval: 0.10, magazineSize: 12, reserveAmmo: 12, reloadTime: 2.2, automatic: true },
  weapon_ak47: { className: 'weapon_ak47', displayName: 'AK-47', damage: 36, fireInterval: 0.10, magazineSize: 30, reserveAmmo: 90, reloadTime: 2.5, automatic: true },
  weapon_m4a1: { className: 'weapon_m4a1', displayName: 'M4A1', damage: 30, fireInterval: 0.09, magazineSize: 20, reserveAmmo: 90, reloadTime: 3.0, automatic: true },
  weapon_m4a1_silencer: { className: 'weapon_m4a1_silencer', displayName: 'M4A1 消音版', damage: 30, fireInterval: 0.09, magazineSize: 20, reserveAmmo: 80, reloadTime: 3.0, automatic: true },
  weapon_awp: { className: 'weapon_awp', displayName: 'AWP', damage: 115, fireInterval: 1.45, magazineSize: 10, reserveAmmo: 30, reloadTime: 3.2, automatic: false },
  weapon_p90: { className: 'weapon_p90', displayName: 'P90', damage: 18, fireInterval: 0.07, magazineSize: 50, reserveAmmo: 100, reloadTime: 3.4, automatic: true },
  weapon_bizon: { className: 'weapon_bizon', displayName: 'PP-野牛', damage: 14, fireInterval: 0.08, magazineSize: 64, reserveAmmo: 120, reloadTime: 2.5, automatic: true },
  weapon_negev: { className: 'weapon_negev', displayName: '内格夫', damage: 20, fireInterval: 0.08, magazineSize: 150, reserveAmmo: 200, reloadTime: 5.0, automatic: true },
  weapon_m249: { className: 'weapon_m249', displayName: 'M249', damage: 25, fireInterval: 0.08, magazineSize: 100, reserveAmmo: 200, reloadTime: 4.5, automatic: true },
};

export function weaponSpecFor(classname: string): WeaponSpec | null {
  return WEAPON_SPECS[classname.toLowerCase()] ?? null;
}

/** 玩家当前枪械的弹药与换弹状态；每帧由 `EntityGameplay.update` 推进计时。 */
export class WeaponController {
  private spec: WeaponSpec | null = null;
  private magazine = 0;
  private reserve = 0;
  private cooldown = 0;
  private reloadRemaining = 0;

  get equipped(): boolean {
    return this.spec !== null;
  }

  get hud(): WeaponHudState | null {
    const spec = this.spec;
    if (!spec) return null;
    return {
      className: spec.className,
      displayName: spec.displayName,
      magazine: this.magazine,
      magazineSize: spec.magazineSize,
      reserve: this.reserve,
      reloading: this.reloadRemaining > 0,
      automatic: spec.automatic,
    };
  }

  /** 拾取即替换为当前枪械的满弹状态；未登记的非枪械道具返回 false（保留原行为）。 */
  equip(classname: string): boolean {
    const spec = weaponSpecFor(classname);
    if (!spec) return false;
    this.spec = spec;
    this.magazine = spec.magazineSize;
    this.reserve = spec.reserveAmmo;
    this.cooldown = 0;
    this.reloadRemaining = 0;
    return true;
  }

  /** 推进射速冷却与换弹；传负/非有限值时不改状态。 */
  update(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    const spec = this.spec;
    if (!spec) return;
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (this.reloadRemaining <= 0) return;
    this.reloadRemaining = Math.max(0, this.reloadRemaining - dt);
    if (this.reloadRemaining > 0) return;
    const need = Math.max(0, spec.magazineSize - this.magazine);
    const take = Math.min(need, this.reserve);
    this.magazine += take;
    this.reserve -= take;
  }

  /** 开一枪；空仓时自动开始换弹，冷却/换弹中返回 null（保留当前弹匣状态）。 */
  consumeShot(): WeaponSpec | null {
    const spec = this.spec;
    if (!spec) return null;
    if (this.reloadRemaining > 0 || this.cooldown > 0) return null;
    if (this.magazine <= 0) {
      this.startReload();
      return null;
    }
    this.magazine--;
    this.cooldown = spec.fireInterval;
    if (this.magazine <= 0 && this.reserve > 0) this.startReload();
    return spec;
  }

  /** 主动换弹；弹匣已满、备弹为 0 或已在换弹时返回 false。 */
  reload(): boolean {
    return this.startReload();
  }

  reset(): void {
    this.spec = null;
    this.magazine = 0;
    this.reserve = 0;
    this.cooldown = 0;
    this.reloadRemaining = 0;
  }

  private startReload(): boolean {
    const spec = this.spec;
    if (!spec || this.reloadRemaining > 0 || this.magazine >= spec.magazineSize || this.reserve <= 0) return false;
    this.reloadRemaining = spec.reloadTime;
    return true;
  }
}
