/** 屏幕后处理覆盖层（VScript `SetScriptOverlayMaterial`，如 `chroma` 径向色差滤镜）。 */
import * as THREE from 'three';
import type { AppRenderer } from '../render/create-renderer.js';
import { createChromaOverlayNodeMaterial } from '../tsl/post-fx-nodes.js';

export class ScreenOverlayFx {
  private readonly renderer: AppRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly chroma: ReturnType<typeof createChromaOverlayNodeMaterial>;
  private readonly quad: THREE.Mesh;
  private sceneTarget: THREE.RenderTarget | null = null;
  private readonly sizeBuf = new THREE.Vector2();
  private enabled = false;

  constructor(renderer: AppRenderer) {
    this.renderer = renderer;
    this.chroma = createChromaOverlayNodeMaterial();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.chroma.material);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
  }

  get active(): boolean {
    return this.enabled;
  }

  setMaterial(materialName: string | null): void {
    const normalized = materialName?.trim().toLowerCase() ?? '';
    this.enabled = normalized.includes('chroma');
  }

  beginScenePass(): THREE.RenderTarget {
    this.renderer.getDrawingBufferSize(this.sizeBuf);
    const w = Math.max(1, Math.floor(this.sizeBuf.x));
    const h = Math.max(1, Math.floor(this.sizeBuf.y));
    if (!this.sceneTarget || this.sceneTarget.width !== w || this.sceneTarget.height !== h) {
      this.sceneTarget?.dispose();
      this.sceneTarget = new THREE.RenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        depthBuffer: true,
        stencilBuffer: false,
      });
    }
    this.renderer.setRenderTarget(this.sceneTarget);
    return this.sceneTarget;
  }

  present(target: THREE.RenderTarget | null = null): void {
    if (!this.sceneTarget) return;
    this.chroma.tDiffuse.value = this.sceneTarget.texture;
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = true;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.scene, this.camera);
    this.renderer.autoClear = prevAutoClear;
  }

  dispose(): void {
    this.sceneTarget?.dispose();
    this.sceneTarget = null;
    this.quad.geometry.dispose();
    this.chroma.material.dispose();
  }
}
