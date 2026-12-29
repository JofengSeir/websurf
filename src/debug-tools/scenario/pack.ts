import { parseCollection, type Collection } from '../../ts-shared/scenario/scene.js';
import { compactMtz } from '../../ts-shared/materials/defaults.js';

export async function fingerprint(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

// 只搬移 ZIP 原始记录，保留压缩方法、附加字段和目录顺序。非末尾的 PAK 原位补零以保持后续 lump 偏移。
export function withoutAudio(bytes: ArrayBuffer): Uint8Array {
  const bsp = new DataView(bytes);
  const dir = 8 + 40 * 16;
  if (bsp.getUint32(0, true) !== 0x50534256) throw new Error('需要 Source BSP');
  const at = bsp.getUint32(dir, true), size = bsp.getUint32(dir + 4, true);
  if (!size) return new Uint8Array(bytes);
  const view = new DataView(bytes, at, size);
  const u32 = (i: number) => view.getUint32(i, true);
  const u16 = (i: number) => view.getUint16(i, true);
  let end = size - 22;
  while (end >= 0 && size - end <= 65557 && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== size)) end--;
  if (end < 0 || size - end > 65557 || u32(end + 4) || u16(end + 10) === 65535) throw new Error('不支持的 PAK 目录');
  const start = u32(end + 16);
  let pos = start;
  const rows = [];
  for (let i = 0; i < u16(end + 10); i++) {
    const offset = u32(pos + 42);
    if (u32(pos) !== 0x02014b50 || offset >= start || u32(offset) !== 0x04034b50) throw new Error('损坏的 PAK');
    const name = new TextDecoder().decode(new Uint8Array(bytes, at + pos + 46, u16(pos + 28)));
    const length = 46 + u16(pos + 28) + u16(pos + 30) + u16(pos + 32);
    const skip = /\.(?:mp3|wav|ogg|flac|m4a|aac|opus|mid|wma)$/i.test(name);
    rows.push({ offset, pos, length, skip, next: 0 });
    pos += length;
  }
  if (pos !== end) throw new Error('PAK 目录长度不符');
  const out = new Uint8Array(bytes.slice(0));
  const dest = new DataView(out.buffer, at, size);
  const ordered = [...rows].sort((a, b) => a.offset - b.offset);
  let n = 0;
  for (const [i, row] of ordered.entries()) {
    if (row.skip) continue;
    const limit = ordered[i + 1]?.offset ?? start;
    row.next = n;
    out.copyWithin(at + n, at + row.offset, at + limit);
    n += limit - row.offset;
  }
  const newStart = n;
  const kept = rows.filter(r => !r.skip);
  for (const r of kept) {
    out.copyWithin(at + n, at + r.pos, at + r.pos + r.length);
    dest.setUint32(n + 42, r.next, true);
    n += r.length;
  }
  out.copyWithin(at + n, at + end, at + size);
  dest.setUint16(n + 8, kept.length, true);
  dest.setUint16(n + 10, kept.length, true);
  dest.setUint32(n + 12, n - newStart, true);
  dest.setUint32(n + 16, newStart, true);
  n += size - end;
  new DataView(out.buffer).setUint32(dir + 4, n, true);
  out.fill(0, at + n, at + size);
  return at + size === bytes.byteLength ? out.subarray(0, at + n) : out;
}

async function encode(blob: Blob): Promise<string> {
  const data = new Uint8Array(await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const parts = [];
  for (let i = 0; i < data.length; i += 24576) parts.push(btoa(String.fromCharCode(...data.subarray(i, i + 24576))));
  return parts.join('');
}
type Wasm = {
  BspProcessor: new (bytes: Uint8Array) => { setVmtFallback(text: string): void; collect_fallback_candidates(): string; free(): void };
  decompress_mtz: (bytes: Uint8Array) => string;
  parse_mtz_index: (bytes: Uint8Array) => string;
};
export async function pack(template: string, file: File, config: Collection, wasm: Wasm, vmts: string, mtz: Uint8Array): Promise<Blob> {
  const bytes = await file.arrayBuffer();
  const json = JSON.stringify(config);
  parseCollection(json, await fingerprint(bytes));
  const chunks = template.split('<!--PRACTICE_DATA-->');
  if (chunks.length !== 2) throw new Error('播放器模板不匹配，请重新构建');
  const map = withoutAudio(bytes);
  const proc = new wasm.BspProcessor(map);
  let groups: string[][];
  try {
    proc.setVmtFallback(vmts);
    groups = JSON.parse(proc.collect_fallback_candidates());
  } finally { proc.free(); }
  const textures = groups.length === 0 ? '{}' : new TextDecoder().decode(mtz.subarray(0, 4)) === 'MTZ7'
    ? compactMtz(mtz, wasm.parse_mtz_index, groups)
    : wasm.decompress_mtz(mtz);
  const info = await encode(new Blob([JSON.stringify({ config: json, vmts, textures })]));
  const payload = await encode(new Blob([map as Uint8Array<ArrayBuffer>]));
  return new Blob([chunks[0], info, '.', payload, chunks[1]], { type: 'text/html' });
}
