/**
 * 画布兼容层：统一主线程 `HTMLCanvasElement` 与渲染 Worker `OffscreenCanvas`。
 */

export type RenderCanvas = HTMLCanvasElement | OffscreenCanvas;

export function create2dCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
  }
  return new OffscreenCanvas(width, height);
}
