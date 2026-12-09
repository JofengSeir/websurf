/** 记录导入入口：优先把解析交给 Worker（避免长时间占用主线程），Worker 不可用或启动失败时自动回退到主线程做同一套解析。 */

import {
  clipFromShavitReplay,
  fileLooksLikeShavitReplay,
  parseShavitReplay,
} from './shavit-replay.js';
import { clipFromGokzRec, fileLooksLikeGokzRec, parseGokzRec } from './gokz-rec.js';
import type {
  ClipPayload,
  ParseRequest,
  ParseResponse,
} from './protocol.js';
import type { Clip, RuleConfig } from './types.js';

/** 进度阶段取值：当前只有 `'parse'`（解析 `.replay`）；原联合类型里的规则映射阶段无发送方，按 删除。 */
export type ImportPhase = 'parse';
/** 进度回调签名（阶段 + 已完成 + 总数）。 */
export type ProgressFn = (phase: ImportPhase, done: number, total: number) => void;

export interface ImportResult {
  /** 本次导入产出的 `Clip`。 */
  clip: Clip;
  warnings: string[];
  /** 导入来源标识：`Clip.resolvedPath`（'.replay' = Shavit，'.rec' = KSF/gokz）。 */
  resolvedPath: string;
}

/** pending 表的一项：响应到达时结算的 resolver / rejecter，外加本次请求的进度回调。 */
interface Pending {
  resolve: (v: ParseResponse) => void;
  reject: (e: Error) => void;
  onProgress?: ProgressFn; timer?: ReturnType<typeof setTimeout>;
}

export class ReplayImporter {
  /** 解析 Worker 实例；懒创建，`dispose` 后置回 null。 */
  private worker: Worker | null = null;
  /** Worker 不可用标记：一旦为 true，`ensureWorker` 直接返回 null（不重试）。 */
  private workerBroken = false;
  /** 请求序号：`import` 每次自增并写进 `ParseRequest.id`，Worker 回填同一个 id。 */
  private seq = 0;
  /** 未结算请求表：key = `ParseRequest.id`；进度响应用它找回回调，终结响应把它删掉。 */
  private readonly pending = new Map<number, Pending>();
  /** 主线程回退路径的字节缓存句柄（与 `mainNativeBytes` 配套）。 */
  private mainNativeFile: File | null = null;
  /** 主线程回退路径缓存的原始字节（Worker 路径不写它）。 */
  private mainNativeBytes: ArrayBuffer | null = null;

  /** 取（或懒建）Worker：首次创建时优先用单文件构建内嵌的 Worker 源码起 Blob Worker，没有内嵌源码才按模块 Worker 加载 `apps/viewer/web/worker.js`。 */
  private ensureWorker(): Worker | null {
    if (this.workerBroken) return null;
    if (this.worker) return this.worker;
    try {
      // 单文件（file:// 双击）构建：Worker 代码内嵌在 globalThis.__VBSP_WORKER_JS__，
      // 用 Blob URL 起 Worker（file:// 下 new URL(..., import.meta.url) 的 module worker 会被拦）
      const g = globalThis as { __VBSP_WORKER_JS__?: unknown };
      let w: Worker;
      if (typeof g.__VBSP_WORKER_JS__ === 'string' && g.__VBSP_WORKER_JS__.length > 0) {
        const blob = new Blob([g.__VBSP_WORKER_JS__], { type: 'text/javascript' });
        const blobUrl = URL.createObjectURL(blob); w = new Worker(blobUrl); workerBlobUrls.set(w, blobUrl);
      } else {
        w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      }
      w.onmessage = (e: MessageEvent) => {
        const msg = e.data as ParseResponse;
        const p = this.pending.get(msg.id);
        if (!p) return;
        if (msg.type === 'progress') {
          p.onProgress?.(msg.phase, msg.done, msg.total);
          return;
        }
        this.pending.delete(msg.id); clearTimeout(p.timer);
        p.resolve(msg);
      };
      w.onerror = (e) => {
        // Worker 起不来（缺少 worker.js 等）：后续全部走主线程
        this.workerBroken = true;
        releaseWorkerUrl(this.worker); this.worker?.terminate();
        this.worker = null;
        const err = new Error(`解析 Worker 启动失败（${e.message || '未知原因'}），已改用主线程解析`);
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
        this.pending.clear();
      };
      this.worker = w;
      return w;
    } catch {
      this.workerBroken = true;
      return null;
    }
  }

  /** 无 Worker 可用时用哨兵错误拒绝（`import` 据此转主线程）。 */
  private send(req: ParseRequest, onProgress?: ProgressFn): Promise<ParseResponse> {
    const w = this.ensureWorker();
    if (!w) return Promise.reject(new Error('__NO_WORKER__'));
    return new Promise<ParseResponse>((resolve, reject) => {
      this.pending.set(req.id, { resolve, reject, onProgress, timer: setTimeout(() => this.onWorkerTimeout(), 30_000) });
      w.postMessage(req);
    });
  }

  /** 导入一份记录文件并生成 `Clip`：先试 Worker，`send` 抛哨兵错误或 `workerBroken` 已置位时改走 `importOnMain`（同源解析）；其余异常原样上抛。 */
  async import(
    file: File | null,
    rule: RuleConfig,
    name: string,
    onProgress?: ProgressFn,
  ): Promise<ImportResult> {
    try {
      const res = await this.send({ id: ++this.seq, type: 'import', file, rule, name }, onProgress);
      if (res.type === 'error') throw new Error(res.message);
      if (res.type !== 'done') throw new Error('导入返回了意外的响应类型');
      const payload = res.payloads[0];
      if (!payload) throw new Error('导入返回了空载荷');
      return {
        clip: payloadToClip(payload, rule),
        warnings: res.warnings,
        resolvedPath: res.resolvedPath,
      };
    } catch (e) {
      if (isNoWorker(e) || this.workerBroken) return this.importOnMain(file, rule, name, onProgress);
      throw e;
    }
  }

  // 主线程回退（与 Worker 同源：嗅探 → 字节缓存 → 原生解析 → Clip）

  /** 主线程回退路径：目标文件取 `file ?? mainNativeFile`，两者都为空则抛错。 */
  private async importOnMain(
    file: File | null,
    rule: RuleConfig,
    name: string,
    onProgress?: ProgressFn,
  ): Promise<ImportResult> {
    const target = file ?? this.mainNativeFile;
    if (!target) throw new Error('没有可解析的文件');

    // 魔数嗅探与分派必须在 text 之前——记录文件是二进制，文本解码会破坏它
    const isShavit = await fileLooksLikeShavitReplay(target);
    const isGokz = !isShavit && (await fileLooksLikeGokzRec(target));
    if (!isShavit && !isGokz) {
      throw new Error(
        `${name} 不是受支持的记录文件——viewer 只收 Shavit .replay 与 KSF .rec（JSON/规则脚本通道已移除）`,
      );
    }

    onProgress?.('parse', 0, 1);
    let bytes = this.mainNativeFile === target ? this.mainNativeBytes : null;
    if (!bytes) {
      bytes = await target.arrayBuffer();
      this.mainNativeFile = target;
      this.mainNativeBytes = bytes;
    }
    if (isGokz) {
      const parsed = parseGokzRec(bytes, {
        // File.lastModified 是 ms；时间戳兜底取 Unix 秒（与 Shavit 路径同口径）
        timestampFallback: Math.floor(target.lastModified / 1000),
        // 坐标映射切换（默认 shavit 定标映射；仅用户显式切换时非默认）
        mapping: { axesMode: rule.axesMode, yawMode: rule.yawMode },
      });
      onProgress?.('parse', 1, 1);
      const { clip, warnings } = clipFromGokzRec(name, parsed, rule);
      return { clip, warnings, resolvedPath: clip.resolvedPath };
    }
    const parsed = parseShavitReplay(bytes, {
      // File.lastModified 是 ms；.replay 头部 iTimestamp 是 Unix 秒（mtime 兜底同单位）
      timestampFallback: Math.floor(target.lastModified / 1000),
      // 坐标映射切换（默认 shavit 定标映射；仅用户显式切换时非默认）
      mapping: { axesMode: rule.axesMode, yawMode: rule.yawMode },
    });
    onProgress?.('parse', 1, 1);
    const { clip, warnings } = clipFromShavitReplay(name, parsed, rule);
    return { clip, warnings, resolvedPath: clip.resolvedPath };
  }

  /** Worker 超时（`send` 的 30 s 计时器到期、期间连进度都没回过）：按「失联」处理——置 `workerBroken`、终止并丢弃 Worker、用同一个错误拒绝全部未结算请求，使 `import` 的 `catch` 走 `importOnMain` 主线程回退（与 `onerror` 同路）。 */
  private onWorkerTimeout(): void {
    this.workerBroken = true;
    releaseWorkerUrl(this.worker); this.worker?.terminate();
    this.worker = null;
    const err = new Error('解析 Worker 超时（30s 无响应），已改用主线程解析');
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }
}

/** 是否为「无 Worker」哨兵错误（`send` 在 `ensureWorker` 返回 null 时抛出的那一条）。 */
function isNoWorker(e: unknown): boolean {
  return e instanceof Error && e.message === '__NO_WORKER__';
}

/** Worker 载荷 → `Clip`：载荷里没有 `id` 与 `rule`（见 `src/replay/protocol.ts` 的 `ClipPayload`），故 `id` 用「当前时间戳的 36 进制」现场生成，`rule` 取本次导入请求的规则快照。 */
function payloadToClip(p: ClipPayload, rule: RuleConfig): Clip {
  return {
    id: `clip-${Date.now().toString(36)}`,
    name: p.name,
    count: p.count,
    t: p.t,
    pos: p.pos,
    ang: p.ang,
    vel: p.vel,
    duration: p.duration,
    bbox: p.bbox,
    maxSpeed: p.maxSpeed,
    resolvedPath: p.resolvedPath,
    rule,
    buttons: p.buttons,
    ducked: p.ducked,
    onGround: p.onGround,
    eyeHeight: p.eyeHeight,
    duckProfile: p.duckProfile,
    meta: p.meta,
  };
}

/** Blob Worker 的 URL 表（单文件构建用）：`URL.createObjectURL` 必须在 Worker 被丢弃时 revoke，否则每次重起 Worker 都会留一条不回收的 blob URL。 */
const workerBlobUrls = new WeakMap<Worker, string>();

/** 丢弃 Worker 前先 revoke 它的 Blob URL（模块构建的 Worker 不在表里，是无操作）。 */
function releaseWorkerUrl(w: Worker | null): void {
  if (!w) return;
  const u = workerBlobUrls.get(w);
  if (u) URL.revokeObjectURL(u);
}
