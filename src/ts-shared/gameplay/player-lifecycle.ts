/** 玩家生命/队伍值的纯状态模型；实体字段由 `syncFromEntity` 双向对齐。 */

export interface PlayerLifecycleEntity {
  get(name: string): unknown;
  set(name: string, value: unknown): void;
}

export interface PlayerLifecycleSnapshot {
  health: number;
  maxHealth: number;
  team: number;
  alive: boolean;
}

export interface PlayerLifecycleChanges {
  healthChanged: boolean;
  teamChanged: boolean;
  aliveChanged: boolean;
}

function readFinite(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export class PlayerLifecycle {
  /** 仅保护存活玩家，重生保留，创建新地图的生命周期时关闭。 */
  invulnerable = false;
  readonly maxHealth: number;
  private _health: number;
  private _team: number;
  private _alive: boolean;
  /** 上次与伪实体同步后的值；用来区分 AddOutput/脚本写入与内部伤害写入。 */
  private lastEntityHealth: number | null = null;
  private lastEntityTeam: number | null = null;

  constructor(initial: { health?: number; team?: number; maxHealth?: number } = {}) {
    const max = readFinite(initial.maxHealth);
    this.maxHealth = max !== null && max > 0 ? max : 100;
    const health = readFinite(initial.health);
    this._health = health === null ? this.maxHealth : Math.min(this.maxHealth, Math.max(0, health));
    this._alive = this._health > 0;
    const team = readFinite(initial.team);
    this._team = team === null ? 3 : Math.max(0, Math.trunc(team));
  }

  get health(): number { return this._health; }
  get team(): number { return this._team; }
  get alive(): boolean { return this._alive; }

  snapshot(): PlayerLifecycleSnapshot {
    return { health: this._health, maxHealth: this.maxHealth, team: this._team, alive: this._alive };
  }

  /** 正数扣血、负数治疗；死亡后不再接受治疗。允许外部超上限血量（ZE 奶杖/僵尸）不被普通扣血截断。 */
  damage(amount: number): boolean {
    if (this.invulnerable && amount > 0) return false;
    if (!Number.isFinite(amount) || amount === 0 || !this._alive) return false;
    const cap = Math.max(this.maxHealth, this._health);
    const next = amount > 0
      ? Math.max(0, this._health - amount)
      : Math.min(cap, this._health - amount);
    if (next === this._health) return false;
    this._health = next;
    if (next <= 0) {
      this._health = 0;
      this._alive = false;
    }
    return true;
  }

  heal(amount: number): boolean {
    if (!Number.isFinite(amount) || amount <= 0 || !this._alive) return false;
    return this.damage(-amount);
  }

  kill(): boolean {
    if (this.invulnerable) return false;
    if (!this._alive && this._health === 0) return false;
    this._health = 0;
    this._alive = false;
    return true;
  }

  /** `trigger_remove` 的 RemovePlayer：立即死亡，等待回合重开重生。 */
  removePlayer(): boolean {
    return this.kill();
  }

  /** 回合重开时恢复满血与默认 CT 队伍；允许覆盖队伍用于出生点配置。 */
  respawn(team = 3): void {
    this._health = this.maxHealth;
    this._team = Number.isFinite(team) ? Math.max(0, Math.trunc(team)) : 3;
    this._alive = true;
  }

  setTeam(team: number): boolean {
    if (!Number.isFinite(team)) return false;
    const next = Math.max(0, Math.trunc(team));
    if (next === this._team) return false;
    this._team = next;
    return true;
  }

  /**
   * 先吸收实体上与上次同步不同的 health/teamnum（AddOutput、SetTeam、脚本），
   * 再把自己作为规范值写回字段。每次调用把上次同步记录更新为当前规范值。
   */
  syncFromEntity(entity: PlayerLifecycleEntity): PlayerLifecycleChanges {
    const previousHealth = this._health;
    const previousTeam = this._team;
    const previousAlive = this._alive;

    const rawHealth = readFinite(entity.get('health'));
    if (rawHealth !== null && (this.lastEntityHealth === null || rawHealth !== this.lastEntityHealth)) {
      // Source 的 AddOutput health / SetHealth 允许超过默认 maxHealth（如 ZE 奶杖 250 HP、僵尸数千 HP）。
      const next = Math.max(this.invulnerable && this._alive ? this._health : 0, rawHealth);
      this._health = next;
      this._alive = next > 0;
    }
    if (rawHealth !== this._health) entity.set('health', this._health);
    this.lastEntityHealth = this._health;

    const rawTeam = readFinite(entity.get('teamnum'));
    if (rawTeam !== null && (this.lastEntityTeam === null || rawTeam !== this.lastEntityTeam)) {
      this._team = Math.max(0, Math.trunc(rawTeam));
    }
    if (rawTeam !== this._team) entity.set('teamnum', this._team);
    this.lastEntityTeam = this._team;

    return {
      healthChanged: previousHealth !== this._health,
      teamChanged: previousTeam !== this._team,
      aliveChanged: previousAlive !== this._alive,
    };
  }
}
