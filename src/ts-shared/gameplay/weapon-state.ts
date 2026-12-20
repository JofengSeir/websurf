/** 枪械弹匣与射速状态：满弹拾取，打空后自动换弹；纯状态机，不访问 DOM。 */

/** 只登记本图实际出现的武器；不照搬其它枪械的数值。 */
export const WEAPON_ELITE = {
  classname: 'weapon_elite',
  displayName: '双持贝瑞塔',
  damage: 24,
  fireInterval: 0.12,
  magazineSize: 30,
  reloadTime: 2.2,
} as const;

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
