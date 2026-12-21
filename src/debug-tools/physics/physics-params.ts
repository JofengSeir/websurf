/** 物理参数管理器：物理控制面板的数据源与执行层。 */

import { findParamDef, PARAM_DEFS, type ParamSource, type ParamState } from './param-defs.js';
import { PANEL_TO_RUST } from '../../ts-shared/phys/param-names.js';

export const PARAM_TO_RUST: Record<string, string> = PANEL_TO_RUST;

export interface HullSize { halfWidth: number; standHeight: number; duckHeight: number }

export interface HullState {
  hull: HullSize;
  source: ParamSource;
  isDefault: boolean;
}

/** 物理实例结构约束（避免反向依赖 apps/debug/pkg）。 */
export interface PhysParamTarget {
  set_params(json: string): void;
  set_hull(halfWidth: number, standHeight: number, duckHeight: number): void;
  set_auto_restore_hull(enabled: boolean): void;
}

export class PhysicsParams {
  private readonly overrides = new Map<string, { value: number | boolean; source: ParamSource }>();
  private readonly defaultHull: HullSize;
  private hull: HullSize;
  private hullSource: ParamSource = 'mode-default';
  autoRestoreHull = true;
  private phys: PhysParamTarget | null = null;
  onTickRateChange: ((rate: number) => void) | null = null;

  constructor(defaultHull: HullSize) {
    this.defaultHull = { ...defaultHull };
    this.hull = { ...defaultHull };
  }

  attach(phys: PhysParamTarget | null): void {
    this.phys = phys;
    if (!phys) return;
    const patch: Record<string, number | boolean> = {};
    for (const [name, o] of this.overrides) {
      const rustName = PARAM_TO_RUST[name];
      if (rustName) patch[rustName] = o.value;
    }
    if (Object.keys(patch).length > 0) {
      phys.set_params(JSON.stringify(patch));
    }
    phys.set_hull(this.hull.halfWidth, this.hull.standHeight, this.hull.duckHeight);
    phys.set_auto_restore_hull(this.autoRestoreHull);
    const tickRate = this.overrides.get('tickRate');
    if (tickRate) {
      this.onTickRateChange?.(tickRate.value as number);
    }
  }

  setParam(name: string, value: number | boolean): void {
    const def = findParamDef(name);
    if (!def) return;
    let v = value;
    if (def.kind === 'number' && typeof v === 'number') {
      if (def.min !== undefined) v = Math.max(def.min, v);
      if (def.max !== undefined) v = Math.min(def.max, v);
    }
    this.overrides.set(name, { value: v, source: 'manual' });
    this.applyOverride(name, v);
  }

  setParamFromMap(name: string, value: number | boolean): void {
    this.overrides.set(name, { value, source: 'map' });
    this.applyOverride(name, value);
  }

  resetParam(name?: string): void {
    if (name) {
      this.overrides.delete(name);
      this.applyOverride(name, findParamDef(name)?.default);
    } else {
      this.overrides.clear();
      for (const def of PARAM_DEFS) this.applyOverride(def.name, def.default);
    }
  }

  setHull(hull: HullSize): void {
    this.hull = { ...hull };
    this.hullSource = 'manual';
    this.phys?.set_hull(hull.halfWidth, hull.standHeight, hull.duckHeight);
  }

  resetHull(): void {
    this.hull = { ...this.defaultHull };
    this.hullSource = 'mode-default';
    this.phys?.set_hull(this.defaultHull.halfWidth, this.defaultHull.standHeight, this.defaultHull.duckHeight);
  }

  getHullState(): HullState {
    return {
      hull: { ...this.hull },
      source: this.hullSource,
      isDefault:
        this.hull.halfWidth === this.defaultHull.halfWidth &&
        this.hull.standHeight === this.defaultHull.standHeight &&
        this.hull.duckHeight === this.defaultHull.duckHeight,
    };
  }

  snapshot(): ParamState[] {
    return PARAM_DEFS.map((def) => {
      const o = this.overrides.get(def.name);
      return {
        ...def,
        value: o ? o.value : def.default,
        source: o ? o.source : 'mode-default',
      };
    });
  }

  private applyOverride(name: string, value: number | boolean | undefined): void {
    if (value === undefined) return;
    if (name === 'tickRate') {
      this.onTickRateChange?.(value as number);
      return;
    }
    const rustName = PARAM_TO_RUST[name];
    if (!rustName) return;
    this.phys?.set_params(JSON.stringify({ [rustName]: value }));
  }
}
