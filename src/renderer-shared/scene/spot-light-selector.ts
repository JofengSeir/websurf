/** spot / dlight 的 Top-N 筛选器：每帧按相机距离选最近的 SPOT_TOP_N 盏 spot 与 DLIGHT_TOP_N 个 dlight，写入 lightmap uniform。 */
import * as THREE from 'three';
import {
  setDLights,
  setSpotLights,
  type DLightInput,
  type SpotLightInput,
} from '../shader/lightmap-shader.js';

const SPOT_TOP_N = 8;
const DLIGHT_TOP_N = 8;

/** 零分配 scratch。 */
export class SpotLightSelector {
  private readonly spotTopIdx = new Int32Array(SPOT_TOP_N);
  private readonly spotTopDist = new Float64Array(SPOT_TOP_N);
  private readonly spotOutSlots: SpotLightInput[] = Array.from({ length: SPOT_TOP_N }, () => ({
    position: [0, 0, 0],
    direction: [0, 0, 0],
    color: [0, 0, 0],
    intensity: 0,
    range: 0,
    cosOuter: 0,
    cosInner: 0,
  }));
  private readonly spotOutList: SpotLightInput[] = [];
  /** spot 圆锥角的 `Math.cos` 缓存：`spots` 数组在载图、开关和克隆时由 `spot-beams.ts` 重建，锥角不逐帧变化，按「数组身份 + 长度」失效即可。 */
  private spotCosRef: unknown = null;
  private spotCosCount = -1;
  private spotCosOuter = new Float64Array(0);
  private spotCosInner = new Float64Array(0);
  private readonly dlightTopIdx = new Int32Array(DLIGHT_TOP_N);
  private readonly dlightTopDist = new Float64Array(DLIGHT_TOP_N);
  private readonly dlightOutSlots: DLightInput[] = Array.from({ length: DLIGHT_TOP_N }, () => ({
    position: [0, 0, 0],
    color: [0, 0, 0],
    range: 0,
  }));
  private readonly dlightOutList: DLightInput[] = [];
  private readonly combinedDlights: DLightInput[] = [];

  /** 换图时清空缓存与全局 uniform，避免上一张图的光源引用跨图残留。 */
  reset(): void {
    this.spotCosRef = null;
    this.spotCosCount = -1;
    this.spotOutList.length = 0;
    this.dlightOutList.length = 0;
    this.combinedDlights.length = 0;
    setSpotLights(this.spotOutList);
    setDLights(this.dlightOutList);
  }

  /** 每帧调用：选最近 8 盏 spot 与最近 8 个 dlight（含 `point_spotlight` 命中光斑 + `light_dynamic`）并写入 lightmap uniform。 */
  update(
    beams: THREE.Object3D | null,
    camera: THREE.PerspectiveCamera,
    extraDlights?: readonly DLightInput[] | null,
  ): void {
    const cam = camera.position;
    const spots = beams?.userData.spots as
      | {
          position: [number, number, number];
          direction: [number, number, number];
          color: [number, number, number];
          intensity: number;
          range: number;
          innerConeAngle: number;
          outerConeAngle: number;
        }[]
      | undefined;
    if (!spots || spots.length === 0) {
      this.spotOutList.length = 0;
      setSpotLights(this.spotOutList);
      this.updateDlights(beams, cam, extraDlights);
      return;
    }
    const len = spots.length;
    if (this.spotCosRef !== spots || this.spotCosCount !== len) {
      if (this.spotCosOuter.length !== len) {
        this.spotCosOuter = new Float64Array(len);
        this.spotCosInner = new Float64Array(len);
      }
      for (let i = 0; i < len; i++) {
        this.spotCosOuter[i] = Math.cos(spots[i].outerConeAngle);
        this.spotCosInner[i] = Math.cos(spots[i].innerConeAngle);
      }
      this.spotCosRef = spots;
      this.spotCosCount = len;
    }
    const topIdx = this.spotTopIdx;
    const topDist = this.spotTopDist;
    // 单趟 O(N) 选最近 SPOT_TOP_N 盏：插入位置在「所有距离相同者之后」，因此同距离时
    // 下标小的仍在前（稳定升序取前 8 盏的同序结果）。
    let count = 0;
    for (let i = 0; i < len; i++) {
      const s = spots[i];
      const dx = s.position[0] - cam.x;
      const dy = s.position[1] - cam.y;
      const dz = s.position[2] - cam.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (count < SPOT_TOP_N) {
        let pos = count;
        while (pos > 0 && topDist[pos - 1] > d2) pos--;
        for (let j = count; j > pos; j--) {
          topDist[j] = topDist[j - 1];
          topIdx[j] = topIdx[j - 1];
        }
        topDist[pos] = d2;
        topIdx[pos] = i;
        count++;
      } else if (d2 < topDist[SPOT_TOP_N - 1]) {
        // 并列第 8 远时保留先出现的下标，不替换。
        let pos = SPOT_TOP_N - 1;
        while (pos > 0 && topDist[pos - 1] > d2) pos--;
        for (let j = SPOT_TOP_N - 1; j > pos; j--) {
          topDist[j] = topDist[j - 1];
          topIdx[j] = topIdx[j - 1];
        }
        topDist[pos] = d2;
        topIdx[pos] = i;
      }
    }
    const out = this.spotOutList;
    for (let j = 0; j < count; j++) {
      const oi = topIdx[j];
      const s = spots[oi];
      const slot = this.spotOutSlots[j];
      slot.position = s.position;
      slot.direction = s.direction;
      slot.color = s.color;
      slot.intensity = s.intensity;
      slot.range = s.range;
      slot.cosOuter = this.spotCosOuter[oi];
      slot.cosInner = this.spotCosInner[oi];
      out[j] = slot;
    }
    out.length = count;
    setSpotLights(out);
    this.updateDlights(beams, cam, extraDlights);
  }

  private updateDlights(
    beams: THREE.Object3D | null,
    cam: THREE.Vector3,
    extraDlights?: readonly DLightInput[] | null,
  ): void {
    const beamDlights = beams?.userData.dlights as
      | { position: [number, number, number]; color: [number, number, number]; range: number }[]
      | undefined;
    const combined = this.combinedDlights;
    combined.length = 0;
    if (beamDlights) {
      for (let i = 0; i < beamDlights.length; i++) combined.push(beamDlights[i]);
    }
    if (extraDlights) {
      for (let i = 0; i < extraDlights.length; i++) combined.push(extraDlights[i]);
    }
    const dLen = combined.length;
    if (dLen === 0) {
      this.dlightOutList.length = 0;
      setDLights(this.dlightOutList);
      return;
    }
    const dTopIdx = this.dlightTopIdx;
    const dTopDist = this.dlightTopDist;
    let dCount = 0;
    for (let i = 0; i < dLen; i++) {
      const d = combined[i];
      const dx = d.position[0] - cam.x;
      const dy = d.position[1] - cam.y;
      const dz = d.position[2] - cam.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (dCount < DLIGHT_TOP_N) {
        let pos = dCount;
        while (pos > 0 && dTopDist[pos - 1] > d2) pos--;
        for (let j = dCount; j > pos; j--) {
          dTopDist[j] = dTopDist[j - 1];
          dTopIdx[j] = dTopIdx[j - 1];
        }
        dTopDist[pos] = d2;
        dTopIdx[pos] = i;
        dCount++;
      } else if (d2 < dTopDist[DLIGHT_TOP_N - 1]) {
        let pos = DLIGHT_TOP_N - 1;
        while (pos > 0 && dTopDist[pos - 1] > d2) pos--;
        for (let j = DLIGHT_TOP_N - 1; j > pos; j--) {
          dTopDist[j] = dTopDist[j - 1];
          dTopIdx[j] = dTopIdx[j - 1];
        }
        dTopDist[pos] = d2;
        dTopIdx[pos] = i;
      }
    }
    const outD = this.dlightOutList;
    for (let j = 0; j < dCount; j++) {
      const d = combined[dTopIdx[j]];
      const slot = this.dlightOutSlots[j];
      slot.position = d.position;
      slot.color = d.color;
      slot.range = d.range;
      outD[j] = slot;
    }
    outD.length = dCount;
    setDLights(outD);
  }
}
