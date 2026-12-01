/**
 * 回放逐帧蹲伏态、接地态与眼高轨迹预计算（纯函数，无 DOM / Three 依赖）。
 *
 * 数据源自适应标定（`DuckProfile`）：
 * - 通过重力抵消三步差分 `dyNow - (dyPrev + dyNext) * 0.5` 自动实测空中蹲/起脚底 `origin.y` 跃变：
 *   · ~8.5 HU 或 `gameHint === 'cstrike'` → CS:S（站 72 / 蹲 55、眼高 64 / 47、空中脚底上收与头顶下沉各 ~8.5 HU）；
 *   · ~9 HU / ~18 HU / `csgo` → CS:GO（站 72 / 蹲 54、眼高 64.09 / 46.04、按实测分配脚底上收与头顶下沉）；
 *   · >= 28 HU → HL2 / SDK2013（站 72 / 蹲 36、眼高 64 / 28）。
 *
 * 眼高数据源优先级：
 * 1. 动态 `viewOffsetZ`（POV `.dem` 下发的 `m_vecViewOffset[2]`）：直接反映引擎视角过渡；
 *    SourceTV 录像会把该字段冻在 64.0，此时退回第 2 档。
 * 2. `flags`（Shavit FINAL v2+ 与 `.dem` 的 `m_fFlags`）：直接取 `FL_DUCKING` 与 `FL_ONGROUND`。
 * 3. `buttons` + 竖直速度差分异常（KSF `.rec`、Shavit V2 / FINAL v1）：
 *    按 `IN_DUCK` 与 Source 空中收脚/放脚造成的跃变追踪空中保持蹲姿。
 * 4. 两者皆无：恒站立（`ducked = 0`、`eyeHeight = profile.eyeStand`）。
 */

import {
  CSGO_EYE_DUCK,
  CSGO_EYE_STAND,
  CSGO_HULL_DUCK_HEIGHT,
  CSS_EYE_DUCK,
  CSS_EYE_STAND,
  CSS_HULL_DUCK_HEIGHT,
  DUCK_LERP_TIME,
  EYE_DUCK,
  EYE_STAND,
  HULL_STAND_HEIGHT,
} from '../core/constants.js';

export const IN_DUCK = 1 << 2; // 4
export const FL_ONGROUND = 1 << 0; // 1
export const FL_DUCKING = 1 << 1; // 2

export interface DuckProfile {
  standHeight: number;
  duckHeight: number;
  eyeStand: number;
  eyeDuck: number;
  airBottomLift: number;
  airTopDrop: number;
}

export const DEFAULT_DUCK_PROFILE: DuckProfile = {
  standHeight: HULL_STAND_HEIGHT,
  duckHeight: CSGO_HULL_DUCK_HEIGHT,
  eyeStand: CSGO_EYE_STAND,
  eyeDuck: CSGO_EYE_DUCK,
  airBottomLift: 9,
  airTopDrop: 9,
};

export interface DuckInput {
  count: number;
  t: Float64Array;
  pos: Float32Array;
  vel: Float32Array | null;
  buttons: Int32Array | null;
  flags: Int32Array | null;
  viewOffsetZ?: Float32Array | null;
  gameHint?: string | null;
}

export interface DuckTrack {
  ducked: Uint8Array;
  onGround: Uint8Array;
  eyeHeight: Float32Array;
  profile: DuckProfile;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 利用重力抵消三步差分从回放几何中实测空中蹲/起引起的脚底 `origin.y` 瞬时跃变（HU）。
 * 无法找到干净样本时返回 `null`。
 */
export function measureAirDuckShift(
  n: number,
  t: Float64Array,
  pos: Float32Array,
  ducked: Uint8Array,
  onGround: Uint8Array,
): number | null {
  if (n < 4) return null;
  const shifts: number[] = [];
  for (let i = 2; i <= n - 2; i++) {
    if (ducked[i] === ducked[i - 1]) continue;
    if (onGround[i - 1] !== 0 || onGround[i] !== 0) continue;
    const dt0 = t[i - 1] - t[i - 2];
    const dt1 = t[i] - t[i - 1];
    const dt2 = t[i + 1] - t[i];
    if (!(dt0 > 1e-6 && dt0 < 0.1 && dt1 > 1e-6 && dt1 < 0.1 && dt2 > 1e-6 && dt2 < 0.1)) continue;
    if (Math.abs(dt0 - dt1) > dt1 * 0.2 || Math.abs(dt2 - dt1) > dt1 * 0.2) continue;

    const dyPrev = pos[(i - 1) * 3 + 1] - pos[(i - 2) * 3 + 1];
    const dyNow = pos[i * 3 + 1] - pos[(i - 1) * 3 + 1];
    const dyNext = pos[(i + 1) * 3 + 1] - pos[i * 3 + 1];
    if (dyPrev === 0 && dyNext === 0) continue;

    const rawShift = dyNow - (dyPrev + dyNext) * 0.5;
    const signed = ducked[i] === 1 ? rawShift : -rawShift;
    if (signed >= 4.0 && signed <= 38.0) {
      shifts.push(signed);
    }
  }
  if (shifts.length === 0) return null;
  shifts.sort((a, b) => a - b);
  return shifts[shifts.length >> 1];
}

export function resolveDuckProfile(measuredAirShift: number | null, gameHint: string | null = null): DuckProfile {
  const hint = (gameHint ?? '').toLowerCase().trim();

  if (measuredAirShift !== null && measuredAirShift >= 28) {
    const deltaH = 36;
    const airBottomLift = clamp(measuredAirShift, 0, deltaH);
    return {
      standHeight: HULL_STAND_HEIGHT,
      duckHeight: 36,
      eyeStand: 64,
      eyeDuck: 28,
      airBottomLift,
      airTopDrop: deltaH - airBottomLift,
    };
  }

  if (
    hint === 'cstrike' ||
    (hint !== 'csgo' && measuredAirShift !== null && measuredAirShift >= 7.5 && measuredAirShift <= 8.75)
  ) {
    const deltaH = HULL_STAND_HEIGHT - CSS_HULL_DUCK_HEIGHT; // 17
    const airBottomLift = measuredAirShift !== null ? clamp(measuredAirShift, 0, deltaH) : 8.5;
    return {
      standHeight: HULL_STAND_HEIGHT,
      duckHeight: CSS_HULL_DUCK_HEIGHT,
      eyeStand: CSS_EYE_STAND,
      eyeDuck: CSS_EYE_DUCK,
      airBottomLift,
      airTopDrop: deltaH - airBottomLift,
    };
  }

  const deltaH = HULL_STAND_HEIGHT - CSGO_HULL_DUCK_HEIGHT; // 18
  const airBottomLift = measuredAirShift !== null ? clamp(measuredAirShift, 0, deltaH) : 9.0;
  return {
    standHeight: HULL_STAND_HEIGHT,
    duckHeight: CSGO_HULL_DUCK_HEIGHT,
    eyeStand: CSGO_EYE_STAND,
    eyeDuck: CSGO_EYE_DUCK,
    airBottomLift,
    airTopDrop: deltaH - airBottomLift,
  };
}

export function computeDuckTrack(input: DuckInput): DuckTrack {
  const n = input.count;
  const ducked = new Uint8Array(n);
  const onGround = new Uint8Array(n);
  const eyeHeight = new Float32Array(n);
  if (n === 0) return { ducked, onGround, eyeHeight, profile: DEFAULT_DUCK_PROFILE };

  const { t, pos, vel, buttons, flags, viewOffsetZ, gameHint } = input;

  // 1. 先检查是否存在动态 viewOffsetZ（POV .dem）
  let hasDynamicViewOffset = false;
  if (viewOffsetZ && viewOffsetZ.length >= n) {
    let validCount = 0;
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = viewOffsetZ[i];
      if (Number.isFinite(v) && v >= 20 && v <= 80) {
        validCount++;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }
    if (validCount > 0 && maxV - minV >= 4.0) {
      hasDynamicViewOffset = true;
    }
  }

  // 2. 计算 ducked 与 onGround
  if (hasDynamicViewOffset && viewOffsetZ) {
    let lastValid = EYE_STAND;
    const mid = (EYE_STAND + EYE_DUCK) * 0.5;
    for (let i = 0; i < n; i++) {
      const raw = viewOffsetZ[i];
      const v = Number.isFinite(raw) ? clamp(raw, 20, 80) : lastValid;
      lastValid = v;
      eyeHeight[i] = v;
      if (flags !== null) {
        ducked[i] = (flags[i] & FL_DUCKING) !== 0 ? 1 : 0;
        onGround[i] = (flags[i] & FL_ONGROUND) !== 0 ? 1 : 0;
      } else {
        ducked[i] = v < mid ? 1 : 0;
        const grounded =
          vel !== null &&
          Math.abs(vel[i * 3 + 1]) < 1.0 &&
          (i === 0 || Math.abs(pos[i * 3 + 1] - pos[(i - 1) * 3 + 1]) < 0.5);
        onGround[i] = grounded ? 1 : 0;
      }
    }
  } else if (flags !== null) {
    for (let i = 0; i < n; i++) {
      const f = flags[i];
      ducked[i] = (f & FL_DUCKING) !== 0 ? 1 : 0;
      onGround[i] = (f & FL_ONGROUND) !== 0 ? 1 : 0;
    }
  } else if (buttons !== null) {
    const anomAt = (k: number): number => {
      if (vel === null || k < 1 || k >= n) return 0;
      const dt = t[k] - t[k - 1];
      if (!(dt > 1e-6 && dt < 0.25)) return 0;
      return pos[k * 3 + 1] - pos[(k - 1) * 3 + 1] - vel[(k - 1) * 3 + 1] * dt;
    };

    let airDucked = false;
    let ticksSinceDuckBtn = 999;

    for (let i = 0; i < n; i++) {
      const grounded =
        vel !== null &&
        Math.abs(vel[i * 3 + 1]) < 1.0 &&
        (i === 0 || Math.abs(pos[i * 3 + 1] - pos[(i - 1) * 3 + 1]) < 0.5);
      onGround[i] = grounded ? 1 : 0;

      const inDuck = (buttons[i] & IN_DUCK) !== 0;
      const prevInDuck = i > 0 && (buttons[i - 1] & IN_DUCK) !== 0;
      if (inDuck) ticksSinceDuckBtn = 0;
      else ticksSinceDuckBtn++;

      if (vel !== null && i > 0) {
        const anom = anomAt(i);
        const dt = t[i] - t[i - 1];
        if (dt > 0.5 || Math.abs(anom) > 40) {
          airDucked = false;
        } else {
          if (!airDucked && !grounded && anom >= 6.0 && anom <= 20.0 && ticksSinceDuckBtn <= 3) {
            airDucked = true;
          }
          if (airDucked && (grounded || (!inDuck && anom <= -6.0 && anom >= -20.0))) {
            airDucked = false;
          }
        }
      }

      const deferAirDuck =
        !grounded &&
        !airDucked &&
        inDuck &&
        !prevInDuck &&
        vel !== null &&
        i + 1 < n &&
        anomAt(i + 1) >= 6.0 &&
        anomAt(i + 1) <= 20.0;

      ducked[i] = !deferAirDuck && (inDuck || airDucked) ? 1 : 0;
    }
  }

  // 3. 实测空中蹲/起偏移并解析引擎参数档
  const measuredShift = measureAirDuckShift(n, t, pos, ducked, onGround);
  const profile = resolveDuckProfile(measuredShift, gameHint ?? null);

  // 4. 计算逐帧眼高（动态 viewOffsetZ 已在步骤 2 填入）
  if (!hasDynamicViewOffset) {
    if (flags === null && buttons === null) {
      eyeHeight.fill(profile.eyeStand);
      return { ducked, onGround, eyeHeight, profile };
    }
    let duckFrac = ducked[0] ? 1 : 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const rawDt = t[i] - t[i - 1];
        if (rawDt > 0.5 || rawDt < 0) {
          duckFrac = ducked[i] ? 1 : 0;
        } else if (onGround[i] === 0) {
          duckFrac = ducked[i] ? 1 : 0;
        } else {
          const btnDuck = buttons !== null && (buttons[i] & IN_DUCK) !== 0;
          const target = ducked[i] === 1 || btnDuck ? 1 : 0;
          const step = Math.min(rawDt, 0.25) / DUCK_LERP_TIME;
          if (duckFrac < target) duckFrac = Math.min(target, duckFrac + step);
          else if (duckFrac > target) duckFrac = Math.max(target, duckFrac - step);
        }
      }
      eyeHeight[i] = profile.eyeStand + (profile.eyeDuck - profile.eyeStand) * duckFrac;
    }
  }

  return { ducked, onGround, eyeHeight, profile };
}
