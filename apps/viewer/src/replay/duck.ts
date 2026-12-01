/**
 * 回放逐帧蹲伏态与眼高轨迹预计算（纯函数，无 DOM / Three 依赖）。
 *
 * 数据源优先级：
 * 1. 动态 `viewOffsetZ`（POV `.dem` 下发的 `m_vecViewOffset[2]`）：直接反映引擎视角过渡；
 *    SourceTV 录像会把该字段冻在 64.0，此时退回第 2 档。
 * 2. `flags`（Shavit FINAL v2+ 与 `.dem` 的 `m_fFlags`）：直接取 `FL_DUCKING` 与 `FL_ONGROUND`。
 * 3. `buttons` + 竖直速度差分异常（KSF `.rec`、Shavit V2 / FINAL v1）：
 *    按 `IN_DUCK` 与 Source 空中收脚/放脚造成的 `±8.5..18 HU` 跃变追踪空中保持蹲姿。
 * 4. 两者皆无：恒站立（`ducked = 0`、`eyeHeight = EYE_STAND`）。
 */

import { DUCK_LERP_TIME, EYE_DUCK, EYE_STAND } from '../core/constants.js';

export const IN_DUCK = 1 << 2; // 4
export const FL_ONGROUND = 1 << 0; // 1
export const FL_DUCKING = 1 << 1; // 2

export interface DuckInput {
  count: number;
  t: Float64Array;
  pos: Float32Array;
  vel: Float32Array | null;
  buttons: Int32Array | null;
  flags: Int32Array | null;
  viewOffsetZ?: Float32Array | null;
}

export interface DuckTrack {
  ducked: Uint8Array;
  eyeHeight: Float32Array;
}

function clampViewOffset(v: number): number {
  return v < 20 ? 20 : v > 80 ? 80 : v;
}

export function computeDuckTrack(input: DuckInput): DuckTrack {
  const n = input.count;
  const ducked = new Uint8Array(n);
  const eyeHeight = new Float32Array(n);
  if (n === 0) return { ducked, eyeHeight };

  const { t, pos, vel, buttons, flags, viewOffsetZ } = input;

  // 1. 检查是否存在动态 viewOffsetZ（POV .dem）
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
      let lastValid = EYE_STAND;
      const mid = (EYE_STAND + EYE_DUCK) * 0.5;
      for (let i = 0; i < n; i++) {
        const raw = viewOffsetZ[i];
        const v = Number.isFinite(raw) ? clampViewOffset(raw) : lastValid;
        lastValid = v;
        eyeHeight[i] = v;
        ducked[i] = flags !== null ? ((flags[i] & FL_DUCKING) !== 0 ? 1 : 0) : v < mid ? 1 : 0;
      }
      return { ducked, eyeHeight };
    }
  }

  // 4. 既无 flags 也无 buttons：恒站立
  if (flags === null && buttons === null) {
    eyeHeight.fill(EYE_STAND);
    return { ducked, eyeHeight };
  }

  const onGround = new Uint8Array(n);

  // 2. flags 驱动（Shavit FINAL v2+ 与 .dem）
  if (flags !== null) {
    for (let i = 0; i < n; i++) {
      const f = flags[i];
      ducked[i] = (f & FL_DUCKING) !== 0 ? 1 : 0;
      onGround[i] = (f & FL_ONGROUND) !== 0 ? 1 : 0;
    }
  } else if (buttons !== null) {
    // 3. buttons + 速度异常推断（KSF .rec、Shavit V2 / FINAL v1）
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

  // 计算逐帧眼高（地面按 DUCK_LERP_TIME 线性过渡，空中瞬切；无 +9 抬升）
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
    eyeHeight[i] = EYE_STAND + (EYE_DUCK - EYE_STAND) * duckFrac;
  }

  return { ducked, eyeHeight };
}
