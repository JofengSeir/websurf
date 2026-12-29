/** 天空盒（2D cubemap）纯数据提取：从 BSP entities + pakfile 提取 6 面 PNG 字节。 */

/** 能提供天空盒素材的 BspProcessor 结构面。 */
export interface SkyboxProcessorLike {
  parse_entities(): string;
  read_pakfile_file(name: string): Uint8Array;
}

export type SkyboxSlot = 'px' | 'nx' | 'py' | 'ny' | 'pz' | 'nz';

/** Source 面后缀 → three 槽位（槽序与极面旋转见 `skybox.ts` 的 `SLOT_ORDER` / `POLE_TURNS_CW`）。 */
const SUFFIX_SLOT: ReadonlyArray<readonly [string, SkyboxSlot]> = [
  ['ft', 'pz'],
  ['bk', 'nz'],
  ['lf', 'px'],
  ['rt', 'nx'],
  ['up', 'py'],
  ['dn', 'ny'],
];

export interface SkyboxFacePng {
  slot: SkyboxSlot;
  png: Uint8Array;
}

/** 从 parse_entities 的 JSON 取 worldspawn.skyname；缺键或空串返回 null。 */
export function skynameFromEntities(entitiesJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(entitiesJson);
    const list = Array.isArray(parsed)
      ? parsed
      : ((parsed as { entities?: unknown[] }).entities ?? []);
    for (const raw of list as Array<{ classname?: string; props?: Record<string, string> }>) {
      if (raw?.classname === 'worldspawn') {
        const sky = (raw.props?.skyname ?? '').trim();
        return sky.length > 0 ? sky : null;
      }
    }
  } catch {
    // 非法 JSON 只说明没有天空盒，不影响地图渲染
  }
  return null;
}

/** VMT 里第一个 "<key>" "<value>" 的取值；反斜杠归一为斜杠。 */
function vmtValue(text: string, key: string): string | null {
  const pattern = '"' + key.replace(/\$/g, '\\$') + '"\\s+"([^"]+)"';
  const m = new RegExp(pattern, 'i').exec(text);
  return m ? m[1].replace(/\\/g, '/').trim() : null;
}

/** 逐面解析天空盒；任一面（VMT / VTF / 解码）缺失即返回 null —— 不产出半张天空盒。面后缀与槽位映射见 `skybox.ts` 的 `SLOT_ORDER` / `POLE_TURNS_CW`；read_pakfile_file 找不到文件时返回空数组。 */
export function collectSkyboxFaces(
  proc: SkyboxProcessorLike,
  decodeVtf: (vtf: Uint8Array) => Uint8Array | null,
  entitiesJson = proc.parse_entities(),
): SkyboxFacePng[] | null {
  const skyname = skynameFromEntities(entitiesJson);
  if (!skyname) return null;
  const read = (p: string): Uint8Array | null => {
    const b = proc.read_pakfile_file(p);
    return b && b.length > 0 ? b : null;
  };
  const decoder = new TextDecoder();
  const faces: SkyboxFacePng[] = [];
  for (const [suffix, slot] of SUFFIX_SLOT) {
    const vmtPath = 'materials/skybox/' + skyname + suffix + '.vmt';
    const vmt = read(vmtPath) ?? read(vmtPath.toLowerCase());
    if (!vmt) return null;
    const base = vmtValue(decoder.decode(vmt), '$basetexture');
    if (!base) return null;
    const vtfPath = 'materials/' + base + '.vtf';
    const vtf = read(vtfPath) ?? read(vtfPath.toLowerCase());
    if (!vtf) return null;
    const png = decodeVtf(vtf);
    if (!png || png.length === 0) return null;
    faces.push({ slot, png });
  }
  return faces;
}
