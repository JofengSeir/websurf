/** `apps/debug` 相机飞行轨迹（`FlightPathRecorder`）的 3D 可视化：紫色脚底轨迹线 + 同款极简 Source AABB 人物状态模型 + 轨迹旁状态标签。 */
import * as THREE from 'three';
import {
  buildPlayerHullGhost,
  disposePlayerHullGhost,
  updatePlayerHullGhost,
  type PlayerHullGhost,
} from '../renderer-shared/scene/player-hull-ghost.js';
import type { FlightPathRecorder } from './flight-path.js';
import { FLIGHT_STATUS_TONE_COLORS, type FlightTrailLabelModel } from './flight-status.js';

const FLIGHT_COLOR = 0xc084fc;
/** 标签屏幕高度按 NDC 固定（约 36px @ 900px 高、默认 vFOV），不随距离缩小，保证轨迹旁信息可读。 */
const LABEL_NDC_HEIGHT = 0.06;
const LABEL_HEAD_GAP = 4;
const LABEL_SCALE = 2;
const LABEL_FONT_SIZE = 24;
const LABEL_LINE_HEIGHT = 30;
const LABEL_PAD_X = 12;
const LABEL_PAD_Y = 8;
const LABEL_STRIPE_WIDTH = 3;
const LABEL_TEXT_X = LABEL_STRIPE_WIDTH + 9;
const LABEL_MIN_WIDTH = 132;
const LABEL_FONT_FAMILY = '"Cascadia Mono", "Microsoft YaHei", Consolas, monospace';

export class FlightPathVisuals {
  readonly group = new THREE.Group();
  private readonly ghost: PlayerHullGhost = buildPlayerHullGhost(FLIGHT_COLOR, { renderOrder: 6, depthTest: false });
  private trail: THREE.Line | null = null;
  private visible = true;
  private hull = { halfWidth: 16, standHeight: 72, duckHeight: 55 };
  private label: THREE.Sprite | null = null;
  private labelTexture: THREE.CanvasTexture | null = null;
  private labelCanvas: HTMLCanvasElement | null = null;
  private labelKey = '';

  constructor() {
    this.group.name = 'flight-path-visuals';
    this.ghost.root.visible = false;
    this.group.add(this.ghost.root);
  }

  setHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    if (Number.isFinite(halfWidth) && halfWidth > 0) this.hull.halfWidth = halfWidth;
    if (Number.isFinite(standHeight) && standHeight > 0) this.hull.standHeight = standHeight;
    if (Number.isFinite(duckHeight) && duckHeight > 0) this.hull.duckHeight = duckHeight;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) this.group.visible = false;
  }

  isVisible(): boolean {
    return this.visible;
  }

  private eyeStand(): number {
    return 64 * (this.hull.standHeight / 72);
  }

  /** 根据飞行样本重建 3D 轨迹线（以脚底高度 `y - eyeStand` 绘制）。 */
  rebuildTrail(recorder: FlightPathRecorder): void {
    if (this.trail) {
      this.group.remove(this.trail);
      this.trail.geometry.dispose();
      (this.trail.material as THREE.Material).dispose();
      this.trail = null;
    }
    const samples = recorder.getSamples();
    if (samples.length < 2) return;
    const eye = this.eyeStand();
    const arr = new Float32Array(samples.length * 3);
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      arr[i * 3] = s.x;
      arr[i * 3 + 1] = s.y - eye;
      arr[i * 3 + 2] = s.z;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const mat = new THREE.LineBasicMaterial({
      color: FLIGHT_COLOR,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    line.renderOrder = 3;
    this.trail = line;
    this.group.add(line);
  }

  /** 创建/复用轨迹旁 2D 标签贴图（延迟到真正需要显示时创建，避免无 DOM 环境副作用）。 */
  private ensureLabel(): THREE.Sprite | null {
    if (this.label) return this.label;
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    if (!canvas.getContext('2d')) return null;
    canvas.width = Math.ceil(LABEL_MIN_WIDTH * LABEL_SCALE);
    canvas.height = Math.ceil((LABEL_PAD_Y * 2 + LABEL_LINE_HEIGHT * 2) * LABEL_SCALE);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      sizeAttenuation: false,
      fog: false,
    });
    const sprite = new THREE.Sprite(material);
    sprite.name = 'flight-trail-label';
    sprite.renderOrder = 7;
    sprite.frustumCulled = false;
    // 以底边中点为锚点，屏幕高度固定时仍贴着模型头顶而不会压住人物。
    sprite.center.set(0.5, 0);
    sprite.visible = false;
    this.label = sprite;
    this.labelTexture = texture;
    this.labelCanvas = canvas;
    this.group.add(sprite);
    return sprite;
  }

  /** 把两行状态文字与色调画进画布，返回 CSS 像素尺寸（用于换算 Sprite 宽高比）。 */
  private paintLabel(model: FlightTrailLabelModel): { width: number; height: number } {
    const canvas = this.labelCanvas;
    const ctx = canvas?.getContext('2d');
    const height = LABEL_PAD_Y * 2 + LABEL_LINE_HEIGHT * 2;
    if (!canvas || !ctx) return { width: LABEL_MIN_WIDTH, height };
    const boldFont = `600 ${LABEL_FONT_SIZE}px ${LABEL_FONT_FAMILY}`;
    const normalFont = `400 ${LABEL_FONT_SIZE}px ${LABEL_FONT_FAMILY}`;
    ctx.font = boldFont;
    const w1 = ctx.measureText(model.line1).width;
    ctx.font = normalFont;
    const w2 = ctx.measureText(model.line2).width;
    const width = Math.max(LABEL_MIN_WIDTH, Math.ceil(Math.max(w1, w2)) + LABEL_TEXT_X + LABEL_PAD_X);
    const pixelW = Math.ceil(width * LABEL_SCALE);
    const pixelH = Math.ceil(height * LABEL_SCALE);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    ctx.setTransform(LABEL_SCALE, 0, 0, LABEL_SCALE, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(19, 18, 17, 0.94)';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#4a453f';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, Math.max(0, width - 1), Math.max(0, height - 1));
    ctx.fillStyle = FLIGHT_STATUS_TONE_COLORS[model.tone];
    ctx.fillRect(0, 0, LABEL_STRIPE_WIDTH, height);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = boldFont;
    ctx.fillStyle = '#e3e0da';
    ctx.fillText(model.line1, LABEL_TEXT_X, LABEL_PAD_Y + LABEL_LINE_HEIGHT / 2);
    ctx.font = normalFont;
    ctx.fillStyle = '#a39c91';
    ctx.fillText(model.line2, LABEL_TEXT_X, LABEL_PAD_Y + LABEL_LINE_HEIGHT * 1.5);
    return { width, height };
  }

  /** 标签跟随当前预览样本的头顶上方；文本/色调不变时不重画画布。 */
  private syncLabel(sample: { x: number; y: number; z: number }, label: FlightTrailLabelModel | null): void {
    if (!label || !label.visible) {
      if (this.label) this.label.visible = false;
      return;
    }
    const sprite = this.ensureLabel();
    if (!sprite) return;
    const key = `${label.tone}\n${label.line1}\n${label.line2}`;
    if (key !== this.labelKey) {
      const dims = this.paintLabel(label);
      this.labelKey = key;
      if (this.labelTexture) this.labelTexture.needsUpdate = true;
      const h = LABEL_NDC_HEIGHT;
      sprite.scale.set(h * (dims.width / dims.height), h, 1);
    }
    const eye = this.eyeStand();
    const headTop = sample.y - eye + this.hull.standHeight;
    sprite.position.set(sample.x, headTop + LABEL_HEAD_GAP, sample.z);
    sprite.visible = true;
  }

  /** 更新显隐、预览时刻的人物模型位姿与轨迹旁状态标签；录/播期间自动隐藏。 */
  update(recorder: FlightPathRecorder, previewRatio: number, hideActive: boolean, label: FlightTrailLabelModel | null = null): void {
    if (!this.visible || hideActive || recorder.count === 0) {
      this.group.visible = false;
      this.ghost.root.visible = false;
      if (this.label) this.label.visible = false;
      return;
    }
    const r = Math.max(0, Math.min(1, previewRatio));
    const tMs = recorder.durationMs * r;
    const sample = recorder.sampleAt(tMs);
    if (!sample) {
      this.group.visible = false;
      this.ghost.root.visible = false;
      if (this.label) this.label.visible = false;
      return;
    }
    const eye = this.eyeStand();
    this.group.visible = true;
    this.ghost.root.visible = true;
    updatePlayerHullGhost(this.ghost, {
      pos: [sample.x, sample.y - eye, sample.z],
      yawDeg: sample.yaw,
      pitchDeg: sample.pitch,
      halfWidth: this.hull.halfWidth,
      hullHeight: this.hull.standHeight,
      eyeHeight: eye,
      standTopExt: 0,
      standBottomExt: 0,
    });
    this.syncLabel(sample, label);
  }

  dispose(): void {
    if (this.trail) {
      this.group.remove(this.trail);
      this.trail.geometry.dispose();
      (this.trail.material as THREE.Material).dispose();
      this.trail = null;
    }
    if (this.label) {
      this.group.remove(this.label);
      (this.label.material as THREE.SpriteMaterial).dispose();
      this.labelTexture?.dispose();
      this.labelTexture = null;
      this.labelCanvas = null;
      this.label = null;
      this.labelKey = '';
    }
    disposePlayerHullGhost(this.ghost);
  }
}
