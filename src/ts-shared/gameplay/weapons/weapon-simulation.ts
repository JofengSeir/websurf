import type { RoundTransitionKind } from '../round-controller.js';
import { PlayerInventory, WeaponAmmoState, WEAPON_ELITE } from './weapon-state.js';
import type { AttackResult } from './weapon-types.js';

export const FIRE_REACH = 4096;

/** 输入边沿保留到模拟步，短按在两次 tick 之间松开也能触发一次。 */
export class WeaponSimulation {
  readonly state = new WeaponAmmoState();
  readonly inventory = new PlayerInventory();
  private readonly inputs: ('down' | 'up' | 'reload')[] = [];
  private held = false;

  constructor(private readonly attack: (damage: number, reach: number) => AttackResult) {}

  pickup(classname: string, targetname = '') {
    const item = this.inventory.pickup(classname, targetname);
    if (!item) return null;
    return { item, equipped: this.state.equip(classname) };
  }

  unequip(dropped: number): void {
    this.cancelInput();
    this.inventory.removeByClass(WEAPON_ELITE.classname);
    if (dropped > 0) this.inventory.reset();
    this.state.reset();
  }

  trigger(down: boolean): void {
    this.inputs.push(down ? 'down' : 'up');
  }

  requestReload(): boolean {
    if (!this.state.isEquipped || this.state.infinite || this.state.reloading ||
        this.state.magazine >= WEAPON_ELITE.magazineSize || this.inputs.includes('reload')) return false;
    this.inputs.push('reload');
    return true;
  }

  cancelInput(): void {
    this.held = false;
    this.inputs.length = 0;
  }

  reset(): void {
    this.cancelInput();
    this.inventory.reset();
    this.state.reset();
  }

  transition(kind: RoundTransitionKind, alive: boolean): void {
    this.cancelInput();
    this.inventory.onRoundTransition(kind, alive);
    if (this.inventory.hasClass(WEAPON_ELITE.classname)) this.state.equip(WEAPON_ELITE.classname);
    else this.state.reset();
  }

  step(dt: number, locked: boolean): AttackResult | null {
    this.state.update(dt);
    let pressed = false;
    for (const input of this.inputs) {
      if (input === 'reload') {
        if (this.state.reload()) this.held = pressed = false;
      } else {
        this.held = input === 'down';
        pressed ||= this.held;
      }
    }
    this.inputs.length = 0;
    if (!locked) this.held = false;
    if (!locked || !(pressed || this.held) || !this.state.canFire()) return null;
    const result = this.attack(WEAPON_ELITE.damage, FIRE_REACH);
    return result?.fired && this.state.consumeShot() ? result : null;
  }
}
