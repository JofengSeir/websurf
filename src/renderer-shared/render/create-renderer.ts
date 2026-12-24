/** 三端唯一的渲染器构造点与预编译包装（WebGPU 主后端，自动回退 WebGL2）。 */
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { readRenderPrefs } from '../config/render-prefs.js';

export type AppRenderer = WebGPURenderer;

/** 画布兼容层：统一主线程 `HTMLCanvasElement` 与渲染 Worker `OffscreenCanvas`。 */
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

export interface RendererContextAttrs {
  alpha: boolean;
  antialias: boolean;
  desynchronized: boolean;
}

export function getRendererContextAttrs(renderer: AppRenderer): RendererContextAttrs {
  const backend = renderer.backend as { gl?: WebGL2RenderingContext | null; parameters?: { alpha?: boolean; antialias?: boolean } } | undefined;
  const attrs = backend?.gl?.getContextAttributes?.() as
    | (WebGLContextAttributes & { desynchronized?: boolean })
    | null
    | undefined;
  return {
    alpha: Boolean(attrs?.alpha ?? backend?.parameters?.alpha ?? false),
    antialias: Boolean(attrs?.antialias ?? backend?.parameters?.antialias ?? false),
    desynchronized: Boolean(attrs?.desynchronized ?? false),
  };
}

export interface CreateRendererOptions {
  /** 画布（主线程 HTMLCanvasElement 或渲染 Worker OffscreenCanvas）。 */
  canvas: RenderCanvas;
  /** 绘制缓冲尺寸（CSS 像素；调用方负责在窗口 resize 后重新 `setSize`）。 */
  width: number;
  height: number;
  /** 设备像素比；缺省取 `window.devicePixelRatio`（非有限值按 1 处理）。 */
  dpr?: number;
}

/** 三端唯一的 `WebGPURenderer` 构造点（自动 WebGPU → WebGL2 回退）。 */
export function createRenderer(opts: CreateRendererOptions): AppRenderer {
  const canvasEl = opts.canvas as unknown as HTMLCanvasElement;
  const { antialias } = readRenderPrefs().present;
  const forceWebGL = (globalThis as { __vbspForceWebGL?: boolean }).__vbspForceWebGL === true;
  const renderer = new WebGPURenderer({
    canvas: canvasEl,
    alpha: false,
    depth: true,
    stencil: false,
    antialias,
    powerPreference: 'high-performance',
    forceWebGL,
  });
  const raw = opts.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1);
  renderer.setPixelRatio(Math.min(Number.isFinite(raw) && raw > 0 ? raw : 1, 2));
  renderer.setSize(opts.width, opts.height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  return renderer;
}

/** 异步初始化 `WebGPURenderer` 后端并返回实际启用的后端标识。 */
export async function initRenderer(renderer: AppRenderer): Promise<'webgpu' | 'webgl2'> {
  await renderer.init();
  const isWebGpu = Boolean((renderer.backend as { isWebGPUBackend?: boolean } | undefined)?.isWebGPUBackend);
  const kind: 'webgpu' | 'webgl2' = isWebGpu ? 'webgpu' : 'webgl2';
  (globalThis as { __vbspRendererBackend?: string }).__vbspRendererBackend = kind;
  console.info(`[render] 渲染后端已就绪：${kind}`);
  return kind;
}

/** 异步预编译着色器管线（三端唯一实现）：失败不致命，仅打印告警。 */
export function precompileScene(
  renderer: AppRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void {
  const t0 = performance.now();
  const task = renderer.compileAsync?.(scene, camera);
  if (task && typeof task.then === 'function') {
    task.then(
      () => {
        console.info(`[render] 着色器管线预编译耗时 ${(performance.now() - t0).toFixed(0)}ms`);
      },
      (err: unknown) => {
        console.warn('[render] 预编译着色器失败（不影响按需编译）:', err);
      },
    );
  }
}
