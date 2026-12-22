/** 回合计时状态机：只处理冻结、进行、结束和重开的时间推进，不直接接触实体或物理。 */

export type RoundPhase = 'freeze' | 'active' | 'ended';

/** 回合/关卡切换类型：下一回合 / 复原当前关 / 重载地图（归零）。 */
export type RoundTransitionKind = 'next-round' | 'reset-stage' | 'restart-map';

/** `mp_freezetime` 与 `mp_roundtime` 已换算为秒；`mp_roundtime 0` 表示不限时。 */
export interface RoundSettings {
  freezeTime: number;
  roundTime: number;
  roundEndDelay: number;
  /** `sv_falldamage_scale`：坠落伤害倍率，0 为关闭。 */
  fallDamageScale: number;
}

export interface RoundState extends RoundSettings {
  phase: RoundPhase;
  /** 暂停时 `tick` 不推进任何计时（仅 debug 面板使用）。 */
  paused: boolean;
  /** 从 1 开始；每次重开加一。 */
  roundNumber: number;
  freezeRemaining: number;
  roundRemaining: number;
  roundEndRemaining: number;
}

/** 本次 `tick` 期间的边沿；同一大步可同时结束并重开。 */
export interface RoundTickResult {
  readonly started: boolean;
  readonly ended: boolean;
  readonly restarted: boolean;
}

export const DEFAULT_ROUND_SETTINGS: Readonly<RoundSettings> = {
  freezeTime: 6,
  roundTime: 300,
  roundEndDelay: 3,
  fallDamageScale: 1,
};

const ROUND_EPSILON = 1e-9;

function nonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export class RoundController {
  private _phase: RoundPhase = 'freeze';
  private _roundNumber = 1;
  private _freezeTime: number;
  private _roundTime: number;
  private _roundEndDelay: number;
  private _fallDamageScale: number;
  private _freezeRemaining: number;
  private _roundRemaining: number;
  private _roundEndRemaining = 0;
  private _paused = false;

  constructor(initial: Partial<RoundSettings> = {}) {
    this._freezeTime = nonNegative(initial.freezeTime, DEFAULT_ROUND_SETTINGS.freezeTime);
    this._roundTime = nonNegative(initial.roundTime, DEFAULT_ROUND_SETTINGS.roundTime);
    this._roundEndDelay = nonNegative(initial.roundEndDelay, DEFAULT_ROUND_SETTINGS.roundEndDelay);
    this._fallDamageScale = nonNegative(initial.fallDamageScale, DEFAULT_ROUND_SETTINGS.fallDamageScale);
    this._freezeRemaining = this._freezeTime;
    this._roundRemaining = this._roundTime;
  }

  get phase(): RoundPhase { return this._phase; }
  get paused(): boolean { return this._paused; }
  get roundNumber(): number { return this._roundNumber; }
  get freezeTime(): number { return this._freezeTime; }
  get roundTime(): number { return this._roundTime; }
  get roundEndDelay(): number { return this._roundEndDelay; }
  get fallDamageScale(): number { return this._fallDamageScale; }
  get freezeRemaining(): number { return this._freezeRemaining; }
  get roundRemaining(): number { return this._roundRemaining; }
  get roundEndRemaining(): number { return this._roundEndRemaining; }

  /** 当前状态快照（每次返回新对象，调用方不能借此改内部计时）。 */
  get state(): RoundState {
    return {
      phase: this._phase,
      paused: this._paused,
      roundNumber: this._roundNumber,
      freezeTime: this._freezeTime,
      roundTime: this._roundTime,
      roundEndDelay: this._roundEndDelay,
      fallDamageScale: this._fallDamageScale,
      freezeRemaining: this._freezeRemaining,
      roundRemaining: this._roundRemaining,
      roundEndRemaining: this._roundEndRemaining,
    };
  }

  /** 回到新地图的初始冻结回合，保留已解析的回合设置。 */
  reset(): void {
    this._phase = 'freeze';
    this._roundNumber = 1;
    this._freezeRemaining = this._freezeTime;
    this._roundRemaining = this._roundTime;
    this._roundEndRemaining = 0;
    this._paused = false;
  }

  /** 暂停或恢复计时；状态与剩余时间保持不变。 */
  setPaused(paused: boolean): void {
    this._paused = paused;
  }

  /** 跳过冻结期直接进入进行阶段；仅冻结期有效。 */
  skipFreeze(): boolean {
    if (this._phase !== 'freeze') return false;
    this._phase = 'active';
    this._freezeRemaining = 0;
    return true;
  }

  /** 调整进行阶段的剩余时间（秒，可为负）；限时回合内有效，减到 0 后下一次 `tick` 按超时结束。 */
  addRoundTime(seconds: number): boolean {
    if (this._phase !== 'active' || this._roundTime <= 0 || !Number.isFinite(seconds)) return false;
    this._roundRemaining = Math.max(0, this._roundRemaining + seconds);
    return true;
  }

  /** 主动切入下一回合（回合号 +1，重置冻结与回合计时）。 */
  startNextRound(): void {
    this._roundNumber += 1;
    this._phase = 'freeze';
    this._freezeRemaining = this._freezeTime;
    this._roundRemaining = this._roundTime;
    this._roundEndRemaining = 0;
  }

  /** 复原当前回合/关卡（保持回合号不变，回到冻结期重新计时）。 */
  restartCurrentRound(): void {
    this._phase = 'freeze';
    this._freezeRemaining = this._freezeTime;
    this._roundRemaining = this._roundTime;
    this._roundEndRemaining = 0;
  }

  /** 由 `game_round_win` / `game_end` 主动结束当前回合，进入结束延时后重开下一回合。 */
  endRound(delay?: number): boolean {
    if (this._phase === 'ended') return false;
    this._phase = 'ended';
    this._freezeRemaining = 0;
    this._roundRemaining = 0;
    this._roundEndRemaining = nonNegative(delay, this._roundEndDelay);
    return true;
  }

  /** 应用一条 servercommand 中的计时/坠落伤害 cvar；返回是否识别到目标 cvar。 */
  applyServerCommand(command: string): boolean {
    let recognized = false;
    for (const part of command.split(/[;\n]/)) {
      const match = /^\s*([a-z][a-z0-9_]*)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*$/i.exec(part);
      if (match && this.applyCvar(match[1], match[2])) recognized = true;
    }
    return recognized;
  }

  /** 写入受支持的 cvar；`mp_roundtime` 按分钟换算，`mp_freezetime` 按秒解释。 */
  applyCvar(name: string, rawValue: number | string): boolean {
    const normalized = name.trim().toLowerCase();
    const value = typeof rawValue === 'number' ? rawValue : Number(rawValue.trim());
    if (!Number.isFinite(value) || value < 0) return false;
    if (normalized === 'mp_freezetime') {
      this._freezeTime = value;
      if (this._phase === 'freeze') this._freezeRemaining = value;
      return true;
    }
    if (normalized === 'mp_roundtime') {
      this._roundTime = value * 60;
      if (this._phase !== 'ended') this._roundRemaining = this._roundTime;
      return true;
    }
    if (normalized === 'mp_round_restart_delay') {
      this._roundEndDelay = value;
      return true;
    }
    if (normalized === 'sv_falldamage_scale') {
      this._fallDamageScale = value;
      return true;
    }
    return false;
  }

  /**
   * 推进 `dt` 秒。冻结结束的余量计入进行回合；结束延时到点后进入下一回合的冻结阶段，
   * 并把 `roundNumber` 加一。重开后的世界重置由调用方在收到 `restarted` 时执行。
   */
  tick(dt: number): RoundTickResult {
    const result = { started: false, ended: false, restarted: false };
    if (this._paused) return result;
    let remaining = Number.isFinite(dt) && dt > 0 ? dt : 0;

    if (this._phase === 'freeze') {
      if (remaining + ROUND_EPSILON < this._freezeRemaining) {
        this._freezeRemaining = Math.max(0, this._freezeRemaining - remaining);
        return result;
      }
      remaining = Math.max(0, remaining - this._freezeRemaining);
      this._freezeRemaining = 0;
      this._phase = 'active';
      result.started = true;
    }

    if (this._phase === 'active') {
      if (this._roundTime <= 0) return result;
      if (remaining + ROUND_EPSILON < this._roundRemaining) {
        this._roundRemaining = Math.max(0, this._roundRemaining - remaining);
        return result;
      }
      remaining = Math.max(0, remaining - this._roundRemaining);
      this._roundRemaining = 0;
      this._phase = 'ended';
      this._roundEndRemaining = this._roundEndDelay;
      result.ended = true;
    }

    if (this._phase === 'ended') {
      if (remaining + ROUND_EPSILON < this._roundEndRemaining) {
        this._roundEndRemaining = Math.max(0, this._roundEndRemaining - remaining);
        return result;
      }
      this._roundNumber += 1;
      this._phase = 'freeze';
      this._freezeRemaining = this._freezeTime;
      this._roundRemaining = this._roundTime;
      this._roundEndRemaining = 0;
      result.restarted = true;
    }
    return result;
  }
}

/** 回合刚进入结束阶段时的聊天提示；同一次结束阶段内只返回一次。 */
export function roundEndNotice(previousPhase: RoundPhase | null, state: RoundState): string | null {
  if (state.phase !== 'ended' || previousPhase === 'ended') return null;
  return `*** 回合结束 *** ${Math.max(0, Math.ceil(state.roundEndRemaining))} 秒后开始下一回合`;
}
