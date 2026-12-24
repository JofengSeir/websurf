/**
 * 录像比对的 3D 叠加呈现层。
 *
 * 包含三类对象：
 * 1. A / B 两条轨迹当前帧的人物碰撞体模型（同时显示两个状态，颜色沿用各自轨道配色）；
 * 2. 每个模型正上方随轨道配色的 A / B 字母徽章，用来直接分辨两具模型；徽章放在独立的叠加场景里，
 *    在整帧（天空、水面、透明排序、泛光合成）画完后直接叠到最终画布，始终压在所有场景物体与轨迹线上；
 * 3. 当前播放帧 A → B 的位置偏差虚线（颜色自动避开 A / B 轨道配色，仅在地图可信时显示）。
 * 两条轨迹线归回放原生 ReplayVisuals 绘制，这里不再叠加第二条轨迹。
 */
import * as THREE from 'three';
import type { AppRenderer } from '../../renderer-shared/render/create-renderer.js';
import type { ReplaySceneHost } from '../visuals.js';
import { HULL_HALF_WIDTH } from '../support/constants.js';
import {
  buildPlayerHullGhost,
  disposePlayerHullGhost,
  updatePlayerHullGhost,
  type PlayerHullGhost,
} from '../../renderer-shared/scene/player-hull-ghost.js';
import {
  compareFrameAtClockTime,
  comparePosesAtClockTime,
  type CompareFrame,
  type CompareRenderPoses,
  type ReplayComparison,
} from './metrics.js';

/** 连线候选色：洋红优先，轨道配色与其接近时换用橙、亮绿或亮青。 */
const SPATIAL_CONNECTOR_CANDIDATES: readonly number[] = [0xff2ea6, 0xff7a1a, 0x9cff2e, 0x60e8ff];

const LABEL_WORLD_SIZE = 36;
const LABEL_GAP = 8;
const LABEL_CANVAS_SIZE = 256;
/** 徽章在屏幕上的直径限幅（CSS 像素）：太远仍可点击、太近不至于遮住模型。 */
const BADGE_MIN_PX = 28;
const BADGE_MAX_PX = 40;

export interface CompareBadgeAnchor {
  label: 'A' | 'B';
  x: number;
  y: number;
  radius: number;
}

export interface CompareTargetAnchor extends CompareBadgeAnchor {
  hullRect: { left: number; top: number; right: number; bottom: number } | null;
  depth: number;
}

/**
 * 命中优先级：徽章圆优先于模型碰撞体矩形；同级按相机深度（近者优先）与光标距离决胜。
 */
export function pickCompareTarget(
  anchors: readonly CompareTargetAnchor[],
  px: number,
  py: number,
): CompareTargetAnchor | null {
  let best: CompareTargetAnchor | null = null;
  let bestBadgeHit = false;
  let bestDepth = Infinity;
  let bestDist = Infinity;

  for (const a of anchors) {
    const dist = Math.hypot(px - a.x, py - a.y);
    const badgeHit = dist <= Math.max(22, a.radius + 12);
    const hullHit = a.hullRect !== null
      && px >= a.hullRect.left - 6
      && px <= a.hullRect.right + 6
      && py >= a.hullRect.top - 6
      && py <= a.hullRect.bottom + 6;
    if (!badgeHit && !hullHit) continue;
    if (
      !best
      || (badgeHit && !bestBadgeHit)
      || (badgeHit === bestBadgeHit && (a.depth < bestDepth - 1e-3 || (Math.abs(a.depth - bestDepth) <= 1e-3 && dist < bestDist)))
    ) {
      best = a;
      bestBadgeHit = badgeHit;
      bestDepth = a.depth;
      bestDist = dist;
    }
  }
  return best;
}

function connectorColorDistanceSq(a: number, b: number): number {
  const ar = (a >> 16) & 0xff;
  const ag = (a >> 8) & 0xff;
  const ab = a & 0xff;
  const br = (b >> 16) & 0xff;
  const bg = (b >> 8) & 0xff;
  const bb = b & 0xff;
  const rMean = (ar + br) / 2;
  const dr = ar - br;
  const dg = ag - bg;
  const db = ab - bb;
  return (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db;
}

/**
 * 为偏差连线挑选与 A、B 轨道色都可区分的颜色：在候选色中取「到两种轨道色的较小色差」最大者。
 * 同分保留靠前候选；默认 A 黄 / B 灰白返回洋红 #ff2ea6。面板图例色块与测试复用此纯函数。
 */
export function chooseSpatialConnectorColor(colorA: number, colorB: number): number {
  let chosen = SPATIAL_CONNECTOR_CANDIDATES[0];
  let bestScore = -1;
  for (const candidate of SPATIAL_CONNECTOR_CANDIDATES) {
    const score = Math.min(connectorColorDistanceSq(candidate, colorA), connectorColorDistanceSq(candidate, colorB));
    if (score > bestScore) {
      bestScore = score;
      chosen = candidate;
    }
  }
  return chosen;
}

function toCssColor(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, '0')}`;
}

function relativeLuminance(color: number): number {
  const linear = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear((color >> 16) & 0xff)
    + 0.7152 * linear((color >> 8) & 0xff)
    + 0.0722 * linear(color & 0xff);
}

/** 亮底（黄、白等）用深色字，暗底（紫等）用白字，保证字母在各自轨道色圆底上可读。 */
function labelInkColor(color: number): string {
  return relativeLuminance(color) < 0.179 ? '#ffffff' : '#101418';
}

function drawBadgeCanvas(ctx: CanvasRenderingContext2D, label: 'A' | 'B', color: number): void {
  const size = LABEL_CANVAS_SIZE;
  const center = size / 2;
  ctx.clearRect(0, 0, size, size);

  ctx.beginPath();
  ctx.arc(center, center, size * 0.47, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(8, 12, 16, 0.9)';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(center, center, size * 0.395, 0, Math.PI * 2);
  ctx.fillStyle = toCssColor(color);
  ctx.fill();
  ctx.lineWidth = size * 0.02;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.stroke();

  ctx.fillStyle = labelInkColor(color);
  ctx.font = `bold ${Math.round(size * 0.52)}px "Segoe UI", "Helvetica Neue", Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const metrics = ctx.measureText(label);
  const ascent = metrics.actualBoundingBoxAscent;
  const descent = metrics.actualBoundingBoxDescent;
  if (Number.isFinite(ascent) && Number.isFinite(descent)) {
    ctx.fillText(label, center, center + (ascent - descent) / 2);
  } else {
    ctx.textBaseline = 'middle';
    ctx.fillText(label, center, center + size * 0.02);
  }
}

const FALLBACK_GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
} as const;

/** 无 DOM 的测试环境用像素字体画同一枚徽章；浏览器走 Canvas 的字体渲染。 */
function buildFallbackBadgeTexture(label: 'A' | 'B', color: number): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size * 0.47;
  const innerRadius = size * 0.395;
  const rows = FALLBACK_GLYPHS[label];
  const cell = 4;
  const glyphLeft = Math.round((size - rows[0].length * cell) / 2);
  const glyphTop = Math.round((size - rows.length * cell) / 2);
  const ink = relativeLuminance(color) < 0.179 ? [255, 255, 255] : [16, 20, 24];
  const r = (color >> 16) & 0xff;
  const g = (color >> 8) & 0xff;
  const b = color & 0xff;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x - center, y - center);
      if (distance > radius) continue;
      const px = (y * size + x) * 4;
      // DataTexture 的第 0 行在纹理底部，字模按图像顶部的行号取，避免上下颠倒。
      const top = size - 1 - y;
      const col = Math.floor((x - glyphLeft) / cell);
      const row = Math.floor((top - glyphTop) / cell);
      const glyphOn = col >= 0 && col < rows[0].length && row >= 0 && row < rows.length && rows[row][col] === '1';
      if (distance <= innerRadius && glyphOn) {
        data[px] = ink[0];
        data[px + 1] = ink[1];
        data[px + 2] = ink[2];
        data[px + 3] = 255;
      } else if (distance <= innerRadius) {
        data[px] = r;
        data[px + 1] = g;
        data[px + 2] = b;
        data[px + 3] = 255;
      } else {
        data[px] = 8;
        data[px + 1] = 12;
        data[px + 2] = 16;
        data[px + 3] = 230;
      }
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function buildBadgeTexture(label: 'A' | 'B', color: number): THREE.Texture {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = LABEL_CANVAS_SIZE;
    canvas.height = LABEL_CANVAS_SIZE;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      drawBadgeCanvas(ctx, label, color);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      return texture;
    }
  }
  return buildFallbackBadgeTexture(label, color);
}

function buildCompareLabel(label: 'A' | 'B', color: number): THREE.Sprite {
  const material = new THREE.SpriteMaterial({
    map: buildBadgeTexture(label, color),
    transparent: true,
    depthTest: false,
    depthWrite: false,
    sizeAttenuation: true,
    fog: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.name = `compare-label-${label}`;
  sprite.scale.set(LABEL_WORLD_SIZE, LABEL_WORLD_SIZE, 1);
  sprite.frustumCulled = false;
  sprite.visible = false;
  return sprite;
}

/** 徽章独立于幽灵 root（不改变其子节点结构），显隐与位姿由 CompareVisuals 同步。 */
function placeCompareLabel(sprite: THREE.Sprite, pose: CompareFrame['poseA']): void {
  const baseY = pose.pos[1] + pose.hullHeight + LABEL_GAP;
  const size = sprite.scale.x > 0 ? sprite.scale.x : LABEL_WORLD_SIZE;
  sprite.userData.badgeBaseY = baseY;
  sprite.scale.set(size, size, 1);
  sprite.position.set(pose.pos[0], baseY + size / 2, pose.pos[2]);
}

function disposeCompareLabel(sprite: THREE.Sprite): void {
  sprite.material.map?.dispose();
  sprite.material.dispose();
}

export class CompareVisuals {
  private comparison: ReplayComparison | null = null;
  private enabled = true;
  private active = true;
  private modelsVisible = true;
  private visibleA = true;
  private visibleB = true;
  private spatialEnabled = true;
  private connectorLine: THREE.Line | null = null;
  private connectorPos: Float32Array | null = null;
  private ghostA: PlayerHullGhost | null = null;
  private ghostB: PlayerHullGhost | null = null;
  private labelA: THREE.Sprite | null = null;
  private labelB: THREE.Sprite | null = null;
  /** 徽章专用叠加场景：不进主场景，避免被透明排序、天空/水面通道或场景深度覆盖。 */
  private readonly overlayScene = new THREE.Scene();
  private lastClockTime = 0;
  private lastFrame: CompareFrame | null = null;
  private lastPoses: CompareRenderPoses | null = null;
  private lastAppliedPoses: CompareRenderPoses | null = null;

  constructor(private readonly scene: ReplaySceneHost) {}

  setComparison(cmp: ReplayComparison | null, colorA = 0xe6c35c, colorB = 0xe8e8e4): void {
    this.clear();
    this.comparison = cmp;
    if (!cmp || cmp.frames.length < 2) return;

    this.connectorPos = new Float32Array(6);
    const connGeo = new THREE.BufferGeometry();
    connGeo.setAttribute('position', new THREE.BufferAttribute(this.connectorPos, 3));
    const connMat = new THREE.LineDashedMaterial({
      color: chooseSpatialConnectorColor(colorA, colorB),
      dashSize: 10,
      gapSize: 7,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
    });
    this.connectorLine = new THREE.Line(connGeo, connMat);
    this.connectorLine.name = 'compare-connector';
    this.connectorLine.renderOrder = 5;
    this.connectorLine.visible = false;
    this.connectorLine.computeLineDistances();
    this.scene.add(this.connectorLine);

    this.ghostA = buildPlayerHullGhost(colorA);
    this.ghostB = buildPlayerHullGhost(colorB);
    this.ghostA.root.visible = false;
    this.ghostB.root.visible = false;
    this.scene.add(this.ghostA.root);
    this.scene.add(this.ghostB.root);

    this.labelA = buildCompareLabel('A', colorA);
    this.labelB = buildCompareLabel('B', colorB);
    this.overlayScene.add(this.labelA);
    this.overlayScene.add(this.labelB);

    this.lastPoses = null;
    this.lastAppliedPoses = null;
    this.updateCursor(this.lastClockTime);
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.applyFrame(this.lastFrame, this.lastPoses);
  }

  setActive(on: boolean): void {
    this.active = on;
    this.applyFrame(this.lastFrame, this.lastPoses);
  }

  setModelsVisible(on: boolean): void {
    this.modelsVisible = on;
    this.applyFrame(this.lastFrame, this.lastPoses);
  }

  setSideVisible(side: 'A' | 'B', on: boolean): void {
    if (side === 'A') this.visibleA = on;
    else this.visibleB = on;
    this.applyFrame(this.lastFrame, this.lastPoses);
  }

  /** 地图可信度门控：只控制偏差连线；A/B 模型与字母徽章始终随 active / 帧显示。 */
  setSpatialEnabled(on: boolean): void {
    this.spatialEnabled = on;
    this.applyFrame(this.lastFrame, this.lastPoses);
  }

  /** 更新当前帧；调用方可传入已算好的帧与连续渲染位姿，避免重复求值。 */
  updateCursor(
    clockTime: number,
    frame?: CompareFrame | null,
    poses?: CompareRenderPoses | null,
  ): void {
    this.lastClockTime = clockTime;
    if (!this.comparison) {
      this.lastFrame = null;
      this.lastPoses = null;
      return;
    }
    const f = frame !== undefined ? frame : compareFrameAtClockTime(this.comparison, clockTime);
    const p = poses !== undefined ? poses : comparePosesAtClockTime(this.comparison, clockTime);
    this.lastFrame = f;
    this.lastPoses = p;
    this.applyFrame(f, p);
  }

  /** 按当前连续位姿刷新两具模型、字母徽章与偏差连线。 */
  private applyFrame(f: CompareFrame | null, p: CompareRenderPoses | null = this.lastPoses): void {
    const poseA = p?.poseA ?? f?.poseA ?? null;
    const poseB = p?.poseB ?? f?.poseB ?? null;
    const dist3d = p?.dist3d ?? f?.dist3d ?? 0;
    const showA = this.active && this.modelsVisible && this.visibleA && poseA !== null;
    const showB = this.active && this.modelsVisible && this.visibleB && poseB !== null;
    if (this.ghostA) this.ghostA.root.visible = showA;
    if (this.ghostB) this.ghostB.root.visible = showB;
    if (this.labelA) this.labelA.visible = showA;
    if (this.labelB) this.labelB.visible = showB;

    if (poseA && poseB && (p === null || this.lastAppliedPoses !== p)) {
      if (this.ghostA) {
        updatePlayerHullGhost(this.ghostA, {
          pos: poseA.pos,
          yawDeg: poseA.yawDeg,
          pitchDeg: poseA.pitchDeg,
          hullHeight: poseA.hullHeight,
          eyeHeight: poseA.eyeHeight,
          standTopExt: poseA.standTopExt,
          standBottomExt: poseA.standBottomExt,
        });
      }
      if (this.ghostB) {
        updatePlayerHullGhost(this.ghostB, {
          pos: poseB.pos,
          yawDeg: poseB.yawDeg,
          pitchDeg: poseB.pitchDeg,
          hullHeight: poseB.hullHeight,
          eyeHeight: poseB.eyeHeight,
          standTopExt: poseB.standTopExt,
          standBottomExt: poseB.standBottomExt,
        });
      }
      if (this.labelA) placeCompareLabel(this.labelA, poseA);
      if (this.labelB) placeCompareLabel(this.labelB, poseB);
      if (this.connectorLine && this.connectorPos) {
        this.connectorPos[0] = poseA.pos[0];
        this.connectorPos[1] = poseA.pos[1] + 2;
        this.connectorPos[2] = poseA.pos[2];
        this.connectorPos[3] = poseB.pos[0];
        this.connectorPos[4] = poseB.pos[1] + 2;
        this.connectorPos[5] = poseB.pos[2];
        (this.connectorLine.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
        // 虚线按 lineDistance 切段，端点移动后必须与 position 一起刷新。
        this.connectorLine.computeLineDistances();
        this.connectorLine.geometry.computeBoundingSphere();
      }
      this.lastAppliedPoses = p;
    }

    if (this.connectorLine) {
      this.connectorLine.visible =
        this.enabled && this.active && this.spatialEnabled && this.visibleA && this.visibleB && poseA !== null && dist3d >= 1;
    }
  }

  /**
   * 在 RenderSession 完成整帧后把 A / B 徽章直接叠到最终画布。
   * 不改主场景的透明排序、不经过天空/反射/泛光通道；无可见徽章时不发出额外的渲染提交。
   */
  renderOverlay(renderer: AppRenderer, camera: THREE.PerspectiveCamera): void {
    const visibleA = this.labelA?.visible === true;
    const visibleB = this.labelB?.visible === true;
    if (!visibleA && !visibleB) return;
    this.frameBadges(camera, renderer.domElement.clientHeight || 0);
    const prevAutoClear = renderer.autoClear;
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(null);
    renderer.autoClear = false;
    renderer.render(this.overlayScene, camera);
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
  }

  /** 按镜头距离把徽章屏幕直径限制在 28–40px；徽章底部仍贴着模型头顶，位置不随缩放漂移。 */
  private frameBadges(camera: THREE.PerspectiveCamera, viewportHeight: number): void {
    if (!(viewportHeight > 0)) return;
    camera.updateMatrixWorld();
    const perspective = camera.projectionMatrix.elements[5];
    if (!(perspective > 0)) return;
    const v = new THREE.Vector3();
    for (const sprite of [this.labelA, this.labelB]) {
      if (!sprite || !sprite.visible) continue;
      const baseY = typeof sprite.userData.badgeBaseY === 'number'
        ? sprite.userData.badgeBaseY
        : sprite.position.y - sprite.scale.y / 2;
      v.set(sprite.position.x, baseY, sprite.position.z).applyMatrix4(camera.matrixWorldInverse);
      const z = -v.z;
      let worldSize = sprite.scale.x > 0 ? sprite.scale.x : LABEL_WORLD_SIZE;
      if (z > 1e-4) {
        const pxPerWorldAtUnit = perspective * (viewportHeight / 2) / z;
        if (pxPerWorldAtUnit > 0 && Number.isFinite(pxPerWorldAtUnit)) {
          const basePx = LABEL_WORLD_SIZE * pxPerWorldAtUnit;
          const desiredPx = Math.max(BADGE_MIN_PX, Math.min(BADGE_MAX_PX, basePx));
          if (Number.isFinite(desiredPx)) worldSize = desiredPx / pxPerWorldAtUnit;
        }
      }
      if (!Number.isFinite(worldSize) || worldSize <= 0) worldSize = LABEL_WORLD_SIZE;
      sprite.scale.set(worldSize, worldSize, 1);
      sprite.position.y = baseY + worldSize / 2;
    }
  }

  /** 把可见徽章的世界坐标投到画布客户区（CSS 像素），供悬停命中与卡片定位复用。 */
  badgeAnchors(canvas: HTMLCanvasElement, rect: DOMRect = canvas.getBoundingClientRect()): CompareBadgeAnchor[] {
    const anchors: CompareBadgeAnchor[] = [];
    if (rect.width <= 0 || rect.height <= 0) return anchors;
    const camera = this.scene.camera;
    camera.updateMatrixWorld();
    const perspective = camera.projectionMatrix.elements[5];
    const v = new THREE.Vector3();
    for (const [label, sprite] of [['A', this.labelA], ['B', this.labelB]] as const) {
      if (!sprite || !sprite.visible) continue;
      v.copy(sprite.position).applyMatrix4(camera.matrixWorldInverse);
      const z = v.z;
      if (z >= -1e-4) continue;
      v.applyMatrix4(camera.projectionMatrix);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) continue;
      const worldSize = sprite.scale.x > 0 ? sprite.scale.x : LABEL_WORLD_SIZE;
      const radius = (worldSize * 0.47 * perspective * (rect.height / 2)) / -z;
      if (!(radius > 0)) continue;
      anchors.push({
        label,
        x: rect.left + (v.x * 0.5 + 0.5) * rect.width,
        y: rect.top + (0.5 - v.y * 0.5) * rect.height,
        radius,
      });
    }
    return anchors;
  }

  /** 同时投影 A/B 状态模型碰撞体矩形与头顶徽章，供鼠标悬停、点击固定与锁定准星瞄准共用。 */
  targetAnchors(canvas: HTMLCanvasElement, rect: DOMRect = canvas.getBoundingClientRect()): CompareTargetAnchor[] {
    const anchors: CompareTargetAnchor[] = [];
    const poseA = this.lastPoses?.poseA ?? this.lastFrame?.poseA;
    const poseB = this.lastPoses?.poseB ?? this.lastFrame?.poseB;
    if (!poseA || !poseB || rect.width <= 0 || rect.height <= 0) return anchors;
    const camera = this.scene.camera;
    camera.updateMatrixWorld();
    const perspective = camera.projectionMatrix.elements[5];
    const v = new THREE.Vector3();

    const entries = [
      ['A', this.labelA, this.ghostA, poseA],
      ['B', this.labelB, this.ghostB, poseB],
    ] as const;

    for (const [label, sprite, ghost, pose] of entries) {
      if (!ghost || !ghost.root.visible) continue;
      const h = Math.max(pose.hullHeight, 16);
      const minX = pose.pos[0] - HULL_HALF_WIDTH;
      const maxX = pose.pos[0] + HULL_HALF_WIDTH;
      const minY = pose.pos[1];
      const maxY = pose.pos[1] + h;
      const minZ = pose.pos[2] - HULL_HALF_WIDTH;
      const maxZ = pose.pos[2] + HULL_HALF_WIDTH;

      let left = Infinity;
      let top = Infinity;
      let right = -Infinity;
      let bottom = -Infinity;
      let cornerHits = 0;
      for (const cx of [minX, maxX]) {
        for (const cy of [minY, maxY]) {
          for (const cz of [minZ, maxZ]) {
            v.set(cx, cy, cz).applyMatrix4(camera.matrixWorldInverse);
            if (v.z >= -1e-4) continue;
            v.applyMatrix4(camera.projectionMatrix);
            if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) continue;
            const sx = rect.left + (v.x * 0.5 + 0.5) * rect.width;
            const sy = rect.top + (0.5 - v.y * 0.5) * rect.height;
            if (sx < left) left = sx;
            if (sx > right) right = sx;
            if (sy < top) top = sy;
            if (sy > bottom) bottom = sy;
            cornerHits++;
          }
        }
      }
      const hullRect = cornerHits >= 2 ? { left, top, right, bottom } : null;

      v.set(pose.pos[0], pose.pos[1] + h * 0.5, pose.pos[2]).applyMatrix4(camera.matrixWorldInverse);
      const depth = v.z < -1e-4 ? -v.z : Infinity;

      let bx = hullRect ? (hullRect.left + hullRect.right) * 0.5 : NaN;
      let by = hullRect ? hullRect.top : NaN;
      let radius = 12;
      if (sprite && sprite.visible) {
        v.copy(sprite.position).applyMatrix4(camera.matrixWorldInverse);
        if (v.z < -1e-4) {
          const z = v.z;
          v.applyMatrix4(camera.projectionMatrix);
          if (Number.isFinite(v.x) && Number.isFinite(v.y)) {
            const worldSize = sprite.scale.x > 0 ? sprite.scale.x : LABEL_WORLD_SIZE;
            const r = (worldSize * 0.47 * perspective * (rect.height / 2)) / -z;
            if (r > 0) {
              bx = rect.left + (v.x * 0.5 + 0.5) * rect.width;
              by = rect.top + (0.5 - v.y * 0.5) * rect.height;
              radius = r;
            }
          }
        }
      }
      if (!Number.isFinite(bx) || !Number.isFinite(by)) continue;
      anchors.push({ label, x: bx, y: by, radius, hullRect, depth });
    }
    return anchors;
  }

  clear(): void {
    if (this.connectorLine) {
      this.scene.remove(this.connectorLine);
      this.connectorLine.geometry.dispose();
      (this.connectorLine.material as THREE.Material).dispose();
      this.connectorLine = null;
    }
    this.connectorPos = null;
    if (this.ghostA) {
      this.scene.remove(this.ghostA.root);
      disposePlayerHullGhost(this.ghostA);
      this.ghostA = null;
    }
    if (this.ghostB) {
      this.scene.remove(this.ghostB.root);
      disposePlayerHullGhost(this.ghostB);
      this.ghostB = null;
    }
    if (this.labelA) {
      this.overlayScene.remove(this.labelA);
      disposeCompareLabel(this.labelA);
      this.labelA = null;
    }
    if (this.labelB) {
      this.overlayScene.remove(this.labelB);
      disposeCompareLabel(this.labelB);
      this.labelB = null;
    }
    this.comparison = null;
    this.lastFrame = null;
    this.lastPoses = null;
    this.lastAppliedPoses = null;
  }

  dispose(): void {
    this.clear();
  }
}
