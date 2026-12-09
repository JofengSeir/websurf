/** 地图 `servercommand` → 物理参数的映射（Source convar 语义）。 */
export interface MapPhysicsParam {
  /** 物理面板参数名（`PARAM_DEFS` 的 name，如 `airAccelerate`/`bhopSpeedClamp`）。 */
  name: string;
  value: number | boolean;
}

/** 数值型 convar → 物理面板参数名。 */
const CVAR_TO_PANEL: Record<string, string> = {
  sv_maxspeed: 'maxSpeed',
  sv_accelerate: 'accelerate',
  sv_airaccelerate: 'airAccelerate',
  sv_friction: 'friction',
  sv_stopspeed: 'stopSpeed',
  sv_gravity: 'gravity',
};

const CVAR_VALUE = /^\s*([A-Za-z_][\w]*)\s+(-?\d+(?:\.\d+)?)\s*$/;

/** 把一条 `Command` 载荷解析成物理参数列表。 */
export function mapCvarsToPhysicsParams(command: string): MapPhysicsParam[] {
  const out: MapPhysicsParam[] = [];
  for (const raw of command.split(/[;\n]/)) {
    const m = CVAR_VALUE.exec(raw);
    if (!m) continue;
    const cvar = m[1].toLowerCase();
    const value = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    if (cvar === 'sv_enablebunnyhopping') {
      out.push({ name: 'bhopSpeedClamp', value: value === 0 });
      continue;
    }
    const panel = CVAR_TO_PANEL[cvar];
    if (panel) out.push({ name: panel, value });
  }
  return out;
}
