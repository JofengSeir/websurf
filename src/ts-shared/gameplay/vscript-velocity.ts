/** 安全执行 Source VScript 速度子集（`SetAbsVelocity` / `GetAbsVelocity`）。 */

function evalScalarExpr(
  expr: string,
  velBsp: readonly [number, number, number],
  localVarName: string | null,
): number | null {
  const s = expr.trim();
  if (!s) return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const axisIndex = (axis: string): number => (axis === 'x' ? 0 : axis === 'y' ? 1 : 2);
  const directRe = /^self\.getabsvelocity\(\)\.([xyz])$/i;
  const dm = directRe.exec(s);
  if (dm) return velBsp[axisIndex(dm[1].toLowerCase())];

  if (localVarName) {
    const varRe = new RegExp(`^${localVarName}\\.([xyz])$`, 'i');
    const vm = varRe.exec(s);
    if (vm) return velBsp[axisIndex(vm[1].toLowerCase())];
  }

  // 支持简单二元运算：<varOrCall> * num 或 <varOrCall> + num / - num
  const binRe = /^(.+?)\s*([*+\-])\s*(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/;
  const bm = binRe.exec(s);
  if (bm) {
    const lhs = evalScalarExpr(bm[1], velBsp, localVarName);
    const rhs = Number(bm[3]);
    if (lhs === null || !Number.isFinite(rhs)) return null;
    if (bm[2] === '*') return lhs * rhs;
    if (bm[2] === '+') return lhs + rhs;
    return lhs - rhs;
  }
  return null;
}

/**
 * 解析并求值玩家 `RunScriptCode` 中的 `SetAbsVelocity(Vector(...))`。
 * 入参与返回值均为项目物理 Y-up 速度 `[vx, vy, vz]`（HU/s）；不匹配时返回 `null`。
 */
export function evalPlayerVScriptVelocity(
  code: string,
  currentVelYup: readonly [number, number, number],
): [number, number, number] | null {
  if (!code) return null;
  // Y-up [vx, vy, vz] -> BSP Z-up [vz, vx, vy]
  const velBsp: [number, number, number] = [currentVelYup[2], currentVelYup[0], currentVelYup[1]];

  let localVar: string | null = null;
  const localMatch = /\blocal\s+([a-zA-Z_]\w*)\s*=\s*self\.GetAbsVelocity\s*\(\s*\)/i.exec(code);
  if (localMatch) {
    localVar = localMatch[1];
  }

  const setMatch = /\bself\.SetAbsVelocity\s*\(\s*Vector\s*\((.+)\)\s*\)/i.exec(code);
  if (!setMatch) return null;

  const rawArgs = setMatch[1].trim();
  const parts = rawArgs.includes(',')
    ? rawArgs.split(',').map((p) => p.trim()).filter(Boolean)
    : rawArgs.split(/\s+/).filter(Boolean);
  if (parts.length !== 3) return null;

  const bx = evalScalarExpr(parts[0], velBsp, localVar);
  const by = evalScalarExpr(parts[1], velBsp, localVar);
  const bz = evalScalarExpr(parts[2], velBsp, localVar);
  if (bx === null || by === null || bz === null) return null;
  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) return null;

  return [by, bz, bx];
}

/** 解析玩家 `RunScriptCode` 中的 `SetScriptOverlayMaterial(...)`；不匹配时返回 `null`。 */
export function evalPlayerVScriptOverlay(code: string): { matched: true; material: string | null } | null {
  if (!code) return null;
  const m = /\bself\.SetScriptOverlayMaterial\s*\(\s*([^)]*?)\s*\)/i.exec(code);
  if (!m) return null;
  const raw = m[1].trim();
  const lower = raw.toLowerCase();
  if (!raw || lower === 'null' || raw === '""' || raw === "''") {
    return { matched: true, material: null };
  }
  const unquoted = raw.replace(/^['"`]|['"`]$/g, '').trim().toLowerCase();
  return { matched: true, material: unquoted || null };
}
