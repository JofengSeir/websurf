/** 枪械弹匣、射速与玩家跨回合装备/道具栏状态；纯状态机，不访问 DOM。 */
import type { RoundTransitionKind } from '../round-controller.js';

/** 只登记本图实际出现的武器；不照搬其它枪械的数值。 */
export const WEAPON_ELITE = {
  classname: 'weapon_elite',
  displayName: '双持贝瑞塔',
  damage: 24,
  fireInterval: 0.12,
  magazineSize: 30,
  reloadTime: 2.2,
} as const;

export type InventorySlot = 'primary' | 'secondary' | 'melee' | 'utility' | 'item';

export interface InventoryItem {
  readonly classname: string;
  readonly displayName: string;
  readonly slot: InventorySlot;
  readonly targetname: string;
  readonly isMapItem: boolean;
}

const WEAPON_META: Readonly<Record<string, { name: string; slot: InventorySlot }>> = {
  weapon_elite: { name: '双持贝瑞塔', slot: 'secondary' },
  weapon_deagle: { name: '沙漠之鹰', slot: 'secondary' },
  weapon_glock: { name: 'Glock-18', slot: 'secondary' },
  weapon_usp: { name: 'USP .45', slot: 'secondary' },
  weapon_usp_silencer: { name: 'USP-S', slot: 'secondary' },
  weapon_p228: { name: 'P228', slot: 'secondary' },
  weapon_hkp2000: { name: 'P2000', slot: 'secondary' },
  weapon_p250: { name: 'P250', slot: 'secondary' },
  weapon_fiveseven: { name: 'Five-SeveN', slot: 'secondary' },
  weapon_tec9: { name: 'Tec-9', slot: 'secondary' },
  weapon_cz75a: { name: 'CZ75', slot: 'secondary' },
  weapon_knife: { name: '匕首', slot: 'melee' },
  weapon_hegrenade: { name: '高爆手雷', slot: 'utility' },
  weapon_flashbang: { name: '闪光弹', slot: 'utility' },
  weapon_smokegrenade: { name: '烟雾弹', slot: 'utility' },
  weapon_molotov: { name: '燃烧瓶', slot: 'utility' },
  weapon_incgrenade: { name: '燃烧弹', slot: 'utility' },
  weapon_decoy: { name: '诱饵弹', slot: 'utility' },
  weapon_c4: { name: 'C4', slot: 'utility' },
  weapon_ak47: { name: 'AK-47', slot: 'primary' },
  weapon_m4a1: { name: 'M4A1', slot: 'primary' },
  weapon_m4a1_silencer: { name: 'M4A1-S', slot: 'primary' },
  weapon_awp: { name: 'AWP', slot: 'primary' },
  weapon_scout: { name: 'Scout', slot: 'primary' },
  weapon_galil: { name: 'Galil', slot: 'primary' },
  weapon_famas: { name: 'FAMAS', slot: 'primary' },
  weapon_sg552: { name: 'SG 552', slot: 'primary' },
  weapon_aug: { name: 'AUG', slot: 'primary' },
  weapon_sg550: { name: 'SG 550', slot: 'primary' },
  weapon_g3sg1: { name: 'G3/SG1', slot: 'primary' },
  weapon_mp5navy: { name: 'MP5', slot: 'primary' },
  weapon_tmp: { name: 'TMP', slot: 'primary' },
  weapon_mac10: { name: 'MAC-10', slot: 'primary' },
  weapon_ump45: { name: 'UMP-45', slot: 'primary' },
  weapon_p90: { name: 'P90', slot: 'primary' },
  weapon_bizon: { name: 'PP-野牛', slot: 'primary' },
  weapon_m3: { name: 'M3', slot: 'primary' },
  weapon_xm1014: { name: 'XM1014', slot: 'primary' },
  weapon_negev: { name: '内格夫', slot: 'primary' },
  weapon_m249: { name: 'M249', slot: 'primary' },
};

function makeInventoryItem(classname: string, targetname = ''): InventoryItem {
  const cleanClass = classname.trim().toLowerCase();
  const cleanTarget = targetname.trim();
  const meta = WEAPON_META[cleanClass];
  const isMapItem = cleanTarget.length > 0;
  return {
    classname: cleanClass,
    displayName: meta ? meta.name : cleanClass,
    slot: isMapItem ? 'item' : (meta?.slot ?? 'item'),
    targetname: cleanTarget,
    isMapItem,
  };
}

function itemKey(item: InventoryItem): string {
  if (item.isMapItem) return `item:${item.targetname.toLowerCase()}`;
  if (item.slot === 'utility') return `utility:${item.classname}`;
  return `slot:${item.slot}`;
}

/**
 * 玩家枪械与地图道具栏：
 * - 普通枪械按槽位覆盖（主/副/近战），投掷物按类名共存，带 targetname 的 ZE 神器/道具独立记录；
 * - 维护一份「本关开局快照」：下一回合保留存活装备并更新快照；复原当前关回滚到开局快照（不丢上一关带过来的装备）；重载地图全部清空。
 */
export class PlayerInventory {
  private current = new Map<string, InventoryItem>();
  private stageSnapshot = new Map<string, InventoryItem>();

  pickup(classname: string, targetname = ''): InventoryItem | null {
    const clean = classname.trim().toLowerCase();
    if (!clean) return null;
    const item = makeInventoryItem(clean, targetname);
    this.current.set(itemKey(item), item);
    return item;
  }

  removeByClass(classname: string): boolean {
    const clean = classname.trim().toLowerCase();
    let removed = false;
    for (const [key, item] of this.current) {
      if (item.classname === clean) {
        this.current.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  hasClass(classname: string): boolean {
    const clean = classname.trim().toLowerCase();
    for (const item of this.current.values()) {
      if (item.classname === clean) return true;
    }
    return false;
  }

  items(): readonly InventoryItem[] {
    return [...this.current.values()];
  }

  /** 根据回合/关卡切换语义更新当前栏与本关开局快照。 */
  onRoundTransition(kind: RoundTransitionKind, playerAlive: boolean): void {
    if (kind === 'restart-map') {
      this.current.clear();
      this.stageSnapshot.clear();
      return;
    }
    if (kind === 'reset-stage') {
      this.current = new Map(this.stageSnapshot);
      return;
    }
    // next-round：存活进入下一关时把当前装备带入并刷新快照；死亡则清空。
    if (!playerAlive) {
      this.current.clear();
    }
    this.stageSnapshot = new Map(this.current);
  }

  reset(): void {
    this.current.clear();
    this.stageSnapshot.clear();
  }
}

export class WeaponAmmoState {
  private equipped = false;
  private ammo = 0;
  private cooldown = 0;
  private reloadLeft = 0;
  private infiniteAmmo = false;

  get infinite(): boolean {
    return this.infiniteAmmo;
  }

  setInfinite(enabled: boolean): void {
    this.infiniteAmmo = enabled;
    if (enabled && this.equipped) {
      this.reloadLeft = 0;
      this.ammo = WEAPON_ELITE.magazineSize;
    }
  }

  get isEquipped(): boolean {
    return this.equipped;
  }

  get magazine(): number {
    return this.ammo;
  }

  get reloadProgress(): number {
    return 1 - this.reloadLeft / WEAPON_ELITE.reloadTime;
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
    return this.equipped && this.cooldown <= 0 && this.reloadLeft <= 0 && (this.infiniteAmmo || this.ammo > 0);
  }

  consumeShot(): boolean {
    if (!this.canFire()) return false;
    this.cooldown = WEAPON_ELITE.fireInterval;
    if (!this.infiniteAmmo) {
      this.ammo -= 1;
      if (this.ammo === 0) this.reloadLeft = WEAPON_ELITE.reloadTime;
    }
    return true;
  }

  /** 主动换弹：已装备、未在换弹且弹匣未满时进入换弹倒计时。 */
  reload(): boolean {
    if (!this.equipped || this.infiniteAmmo || this.reloadLeft > 0 || this.ammo >= WEAPON_ELITE.magazineSize) return false;
    this.reloadLeft = WEAPON_ELITE.reloadTime;
    return true;
  }

  reset(): void {
    this.equipped = false;
    this.ammo = 0;
    this.cooldown = 0;
    this.reloadLeft = 0;
  }
}
