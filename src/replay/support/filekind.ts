/** 导入文件的类型识别：只看文件头魔数，不看扩展名。 */

import { looksLikeSourceDemo } from '../demo/demo.js';
import { looksLikeShavitReplay, SHAVIT_SNIFF_BYTES } from '../shavit-replay.js';
import { looksLikeGokzRec, GOKZ_REC_SNIFF_BYTES } from '../gokz-rec.js';

/** `.bsp` 文件头魔数（4 字节 ASCII）。全仓唯一一处定义，只服务本文件的识别。 */
export const BSP_MAGIC = 'VBSP';

/** 识别结果；`'unknown'` = 四种魔数都没命中。 */
export type FileKind = 'bsp' | 'replay' | 'demo' | 'rec' | 'unknown';

/** 切片长度：取各判定的最大需求（Shavit 的魔数声明在前 64 字节内，见 `SHAVIT_SNIFF_BYTES`）。 */
const SNIFF_BYTES = Math.max(SHAVIT_SNIFF_BYTES, BSP_MAGIC.length, 8, GOKZ_REC_SNIFF_BYTES);

/** 各类型的展示名（错误提示与面板文案共用，避免各处手写导致口径不一）。 */
export const FILE_KIND_LABEL: Record<FileKind, string> = {
  bsp: '.bsp 地图',
  replay: '.replay 记录',
  demo: '.dem 录像',
  rec: '.rec 记录（KSF）',
  unknown: '未知类型',
};

/** 前缀比较（大小写敏感；三种魔数全是 ASCII）。 */
function startsWithAscii(head: Uint8Array, magic: string): boolean {
  if (head.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (head[i] !== magic.charCodeAt(i)) return false;
  return true;
}

/** 已取到的文件头 → 类型。四种魔数在文件头的位置互不重叠，判定顺序不影响结果。 */
export function kindOfHead(head: Uint8Array): FileKind {
  if (startsWithAscii(head, BSP_MAGIC)) return 'bsp';
  if (looksLikeSourceDemo(head)) return 'demo';
  if (looksLikeShavitReplay(head)) return 'replay';
  if (looksLikeGokzRec(head)) return 'rec';
  return 'unknown';
}

/** 文件 → 类型：只读前 `SNIFF_BYTES` 字节，不整份读入。切片或读取抛错时按 `'unknown'` 返回。 */
export async function sniffFileKind(file: File): Promise<FileKind> {
  try {
    return kindOfHead(new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer()));
  } catch {
    return 'unknown';
  }
}
