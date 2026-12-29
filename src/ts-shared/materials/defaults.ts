/** 默认纹理包装载：textures.mtz 字节 → defaults JSON 字符串（支持整包解压与 MTZ7 HTTP Range 按需切片）。 */

import { base64ToBytes, fetchWasmBytes } from '../wasm/loader.js';

/** MTZ 解压函数签名（wasm 导出 `decompress_mtz`：字节 → JSON 文本）。 */
export type DecompressMtz = (bytes: Uint8Array) => string;

/** MTZ7 头部索引解析函数签名（wasm 导出 `parse_mtz_index`）。 */
export type ParseMtzIndex = (bytes: Uint8Array) => string;

export interface Mtz7Index {
  headerLen: number;
  totalLen: number;
  payloads: Array<[string, number, number, number]>;
  keys: Map<string, number>;
  stems: Map<string, string | null>;
}

export type FetchMtzIndexResult =
  | { kind: 'index'; index: Mtz7Index }
  | { kind: 'full'; bytes: Uint8Array };

const INDEX_CACHE = new Map<string, FetchMtzIndexResult>();
const FULL_JSON_CACHE = new Map<string, string>();
const BLOB_CACHE = new Map<string, Map<number, Uint8Array>>();

const B64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** 与 Rust `materials::fallback_key` 严格同构的路径归一。 */
export function fallbackKey(path: string): string {
  let p = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (p.startsWith('materials/')) {
    p = p.slice('materials/'.length);
  }
  return `materials/${p.toLowerCase()}`;
}

/** 与 Rust `FallbackStemIndex::build` 严格同构的唯一基名索引。 */
export function buildStemIndex(keys: Iterable<string>): Map<string, string | null> {
  const stems = new Map<string, string | null>();
  for (const key of keys) {
    const slash = key.lastIndexOf('/');
    const stem = slash >= 0 ? key.slice(slash + 1) : key;
    if (stems.has(stem)) {
      stems.set(stem, null);
    } else {
      stems.set(stem, key);
    }
  }
  return stems;
}

/** 按与 Rust `fallback_texture` 完全一致的精确键 → 唯一基名顺序解析候选组，并生成基名碰撞防卫键。 */
export function resolveFallbackCandidates(
  index: Mtz7Index,
  groups: string[][],
): { neededPids: number[]; keyToPid: Map<string, number>; ambigGuardStems: string[] } {
  const keyToPid = new Map<string, number>();
  const neededPidSet = new Set<number>();
  const unmatchedStems = new Set<string>();

  for (const group of groups) {
    let matched = false;
    for (const raw of group) {
      if (!raw) continue;
      const k = fallbackKey(raw);
      const pid = index.keys.get(k);
      if (pid !== undefined) {
        keyToPid.set(k, pid);
        neededPidSet.add(pid);
        matched = true;
        break;
      }
    }
    if (matched) continue;
    for (const raw of group) {
      if (!raw) continue;
      const k = fallbackKey(raw);
      const slash = k.lastIndexOf('/');
      const stem = slash >= 0 ? k.slice(slash + 1) : k;
      const uniqueKey = index.stems.get(stem);
      if (uniqueKey) {
        const pid = index.keys.get(uniqueKey);
        if (pid !== undefined) {
          keyToPid.set(k, pid);
          neededPidSet.add(pid);
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      for (const raw of group) {
        if (!raw) continue;
        const k = fallbackKey(raw);
        const slash = k.lastIndexOf('/');
        unmatchedStems.add(slash >= 0 ? k.slice(slash + 1) : k);
      }
    }
  }

  const emittedStems = new Set<string>();
  for (const k of keyToPid.keys()) {
    const slash = k.lastIndexOf('/');
    emittedStems.add(slash >= 0 ? k.slice(slash + 1) : k);
  }
  const ambigGuardStems: string[] = [];
  for (const stem of unmatchedStems) {
    if (emittedStems.has(stem)) {
      ambigGuardStems.push(stem);
    }
  }

  return {
    neededPids: [...neededPidSet].sort((a, b) => a - b),
    keyToPid,
    ambigGuardStems,
  };
}

export interface RangeSpan {
  start: number;
  end: number;
  items: Array<{ pid: number; offset: number; len: number }>;
}

/** 合并相邻字节区间以减少 HTTP Range 请求数（默认间隔 ≤ 8 KB、单次请求 ≤ 128 KB）。 */
export function coalesceRanges(
  items: Array<{ pid: number; offset: number; len: number }>,
  maxGap = 8192,
  maxSpan = 131072,
): RangeSpan[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.offset - b.offset);
  const spans: RangeSpan[] = [];
  let cur: RangeSpan = {
    start: sorted[0].offset,
    end: sorted[0].offset + sorted[0].len - 1,
    items: [sorted[0]],
  };
  for (let i = 1; i < sorted.length; i++) {
    const it = sorted[i];
    const itEnd = it.offset + it.len - 1;
    const gap = it.offset - (cur.end + 1);
    const nextSpanLen = itEnd - cur.start + 1;
    if (gap <= maxGap && nextSpanLen <= maxSpan) {
      cur.end = Math.max(cur.end, itEnd);
      cur.items.push(it);
    } else {
      spans.push(cur);
      cur = { start: it.offset, end: itEnd, items: [it] };
    }
  }
  spans.push(cur);
  return spans;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64URL_CHARS[(n >>> 18) & 63];
    out += B64URL_CHARS[(n >>> 12) & 63];
    if (i + 1 < bytes.length) out += B64URL_CHARS[(n >>> 6) & 63];
    if (i + 2 < bytes.length) out += B64URL_CHARS[n & 63];
  }
  return out;
}

function parseRawIndexJson(jsonText: string): Mtz7Index {
  const raw = JSON.parse(jsonText) as {
    headerLen: number;
    totalLen: number;
    payloads: Array<[string, number, number, number]>;
    keys: Record<string, number>;
  };
  const keys = new Map<string, number>(Object.entries(raw.keys));
  return {
    headerLen: raw.headerLen,
    totalLen: raw.totalLen,
    payloads: raw.payloads,
    keys,
    stems: buildStemIndex(keys.keys()),
  };
}

/** 仅拉取 MTZ7 头部并解析索引（支持 HTTP 206 Range 递增预取与 HTTP 200 整包回退）。 */
export async function fetchMtzIndex(
  url: string,
  parseMtzIndex: ParseMtzIndex,
): Promise<FetchMtzIndexResult | null> {
  const cached = INDEX_CACHE.get(url);
  if (cached) return cached;

  try {
    let prefixSize = 262144;
    let buf: Uint8Array | null = null;
    while (prefixSize <= 2 * 1024 * 1024) {
      const resp = await fetch(url, { headers: { Range: `bytes=0-${prefixSize - 1}` } });
      if (resp.status === 200) {
        const full: FetchMtzIndexResult = {
          kind: 'full',
          bytes: new Uint8Array(await resp.arrayBuffer()),
        };
        INDEX_CACHE.set(url, full);
        return full;
      }
      if (resp.status !== 206) return null;
      buf = new Uint8Array(await resp.arrayBuffer());
      if (
        buf.length < 4 ||
        buf[0] !== 0x4d ||
        buf[1] !== 0x54 ||
        buf[2] !== 0x5a ||
        buf[3] !== 0x37
      ) {
        return null;
      }
      const parsedText = parseMtzIndex(buf);
      const parsed = JSON.parse(parsedText) as {
        needMore?: boolean;
        needBytes?: number;
        headerLen?: number;
      };
      if (parsed.needBytes && parsed.needBytes > buf.length) {
        const tailResp = await fetch(url, {
          headers: { Range: `bytes=${buf.length}-${parsed.needBytes - 1}` },
        });
        if (tailResp.status === 200) {
          const full: FetchMtzIndexResult = {
            kind: 'full',
            bytes: new Uint8Array(await tailResp.arrayBuffer()),
          };
          INDEX_CACHE.set(url, full);
          return full;
        }
        if (tailResp.status !== 206) return null;
        const tail = new Uint8Array(await tailResp.arrayBuffer());
        const combined = new Uint8Array(buf.length + tail.length);
        combined.set(buf, 0);
        combined.set(tail, buf.length);
        const finalText = parseMtzIndex(combined);
        const indexRes: FetchMtzIndexResult = {
          kind: 'index',
          index: parseRawIndexJson(finalText),
        };
        INDEX_CACHE.set(url, indexRes);
        return indexRes;
      }
      if (parsed.needMore) {
        prefixSize *= 2;
        continue;
      }
      const indexRes: FetchMtzIndexResult = {
        kind: 'index',
        index: parseRawIndexJson(parsedText),
      };
      INDEX_CACHE.set(url, indexRes);
      return indexRes;
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchRangeSpan(url: string, start: number, end: number): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (resp.status === 206) {
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (bytes.length >= end - start + 1) return bytes;
        throw new Error(`Range 响应长度不足: ${bytes.length}`);
      }
      if (resp.status === 200) {
        const full = new Uint8Array(await resp.arrayBuffer());
        return full.subarray(start, end + 1);
      }
      throw new Error(`HTTP ${resp.status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 装载默认纹理包并解压成 defaults JSON（`{ "materials/<小写路径>": "..." }`）。 */
export async function loadDefaultsJson(
  decompressMtz: DecompressMtz,
  opts?: { mtzUrl?: string; embeddedMtzB64?: string },
): Promise<string> {
  try {
    const embeddedMtz =
      opts?.embeddedMtzB64 ??
      (globalThis as unknown as { __VBSP_TEXTURES_MTZ_B64__?: string }).__VBSP_TEXTURES_MTZ_B64__;
    if (embeddedMtz) {
      const mtzBytes = base64ToBytes(embeddedMtz);
      const json = decompressMtz(mtzBytes);
      console.log('[load-bsp] 默认纹理包已加载（内嵌，缺失纹理回退可用）');
      return json;
    }
    const url = opts?.mtzUrl ?? './textures.mtz';
    const cachedFull = FULL_JSON_CACHE.get(url);
    if (cachedFull) return cachedFull;
    const mtzBytes = await fetchWasmBytes(url);
    const json = decompressMtz(mtzBytes);
    FULL_JSON_CACHE.set(url, json);
    console.log('[load-bsp] 默认纹理包已加载（缺失纹理回退可用）');
    return json;
  } catch (e) {
    console.warn('[load-bsp] 默认纹理包加载失败（缺失纹理保持占位色）:', e);
    return '{}';
  }
}

/** 按当前 BSP 实际缺失的候选键组，通过 MTZ7 HTTP Range 按需切片拉取默认纹理；不可用时自动回退整包。 */
export async function loadDefaultsForBsp(
  decompressMtz: DecompressMtz,
  opts?: {
    mtzUrl?: string;
    embeddedMtzB64?: string;
    parseMtzIndex?: ParseMtzIndex;
    candidateGroups?: string[][];
  },
): Promise<string> {
  const embedded = (globalThis as { __practiceTextures?: string }).__practiceTextures;
  if (embedded) return embedded;
  const embeddedMtz =
    opts?.embeddedMtzB64 ??
    (globalThis as unknown as { __VBSP_TEXTURES_MTZ_B64__?: string }).__VBSP_TEXTURES_MTZ_B64__;
  if (embeddedMtz || !opts?.parseMtzIndex || !opts?.candidateGroups) {
    return loadDefaultsJson(decompressMtz, opts);
  }
  if (opts.candidateGroups.length === 0) {
    return '{}';
  }

  const url = opts.mtzUrl ?? './textures.mtz';
  const cachedFull = FULL_JSON_CACHE.get(url);
  if (cachedFull) return cachedFull;

  const idxRes = await fetchMtzIndex(url, opts.parseMtzIndex);
  if (!idxRes) {
    return loadDefaultsJson(decompressMtz, opts);
  }
  if (idxRes.kind === 'full') {
    try {
      const json = decompressMtz(idxRes.bytes);
      FULL_JSON_CACHE.set(url, json);
      console.log('[load-bsp] 默认纹理包已加载（整包回退，缺失纹理回退可用）');
      return json;
    } catch {
      return '{}';
    }
  }

  const index = idxRes.index;
  const { neededPids, keyToPid, ambigGuardStems } = resolveFallbackCandidates(
    index,
    opts.candidateGroups,
  );
  if (neededPids.length === 0) {
    return '{}';
  }

  let blobCache = BLOB_CACHE.get(url);
  if (!blobCache) {
    blobCache = new Map<number, Uint8Array>();
    BLOB_CACHE.set(url, blobCache);
  }

  const uncached: Array<{ pid: number; offset: number; len: number }> = [];
  let cacheHits = 0;
  for (const pid of neededPids) {
    if (blobCache.has(pid)) {
      cacheHits++;
      continue;
    }
    const entry = index.payloads[pid];
    if (!entry) continue;
    uncached.push({ pid, offset: entry[2], len: entry[3] });
  }

  const spans = coalesceRanges(uncached);
  let downloadedBytes = 0;
  try {
    let nextSpan = 0;
    const workers = Array.from({ length: Math.min(8, spans.length) }, async () => {
      while (nextSpan < spans.length) {
        const span = spans[nextSpan++];
        const buf = await fetchRangeSpan(url, span.start, span.end);
        downloadedBytes += span.end - span.start + 1;
        for (const it of span.items) {
          const rel = it.offset - span.start;
          blobCache!.set(it.pid, buf.subarray(rel, rel + it.len));
        }
      }
    });
    await Promise.all(workers);
  } catch (e) {
    console.warn('[load-bsp] MTZ7 Range 分片拉取失败，回退整包:', e);
    return loadDefaultsJson(decompressMtz, opts);
  }

  console.log(
    `[load-bsp] 按需加载默认纹理包（MTZ7 Range）: 命中 ${keyToPid.size}/${opts.candidateGroups.length} 键, ` +
      `请求 ${spans.length} 片, 下载 ${(downloadedBytes / 1024).toFixed(1)} KB (缓存复用 ${cacheHits})`,
  );
  return encodeSubset(index, keyToPid, ambigGuardStems, pid => blobCache.get(pid));
}

/** 导出练习包时，即使服务器不支持 Range 也只内嵌本图依赖的纹理。 */
export function compactMtz(bytes: Uint8Array, parse: ParseMtzIndex, groups: string[][]): string {
  const index = parseRawIndexJson(parse(bytes));
  const { keyToPid, ambigGuardStems } = resolveFallbackCandidates(index, groups);
  return encodeSubset(index, keyToPid, ambigGuardStems, pid => {
    const [, , start, length] = index.payloads[pid];
    return bytes.subarray(start, start + length);
  });
}

function encodeSubset(index: Mtz7Index, keyToPid: Map<string, number>, ambigGuardStems: string[],
  read: (pid: number) => Uint8Array | undefined): string {
  const out: Record<string, string> = {};
  const canonByPid = new Map<number, string>();
  for (const [k, pid] of keyToPid) {
    const canon = canonByPid.get(pid);
    if (canon !== undefined) {
      out[k] = `#ref ${canon}`;
      continue;
    }
    const blob = read(pid);
    const meta = index.payloads[pid];
    if (!blob || !meta) continue;
    canonByPid.set(pid, k);
    out[k] = `#img v1 ${meta[0]} ${meta[1]} ${bytesToBase64Url(blob)}`;
  }
  for (const stem of ambigGuardStems) {
    out[`materials/__ambig__/${stem}`] = '';
  }

  return JSON.stringify(out);
}
