/** 回放解析 Worker 源码（`apps/viewer/package.json` 的 `build:worker` 用 esbuild 打成 `web/worker.js`）。 */

import {
  clipFromShavitReplay,
  fileLooksLikeShavitReplay,
  parseShavitReplay,
} from './shavit-replay.js';
import { clipFromGokzRec, fileLooksLikeGokzRec, parseGokzRec } from './gokz-rec.js';
import type { ClipPayload, ParseRequest, ParseResponse } from './protocol.js';
import type { Clip } from './types.js';

// Worker 全局类型直接用 `lib` 里的 `WebWorker`（`apps/viewer/tsconfig.json` 的 `lib` 已含它）：`self` 是 `WorkerGlobalScope & typeof globalThis`，`onmessage` / `postMessage`（含 transfer 形参）均由 lib 提供。

const ctx = self;

/** Shavit .replay 缓存：`cachedNativeFile` 是上次取字节的文件句柄，`cachedNativeBytes` 是其原始字节；仅当本次请求的 `file` 与缓存句柄同一个对象时才复用字节，否则重新 `arrayBuffer`。 */
let cachedNativeFile: File | null = null;
let cachedNativeBytes: ArrayBuffer | null = null;

/** 薄封装：给 `ctx.postMessage` 一个确定签名（`WebWorker` lib 的 transfer 形参不接受 `undefined`）。 */
function post(msg: ParseResponse, transfer?: Transferable[]): void {
  if (transfer) ctx.postMessage(msg, transfer); else ctx.postMessage(msg);
}

export function dispatchReplayImport(data: unknown): boolean {
  if (!data || typeof data !== 'object' || !('type' in data) || data.type !== 'import') return false;
  void handleReplayImport(data as ParseRequest);
  return true;
}

/** 单条请求的全流程：取文件（`req.file` 或缓存）→ 魔数嗅探 → 取字节并缓存 → 原生解析 →生成 `Clip` → 带 transfer 列表回 `'done'`；任一步抛错都收敛为 `'error'` 响应。 */
export async function handleReplayImport(req: ParseRequest): Promise<void> {
  const { id } = req;
  try {
    const file = req.file ?? cachedNativeFile;
    if (!file) throw new Error('没有可解析的文件');

    // 魔数嗅探与格式分派必须先于文本解码——记录文件是二进制，file.text 会破坏它
    const isShavit = await fileLooksLikeShavitReplay(file);
    const isGokz = !isShavit && (await fileLooksLikeGokzRec(file));
    if (!isShavit && !isGokz) {
      throw new Error(
        `${req.name} 不是受支持的记录文件——viewer 只收 Shavit .replay 与 KSF .rec（JSON/规则脚本通道已移除）`,
      );
    }

    post({ id, type: 'progress', phase: 'parse', done: 0, total: 1 });
    let bytes = cachedNativeFile === file ? cachedNativeBytes : null;
    if (!bytes) {
      try {
        bytes = await file.arrayBuffer();
      } catch (e) {
        throw new Error(`读取文件失败：${e instanceof Error ? e.message : String(e)}`);
      }
      cachedNativeFile = file;
      cachedNativeBytes = bytes;
    }

    const { clip, warnings } = isGokz
      ? clipFromGokzRec(req.name, parseGokzRec(bytes, {
          // File.lastModified 是 ms；时间戳兜底取 Unix 秒（与 Shavit 路径同口径）
          timestampFallback: Math.floor(file.lastModified / 1000),
          // 坐标映射切换（默认 shavit 定标映射；仅用户显式切换时非默认）
          mapping: { axesMode: ruleOf(req).axesMode, yawMode: ruleOf(req).yawMode },
        }), ruleOf(req))
      : clipFromShavitReplay(req.name, parseShavitReplay(bytes, {
          // File.lastModified 是 ms；.replay 头部 iTimestamp 是 Unix 秒（mtime 兜底同单位）
          timestampFallback: Math.floor(file.lastModified / 1000),
          // 坐标映射切换（默认 shavit 定标映射；仅用户显式切换时非默认）
          mapping: { axesMode: ruleOf(req).axesMode, yawMode: ruleOf(req).yawMode },
        }), ruleOf(req));
    post({ id, type: 'progress', phase: 'parse', done: 1, total: 1 });

    const transfer: Transferable[] = [clip.t.buffer, clip.pos.buffer, clip.ang.buffer];
    if (clip.vel) transfer.push(clip.vel.buffer);
    if (clip.buttons) transfer.push(clip.buttons.buffer);
    if (clip.ducked) transfer.push(clip.ducked.buffer);
    if (clip.onGround) transfer.push(clip.onGround.buffer);
    if (clip.eyeHeight) transfer.push(clip.eyeHeight.buffer);
    post(
      {
        id,
        type: 'done',
        payloads: [clipToPayload(clip)],
        warnings,
        resolvedPath: clip.resolvedPath,
      },
      transfer,
    );
  } catch (err) {
    post({
      id,
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 逐字段构造 `ClipPayload`（见 `src/replay/protocol.ts`）：显式列字段而不用展开，返回对象与 `transfer` 里那些 buffer 同源。 */
function clipToPayload(clip: Clip): ClipPayload {
  return {
    name: clip.name,
    count: clip.count,
    t: clip.t,
    pos: clip.pos,
    ang: clip.ang,
    vel: clip.vel,
    duration: clip.duration,
    bbox: clip.bbox,
    maxSpeed: clip.maxSpeed,
    resolvedPath: clip.resolvedPath,
    buttons: clip.buttons,
    ducked: clip.ducked,
    onGround: clip.onGround,
    eyeHeight: clip.eyeHeight,
    duckProfile: clip.duckProfile,
    meta: clip.meta,
  };
}

/** 取请求里的规则配置；缺字段时给出明确错误，而不是让 `req.rule.x` 抛 TypeError 被 catch 成笼统 error。 */
function ruleOf(req: ParseRequest): ParseRequest['rule'] {
  if (!req.rule) throw new Error('导入请求缺少 rule 配置——面板应总是带上它，请刷新页面后重试');
  return req.rule;
}
