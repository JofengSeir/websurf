/** 三端唯一的渲染器构造点与预编译包装。 */
import * as THREE from 'three';
import { readRenderPrefs } from '../config/render-prefs.js';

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

export function getRendererContextAttrs(renderer: THREE.WebGLRenderer): RendererContextAttrs {
  const attrs = renderer.getContext()?.getContextAttributes() as
    | (WebGLContextAttributes & { desynchronized?: boolean })
    | null
    | undefined;
  return {
    alpha: Boolean(attrs?.alpha),
    antialias: Boolean(attrs?.antialias),
    desynchronized: Boolean(attrs?.desynchronized),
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

/** 三端唯一的 `WebGLRenderer` 构造点：上下文参数与输出链参数一起定死。 */
export function createRenderer(opts: CreateRendererOptions): THREE.WebGLRenderer {
  const canvasEl = opts.canvas as unknown as HTMLCanvasElement;
  const { antialias } = readRenderPrefs().present;
  const baseAttrs: WebGLContextAttributes = {
    alpha: false,
    depth: true,
    stencil: false,
    antialias,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  };
  const gl = canvasEl.getContext('webgl2', baseAttrs);
  const renderer = new THREE.WebGLRenderer({
    canvas: canvasEl,
    ...(gl ? { context: gl } : {}),
    alpha: false,
    antialias,
    powerPreference: 'high-performance',
  });
  const raw = opts.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1);
  renderer.setPixelRatio(Math.min(Number.isFinite(raw) && raw > 0 ? raw : 1, 2));
  renderer.setSize(opts.width, opts.height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  return renderer;
}

/** 预编译着色器程序（三端唯一实现）：把「首次可见才编译」的卡顿挪到场景加载期。失败不致命（three 仍按需编译），故只告警；耗时日志的三端口径也在这里定死。 */
export function precompileScene(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void {
  try {
    const t0 = performance.now();
    renderer.compile(scene, camera);
    console.info(`[render] 着色器程序预编译耗时 ${(performance.now() - t0).toFixed(0)}ms`);
  } catch (err) {
    console.warn('[render] 预编译着色器失败（不影响按需编译）:', err);
  }
}
