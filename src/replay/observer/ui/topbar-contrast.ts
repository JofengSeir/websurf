/**
 * 右上角工具栏逐按钮背景亮度自适应：按各自正后方 3D 画面的实时亮度，
 * 在深底白字与浅底黑字（`.on-light`）之间带滞回平滑切换。
 *
 * WebGL2 下使用 1px 高度扫描线 + `PIXEL_PACK_BUFFER` + `fenceSync` 非阻塞异步读回，
 * 避免阻塞 GPU 渲染管线；WebGL1 降级为低频直接 `readPixels`。
 */
import type { AppRenderer } from '../../../renderer-shared/render/create-renderer.js';

const LIGHT_ENTER = 0.56;
const LIGHT_EXIT = 0.44;
const SAMPLE_INTERVAL_WEBGL2_MS = 200;
const SAMPLE_INTERVAL_WEBGL1_MS = 320;

/** 按 sRGB 感知权重计算 RGBA 字节数组中 `[startPx, endPx)` 像素区间的平均相对亮度 `[0, 1]`。 */
export function sampleSliceLuminance(
  rgba: Uint8Array,
  startPx: number,
  endPx: number,
): number {
  const totalPx = Math.floor(rgba.length / 4);
  if (totalPx <= 0) return 0;
  const lo = Math.max(0, Math.min(totalPx - 1, Math.floor(startPx)));
  const hi = Math.max(lo + 1, Math.min(totalPx, Math.ceil(endPx)));
  let sum = 0;
  let count = 0;
  for (let px = lo; px < hi; px++) {
    const off = px * 4;
    const lum = (0.2126 * rgba[off] + 0.7152 * rgba[off + 1] + 0.0722 * rgba[off + 2]) / 255;
    sum += lum;
    count++;
  }
  return count > 0 ? sum / count : 0;
}

/** 带滞回的亮/暗背景判定，防止临界亮度附近闪烁。 */
export function resolveButtonLightState(prevLight: boolean, luminance: number): boolean {
  if (!Number.isFinite(luminance)) return prevLight;
  if (prevLight) return luminance >= LIGHT_EXIT;
  return luminance > LIGHT_ENTER;
}

export class TopbarContrast {
  private readonly lightStates: boolean[];
  private lastSampleAt = -Infinity;
  private pbo: WebGLBuffer | null = null;
  private sync: WebGLSync | null = null;
  private pendingStartX = 0;
  private pendingWidth = 0;
  private readBuf = new Uint8Array(0);

  constructor(
    private readonly renderer: AppRenderer,
    private readonly canvas: HTMLCanvasElement,
    private readonly buttons: readonly HTMLElement[],
  ) {
    this.lightStates = new Array(buttons.length).fill(false);
  }

  tick(nowMs: number): void {
    const gl = (this.renderer.backend as { gl?: WebGL2RenderingContext | null } | undefined)?.gl ?? null;
    if (!gl) return;
    const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;

    if (isGl2 && this.sync) {
      const status = gl.clientWaitSync(this.sync, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
        gl.deleteSync(this.sync);
        this.sync = null;
        if (this.pbo && this.pendingWidth > 0) {
          const byteLen = this.pendingWidth * 4;
          if (this.readBuf.length < byteLen) this.readBuf = new Uint8Array(byteLen);
          const view = this.readBuf.subarray(0, byteLen);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, view);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          this.applySlices(view, this.pendingStartX, this.pendingWidth);
        }
      } else if (status === gl.WAIT_FAILED) {
        gl.deleteSync(this.sync);
        this.sync = null;
      } else {
        return;
      }
    }

    const interval = isGl2 ? SAMPLE_INTERVAL_WEBGL2_MS : SAMPLE_INTERVAL_WEBGL1_MS;
    if (nowMs - this.lastSampleAt < interval) return;
    this.lastSampleAt = nowMs;

    const span = this.computeScanSpan(gl.drawingBufferWidth, gl.drawingBufferHeight);
    if (!span) return;

    const byteLen = span.width * 4;
    if (isGl2) {
      if (!this.pbo) this.pbo = gl.createBuffer();
      if (!this.pbo) return;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLen, gl.STREAM_READ);
      gl.readPixels(span.startX, span.glY, span.width, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.pendingStartX = span.startX;
      this.pendingWidth = span.width;
      this.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    } else {
      if (this.readBuf.length < byteLen) this.readBuf = new Uint8Array(byteLen);
      const view = this.readBuf.subarray(0, byteLen);
      gl.readPixels(span.startX, span.glY, span.width, 1, gl.RGBA, gl.UNSIGNED_BYTE, view);
      this.applySlices(view, span.startX, span.width);
    }
  }

  private computeScanSpan(bufW: number, bufH: number): { startX: number; width: number; glY: number } | null {
    if (bufW <= 0 || bufH <= 0) return null;
    const canvasRect = this.canvas.getBoundingClientRect();
    if (canvasRect.width <= 0 || canvasRect.height <= 0) return null;
    const scaleX = bufW / canvasRect.width;
    const scaleY = bufH / canvasRect.height;

    let minX = Infinity;
    let maxX = -Infinity;
    let sumMidY = 0;
    let count = 0;
    for (const btn of this.buttons) {
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      minX = Math.min(minX, r.left);
      maxX = Math.max(maxX, r.right);
      sumMidY += (r.top + r.bottom) * 0.5;
      count++;
    }
    if (count === 0) return null;

    const startX = Math.max(0, Math.floor((minX - canvasRect.left) * scaleX));
    const endX = Math.min(bufW, Math.ceil((maxX - canvasRect.left) * scaleX));
    const width = endX - startX;
    if (width <= 0) return null;

    const midCssY = sumMidY / count - canvasRect.top;
    const glY = Math.max(0, Math.min(bufH - 1, Math.round(bufH - 1 - midCssY * scaleY)));
    return { startX, width, glY };
  }

  private applySlices(rgba: Uint8Array, spanStartX: number, spanWidth: number): void {
    const canvasRect = this.canvas.getBoundingClientRect();
    if (canvasRect.width <= 0) return;
    const bufW = (this.renderer.getContext() as { drawingBufferWidth?: number } | null)?.drawingBufferWidth ?? Math.round(canvasRect.width);
    const scaleX = bufW / canvasRect.width;

    for (let i = 0; i < this.buttons.length; i++) {
      const btn = this.buttons[i];
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const localStart = (r.left - canvasRect.left) * scaleX - spanStartX;
      const localEnd = (r.right - canvasRect.left) * scaleX - spanStartX;
      const clampedStart = Math.max(0, Math.min(spanWidth - 1, localStart));
      const clampedEnd = Math.max(clampedStart + 1, Math.min(spanWidth, localEnd));
      const lum = sampleSliceLuminance(rgba, clampedStart, clampedEnd);
      const next = resolveButtonLightState(this.lightStates[i], lum);
      if (next !== this.lightStates[i]) {
        this.lightStates[i] = next;
        btn.classList.toggle('on-light', next);
      }
    }
  }

  dispose(): void {
    const gl = this.renderer.getContext();
    if (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) {
      if (this.sync) {
        gl.deleteSync(this.sync);
        this.sync = null;
      }
      if (this.pbo) {
        gl.deleteBuffer(this.pbo);
        this.pbo = null;
      }
    }
  }
}
