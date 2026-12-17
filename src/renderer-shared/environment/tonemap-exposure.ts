/** 从地图实体 lump 解析 `env_tonemap_controller` 自动曝光范围，折算统一地图曝光倍率。 */

export interface TonemapExposureInfo {
  scale: number;
  min: number | null;
  max: number | null;
}

/** 从 `entityIoJson` 解析 `env_tonemap_controller` 的 `SetAutoExposureMin/Max` 并折算地图曝光倍率。 */
export function tonemapExposureScaleFromEntityIo(
  entityIoJson: string | null | undefined,
): TonemapExposureInfo {
  if (!entityIoJson) return { scale: 1.0, min: null, max: null };
  let entText = entityIoJson;
  try {
    const parsed = JSON.parse(entityIoJson) as { entities_text?: unknown };
    if (typeof parsed?.entities_text === 'string') entText = parsed.entities_text;
  } catch {
    // 已经是纯实体文本
  }
  const blocks = entText.match(/\{[^{}]*\}/g);
  if (!blocks) return { scale: 1.0, min: null, max: null };

  const tonemapTargets = new Set<string>();
  const autoMinVals: number[] = [];
  const autoMaxVals: number[] = [];
  const rawOutputs: Array<{ target: string; input: string; param: string }> = [];

  for (const b of blocks) {
    const clsMatch = /"classname"\s+"([^"]+)"/i.exec(b);
    if (!clsMatch) continue;
    const cls = clsMatch[1].toLowerCase();
    if (cls === 'env_tonemap_controller') {
      const nameMatch = /"targetname"\s+"([^"]+)"/i.exec(b);
      if (nameMatch) tonemapTargets.add(nameMatch[1].toLowerCase());
    } else if (cls === 'logic_auto') {
      const re = /"OnMapSpawn"\s+"([^"]+)"/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(b)) !== null) {
        const sep = m[1].includes('\u001b') ? '\u001b' : ',';
        const parts = m[1].split(sep);
        if (parts.length >= 3) {
          rawOutputs.push({
            target: parts[0].trim().toLowerCase(),
            input: parts[1].trim().toLowerCase(),
            param: parts[2].trim(),
          });
        }
      }
    }
  }

  if (tonemapTargets.size === 0) return { scale: 1.0, min: null, max: null };
  for (const out of rawOutputs) {
    if (!tonemapTargets.has(out.target)) continue;
    const v = Number.parseFloat(out.param);
    if (!Number.isFinite(v) || v <= 0) continue;
    if (out.input === 'setautoexposuremin') autoMinVals.push(v);
    else if (out.input === 'setautoexposuremax') autoMaxVals.push(v);
  }

  const maxVal = autoMaxVals.length > 0 ? autoMaxVals[0] : null;
  const minVal = autoMinVals.length > 0 ? autoMinVals[0] : null;
  if (maxVal === null || maxVal >= 1.0) return { scale: 1.0, min: minVal, max: maxVal };
  const rawScale = minVal !== null && minVal > 0 ? Math.sqrt(minVal * maxVal) : maxVal;
  const scale = Math.min(1.0, Math.max(0.35, rawScale));
  return { scale, min: minVal, max: maxVal };
}
