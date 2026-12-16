/** 屏幕后处理覆盖层（VScript `SetScriptOverlayMaterial`，如 `chroma` 径向色差滤镜）。 */
import * as THREE from 'three';

const VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const CHROMA_FRAGMENT = /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec2 uCenter;
uniform float uStrength;
uniform float uExponent;
varying vec2 vUv;

void main() {
  vec2 delta = vUv - uCenter;
  float dist = length(delta);
  vec2 dir = dist > 1e-5 ? delta / dist : vec2(0.0);
  float offset = pow(dist, uExponent) * uStrength;
  float r = texture2D(tDiffuse, clamp(vUv + dir * offset, 0.0, 1.0)).r;
  float g = texture2D(tDiffuse, vUv).g;
  float b = texture2D(tDiffuse, clamp(vUv - dir * offset, 0.0, 1.0)).b;
  gl_FragColor = vec4(r, g, b, 1.0);
}
`;

export class ScreenOverlayFx {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material: THREE.ShaderMaterial;
  private readonly quad: THREE.Mesh;
  private sceneTarget: THREE.WebGLRenderTarget | null = null;
  private readonly sizeBuf = new THREE.Vector2();
  private enabled = false;

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: CHROMA_FRAGMENT,
      uniforms: {
        tDiffuse: { value: null },
        uCenter: { value: new THREE.Vector2(0.5, 0.5) },
        uStrength: { value: 0.012 },
        uExponent: { value: 3.0 },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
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

  beginScenePass(): THREE.WebGLRenderTarget {
    this.renderer.getDrawingBufferSize(this.sizeBuf);
    const w = Math.max(1, Math.floor(this.sizeBuf.x));
    const h = Math.max(1, Math.floor(this.sizeBuf.y));
    if (!this.sceneTarget || this.sceneTarget.width !== w || this.sceneTarget.height !== h) {
      this.sceneTarget?.dispose();
      this.sceneTarget = new THREE.WebGLRenderTarget(w, h, {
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

  present(target: THREE.WebGLRenderTarget | null = null): void {
    if (!this.sceneTarget) return;
    this.material.uniforms.tDiffuse.value = this.sceneTarget.texture;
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
    this.material.dispose();
  }
}
