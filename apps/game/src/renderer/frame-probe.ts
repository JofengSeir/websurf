/**
 * `apps/game` 出帧探针（验证仪器）：从 `renderer-main.ts` 外置的 `installFrameProbe()`。
 *
 * 只往 `globalThis` 挂诊断对象（`__vbspFrameProbe` / `__vbspPose` / `__vbspTextureQuality` /
 * `__vbspSpeedCap`），不参与渲染逻辑；宿主（`RendererMain`）通过 `FrameProbeHost` 提供读数与
 * 冻结/推进原语，本文件不持有 `RendererMain` 实例，也不访问它的私有字段。
 */
import * as THREE from 'three';
import {
  installPoseEntry,
  cameraPoseOf,
  feetFromCameraPose,
} from '../../../../src/renderer-shared/camera/pose-entry.js';

const DEG2RAD = Math.PI / 180;

/** 探针需要的物理句柄（`PhysWorld` 的最小读点；避免本文件耦合 wasm 包类型）。 */
export interface FrameProbePhys {
  respawn(): void;
  state(): { posX: number; posY: number; posZ: number; yaw: number; eyeHeight: number };
  tick(dt: number, fwd: number, side: number, up: number): void;
}

/** 冻结位姿（与 `RendererMain.holdPoint` 同形，由宿主原样写入该字段）。 */
export interface FrameProbeHoldPoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  onGround: boolean;
}

/** 宿主提供给探针的原语（`RendererMain` 用闭包把私有字段/方法接出来）。 */
export interface FrameProbeHost {
  /** 物理、场景与相机是否都已就绪（worker 模式下 scene 允许为空）。 */
  isReady(): boolean;
  /** 当前是否 Render Worker 出帧（worker 模式不要求主线程场景）。 */
  isRenderWorkerMode(): boolean;
  phys(): FrameProbePhys | null;
  gameplay(): { update(dt: number): void } | null;
  scene(): THREE.Scene | null;
  camera(): THREE.PerspectiveCamera | null;
  respawn(): void;
  setHoldPoint(point: FrameProbeHoldPoint | null): void;
  feedInput(dx: number, dy: number, mask: number): void;
  applyTextureQuality(quality: 'original' | 'mini'): Promise<void>;
  speedCapApplied(): number | null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 安装 `globalThis.__vbspFrameProbe`：给外部自动化脚本提供「确定性相机位姿」与「lightmap 运行时
 * 状态」的读取口。
 *
 * 用途：A/B 出帧对比要求同一相机位姿可复现。相机在 `tick` 里被钉在主线程物理状态上，只靠 spawn
 * 默认朝向时视野里大量是天空与远景，地图表面占比不可控。本探针用 `setHoldPoint`（生产路径里的
 * 「按住 C 读点」机制：`tick` 每帧把物理写回该位姿）把相机确定性地锁住。
 *
 * 生产路径零影响：只有显式调用 `applyPose` 才会冻结；正常游玩不触发。
 */
export function installGameFrameProbe(host: FrameProbeHost): void {
  const probe = {
    /** 物理、场景与相机是否都已就绪（脚本据此判断探针可用时机）。 */
    get ready(): boolean {
      return host.isReady();
    },
    /**
     * 预测物理世界句柄（验证仪器）：给行为回放脚本直接读写 `set_state` /
     * `set_teleport_player_name` / `tick` 的能力，用于隔离「引擎行为」与「实体→权威转发链路」。
     * 与 debug 端的 `__wsInput.renderer().predPhys` 同口径；不参与生产逻辑。
     */
    get phys(): unknown {
      return host.phys();
    },
    /**
     * 确定性推进世界若干固定步（验证仪器）：物理 tick + 实体/宿主副作用（`gameplay.update`）。
     * 用于隔离「实体层驱动物理」的行为（加速板/跳跃增幅区/传送门控），不依赖 rAF 与真实输入。
     * 不参与生产逻辑。
     */
    stepWorld(frames: number, dt: number): boolean {
      const phys = host.phys();
      const gameplay = host.gameplay();
      if (!phys || !gameplay) return false;
      const n = Math.max(0, Math.min(100000, Math.floor(frames)));
      const step = Number.isFinite(dt) && dt > 0 ? dt : 1 / 64;
      for (let i = 0; i < n; i++) {
        phys.tick(step, 0, 0, 0);
        gameplay.update(step);
      }
      return true;
    },
    /** 当前相机的世界位姿（截图可复现性的直接证据；角度已从弧度换回度）。 */
    cameraPose(): {
      pos: [number, number, number];
      yawDeg: number;
      pitchDeg: number;
      fov: number;
      near: number;
      far: number;
    } | null {
      const cam = host.camera();
      if (!cam) return null;
      return {
        pos: [cam.position.x, cam.position.y, cam.position.z],
        yawDeg: +(cam.rotation.y / DEG2RAD).toFixed(4),
        pitchDeg: +(cam.rotation.x / DEG2RAD).toFixed(4),
        fov: cam.fov,
        near: cam.near,
        far: cam.far,
      };
    },
    /** lightmap 施加结果的运行时快照（材质级统计，不做日志推断）。 */
    lightmapState(): {
      meshes: number;
      withLightMapSlot: number;
      withUv2: number;
      uv1Only: number;
      uv2Only: number;
      bothUv: number;
      neitherUv: number;
      hasLightmapTrue: number;
      hasLightmapFalse: number;
      hasLightmapMissing: number;
      atlasName: string | null;
      atlasSize: [number, number] | null;
      lightMapChannels: number[];
      injectedMaterials: number;
      atlasSizeUniformBound: number;
    } | null {
      const scene = host.scene();
      if (!scene) return null;
      let meshes = 0;
      let withLightMapSlot = 0;
      let withUv2 = 0;
      let injectedMaterials = 0;
      let atlasSizeUniformBound = 0;
      let atlasName: string | null = null;
      let atlasSize: [number, number] | null = null;
      const lightMapChannels: number[] = [];
      let uv1Only = 0;
      let uv2Only = 0;
      let bothUv = 0;
      let neitherUv = 0;
      let hasLightmapFalse = 0;
      let hasLightmapTrue = 0;
      let hasLightmapMissing = 0;
      scene.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (!m.isMesh) return;
        meshes++;
        const g1 = !!m.geometry?.getAttribute('uv1');
        const g2 = !!m.geometry?.getAttribute('uv2');
        if (g2) withUv2++;
        if (g1 && g2) bothUv++;
        else if (g1) uv1Only++;
        else if (g2) uv2Only++;
        else neitherUv++;
        // 与 applyLightmapToMeshes 同口径：primitive 的 extras 落在 geometry.userData
        // （GLTFLoader 的 assignExtrasToUserData 写进 geometry），故 geometry 优先于 mesh
        const hlGeom = (m.geometry?.userData as { hasLightmap?: unknown } | undefined)?.hasLightmap;
        const hlMesh = (m.userData as { hasLightmap?: unknown }).hasLightmap;
        const hl = hlGeom !== undefined ? hlGeom : hlMesh;
        if (hl === false) hasLightmapFalse++;
        else if (hl === true) hasLightmapTrue++;
        else hasLightmapMissing++;
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
          if (!mat) continue;
          const lm = (mat as unknown as { lightMap?: THREE.Texture | null }).lightMap;
          if (!lm) continue;
          withLightMapSlot++;
          const ch = (lm as unknown as { channel?: number }).channel;
          if (typeof ch === 'number' && !lightMapChannels.includes(ch)) lightMapChannels.push(ch);
          if (!atlasName) {
            atlasName = lm.name ?? null;
            const img = lm.image as { width?: number; height?: number } | undefined;
            if (img?.width && img?.height) atlasSize = [img.width, img.height];
          }
          // 注入标记：injectLightmapShader 在 onBeforeCompile 里留下的痕迹
          if ((mat as unknown as { __vbspLightmapInjected?: boolean }).__vbspLightmapInjected) {
            injectedMaterials++;
          }
          if (
            (mat as unknown as { __vbspLightmapUniformBound?: boolean }).__vbspLightmapUniformBound
          ) {
            atlasSizeUniformBound++;
          }
        }
      });
      return {
        meshes,
        withLightMapSlot,
        withUv2,
        uv1Only,
        uv2Only,
        bothUv,
        neitherUv,
        hasLightmapTrue,
        hasLightmapFalse,
        hasLightmapMissing,
        atlasName,
        atlasSize,
        lightMapChannels,
        injectedMaterials,
        atlasSizeUniformBound,
      };
    },
    /**
     * 直读前 3 个 ambient 注入材质的 cube 值（mesh 或父节点 userData）与注入记录。
     * 「cube 取值是否真的影响画面」这类定位用的仪器。
     */
    ambientProbe(): unknown {
      const scene = host.scene();
      if (!scene) return { count: 0, samples: [], note: 'no scene' };
      const found: unknown[] = [];
      const seen = new Set<THREE.Material>();
      scene.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (!m.isMesh || found.length >= 3) return;
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
          if (seen.has(mat)) continue;
          const inject = (
            mat as unknown as { __vbspAmbientInject?: unknown }
          ).__vbspAmbientInject;
          if (!inject) continue;
          seen.add(mat);
          const own = (m.userData as { ambientCube?: number[] }).ambientCube ?? [];
          const parent = (m.parent?.userData as { ambientCube?: number[] }).ambientCube ?? [];
          const cube = own.length ? own : parent;
          found.push({
            cubeHead: cube.slice(0, 6).map((v) => +(+v).toFixed(6)),
            ownLen: own.length,
            parentLen: parent.length,
            inject,
          });
          break;
        }
      });
      return { count: found.length, samples: found };
    },
    /**
     * 应用确定性位姿并冻结物理（冻结机制见 `FrameProbeHost.setHoldPoint`）。
     * `spawn`：回出生点并保持出生朝向；
     * `surface`：回出生点后把 pitch 压到 -35°（俯视地表，能直接看出 lightmap 是否参与画面），
     * 再用 `setHoldPoint` 冻结；其余取值返回失败原因。
     */
    async applyPose(
      preset: string,
    ): Promise<{ ok: boolean; why?: string; preset?: string; pose?: unknown }> {
      const phys = host.phys();
      if (!phys || !host.scene()) return { ok: false, why: '场景/物理未就绪' };
      if (preset === 'spawn') {
        host.setHoldPoint(null);
        host.respawn();
        await sleep(400);
        return { ok: true, preset, pose: probe.cameraPose() };
      }
      if (preset !== 'surface') return { ok: false, why: `未知位姿预设：${preset}` };

      // 先回出生点，再把 pitch 压到 -35°（俯视地表）
      host.setHoldPoint(null);
      host.respawn();
      await sleep(400);
      const st = phys.state();
      const PITCH_DEG = -35;
      const freeze: FrameProbeHoldPoint = {
        x: st.posX,
        y: st.posY,
        z: st.posZ,
        yaw: st.yaw,
        pitch: PITCH_DEG,
        onGround: true,
      };
      // setHoldPoint 是生产路径里的机制（按住 C 读点）：tick 每帧覆盖位姿并把速度归零 ⇒
      // 相机被确定性地锁在该位姿
      host.setHoldPoint(freeze);
      await sleep(600);
      return { ok: true, preset, pose: probe.cameraPose() };
    },
    /** 解除冻结（脚本收尾用）。 */
    release(): void {
      host.setHoldPoint(null);
    },

    /**
     * 「假亮」判别器：把所有 lightMap 纹理的 image 换成同色常量图。
     *
     * 用途：若画面亮度随之变得均匀（方差塌缩）⇒ 明暗来自 lightmap 采样；若画面几乎不变 ⇒ 明暗来自
     * 贴图与几何，lightmap 未真正参与。纯验证手段，不参与生产逻辑。
     */
    replaceAtlasWithConstant(r: number, g: number, b: number): { replaced: number } {
      const scene = host.scene();
      if (!scene) return { replaced: 0 };
      let replaced = 0;
      const seen = new Set<THREE.Texture>();
      scene.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (!m.isMesh) return;
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
          if (!mat) continue;
          const lm = (mat as unknown as { lightMap?: THREE.Texture | null }).lightMap;
          if (!lm || seen.has(lm)) continue;
          seen.add(lm);
          const w = (lm.image as { width?: number } | undefined)?.width ?? 4;
          const h = (lm.image as { height?: number } | undefined)?.height ?? 4;
          const buf = new Uint8Array(w * h * 4);
          for (let i = 0; i < w * h; i++) {
            buf[i * 4] = r;
            buf[i * 4 + 1] = g;
            buf[i * 4 + 2] = b;
            buf[i * 4 + 3] = 128; // α=128：解码端 exp = 128*255/255−128 = 0 ⇒ 亮度倍数 2^0 = 1
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            const img = ctx.createImageData(w, h);
            img.data.set(buf);
            ctx.putImageData(img, 0, 0);
          }
          lm.dispose();
          lm.image = canvas;
          lm.needsUpdate = true;
          replaced++;
        }
      });
      return { replaced };
    },
    /** 外部自动化脚本：注入一帧输入（与真实键鼠同一条 `feedInput` 通道），
     *  用于量「移动/转视角时」的帧率（静止帧率会掩盖逐帧重排、上传、剔除开销）。 */
    drive(dx: number, dy: number, mask = 0): void {
      host.feedInput(dx, dy, mask);
    },
  };
  (globalThis as unknown as { __vbspFrameProbe?: unknown }).__vbspFrameProbe = probe;
  installPoseEntry(
    {
      applyPose: (p) => {
        host.setHoldPoint({
          x: p.pos[0],
          y: feetFromCameraPose(p)[1],
          z: p.pos[2],
          yaw: p.yawDeg,
          pitch: p.pitchDeg,
          onGround: true,
        });
      },
      readPose: () => cameraPoseOf(host.camera()),
      releasePose: () => {
        host.setHoldPoint(null);
      },
    },
    'game',
  );
  (globalThis as unknown as {
    __vbspTextureQuality?: (q: 'original' | 'mini') => Promise<void>;
  }).__vbspTextureQuality = (q) => host.applyTextureQuality(q);
  (globalThis as unknown as { __vbspSpeedCap?: () => number | null }).__vbspSpeedCap = () =>
    host.speedCapApplied();
}
