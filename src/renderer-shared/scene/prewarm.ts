/** 载图期「整帧预热」流水线。 */
import * as THREE from 'three';
import { prewarmWaterV2, renderWaterFramePasses } from '../shader/water.js';
import type { NearPlaneController } from '../camera/near-plane.js';
import type { VisibilityController } from './visibility-controller.js';
import type { FrameBudgetController } from './frame-budget.js';
import type { RenderFrameContext } from './render-context.js';

/** 预热需要的会话能力子集（结构类型，`RenderSession` 直接满足）。 */
export interface PrewarmHost {
  readonly app: string;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  /** 当前图根（会话里是私有字段，走访问器以免结构类型撞私有成员）。 */
  getRoot(): THREE.Object3D | null;
  /** PVS 覆盖开关（同上：私有字段 + 需要写回）。 */
  getPvsOverride(): boolean | null;
  setPvsOverride(v: boolean | null): void;
  /** 自动视距开关（同上）。 */
  getPvsAutoCull(): boolean | null;
  setPvsAutoCull(v: boolean | null): void;
  readonly nearPlane: NearPlaneController;
  readonly visibility: VisibilityController;
  readonly frameCtx: RenderFrameContext;
  readonly budget: FrameBudgetController;
  updateVisibility(): unknown;
  frame(opts?: { updateVisibility?: boolean; updateNearPlane?: boolean }): unknown;
}

/** 载图期「整帧预热」：临时放开可见性/视锥剔除/PVS/视距，让整张图在真实 pass 下画一遍，把 主遍 / 水面折射 / 水面镜像 / 天空 / 泛光 各形态的 program 都编译并链接好。 */
export function runPrewarmPasses(h: PrewarmHost): void {
    const g = globalThis as {
      __vbspPrewarmPasses?: unknown;
      __vbspPrewarmPassesEnabled?: boolean;
    };
    if (g.__vbspPrewarmPassesEnabled === false) return;
    // 预热是「载图后的假帧」：再清一次采样窗口（async 载图期间旧图末尾的帧可能已经采过），
    // 防止预热帧与载图长帧污染新图的预算评估（审查 P1-3）。
    h.budget.reset();
    // 临时放开「不可见 / 视锥剔除」，让整帧 pass 覆盖到全部对象；结束后按逆序还原。
    const restore: Array<() => void> = [];
    h.scene.traverse((obj) => {
      if ((obj as THREE.Object3D & { isLight?: boolean }).isLight === true) return;
      if (obj.visible === false) {
        restore.push(() => {
          obj.visible = false;
        });
        obj.visible = true;
      }
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh && mesh.frustumCulled !== false) {
        restore.push(() => {
          mesh.frustumCulled = true;
        });
        mesh.frustumCulled = false;
      }
    });
    const prevTarget = h.renderer.getRenderTarget();
    // 近平面探测的块级三角形网格也是懒建的（整图建一遍实测 ~58ms）。首飞第一帧正好是第一次
    // 探测（`tick` 每 2 帧一次、物理就绪后才开），这笔开销会整段落在那一帧上（实测 near 段
    // 57.66ms / 整帧 64.91ms，且 program 数没变 ⇒ 与着色器无关）。载图期先建好；幂等。
    const nearGrids = h.nearPlane.prewarmGrids(h.getRoot());
    // 临时关 PVS、剔除距离放到无穷、关水面「视锥高度门控」：预热帧要把整张图都画一遍。
    // 还原时刻意写字段而不是调 setCullDistance：后者会按当前 PVS 档重算 auto 距离，
    // 覆盖掉存档里的面板视距；这里要的是逐字段原样。
    const savedPvsOverride = h.getPvsOverride();
    const savedEnablePvs = h.visibility.enablePvs;
    const savedAutoCull = h.visibility.autoCullDistance;
    const savedCull = h.visibility.cullDistance;
    const savedAutoFlag = h.getPvsAutoCull();
    const gw = globalThis as {
      __vbspWaterFrustumGate?: boolean;
      __vbspWaterRefrCadence?: number;
      __vbspWaterMirrorCadence?: number;
      __vbspBudgetOn?: boolean;
    };
    const savedWaterGate = gw.__vbspWaterFrustumGate;
    // 水面折射默认隔帧（`water.ts` `refrCadence` 默认 2），镜面在预算升到 2 级时每 3 帧一次；帧预算控制器还可能已经升过级。
    const savedRefrCadence = gw.__vbspWaterRefrCadence;
    const savedMirrorCadence = gw.__vbspWaterMirrorCadence;
    const savedBudgetOn = gw.__vbspBudgetOn;
    // 预热帧内旁路粒子/光效的「距离 + 视锥」剔除（`particles.ts` `cullByCamera` 的 `__vbspParticleCullOff` 分支）：`frame` 先跑 extras update，会按出生点相
    const gc = globalThis as { __vbspParticleCullOff?: boolean };
    const savedParticleCullOff = gc.__vbspParticleCullOff;
    h.setPvsOverride(false);
    h.setPvsAutoCull(false); // 与 enablePvs 一致 ⇒ updateVisibility 的自动距离分支不覆盖 ∞
    h.visibility.enablePvs = false;
    h.visibility.autoCullDistance = Number.POSITIVE_INFINITY;
    h.visibility.cullDistance = Number.POSITIVE_INFINITY;
    gw.__vbspWaterFrustumGate = false;
    gw.__vbspWaterRefrCadence = 1;
    gw.__vbspWaterMirrorCadence = 1;
    gw.__vbspBudgetOn = false;
    gc.__vbspParticleCullOff = true;
    const t0 = performance.now();
    let ok = true;
    // 预热序号：既用于诊断，也用于相机挪动幅度——两趟预热不能挪到同一个坐标，
    // 否则第二趟会被 `cameraChangedSinceRt` 判成「没动」而整趟跳过水面折射/镜像
    // （实测第二趟 draws 只有 645 = 仅主遍，programs 只 +7；折射变体一个都没编）。
    const callNo = ((g as { __vbspPrewarmCalls?: number }).__vbspPrewarmCalls ?? 0) + 1;
    (g as { __vbspPrewarmCalls?: number }).__vbspPrewarmCalls = callNo;
    // 诊断：这一帧到底画了多少 draw、编了多少 program、场景里有几个子节点。
    // autoReset=false + reset 才能让 info.render.calls 累计整帧（含折射/镜像/泛光各 pass）。
    const info = h.renderer.info;
    const prevAutoReset = info.autoReset;
    const progsBefore = info.programs?.length ?? 0;
    // 水面 pass 计数（water.ts 的 `__vbspWaterRefrRenders` / `__vbspWaterMirrorRenders`）：
    // 预热帧到底跑没跑折射/镜面直接看这两个增量，不用靠猜。
    const waterCounters = globalThis as {
      __vbspWaterRefrRenders?: number;
      __vbspWaterMirrorRenders?: number;
    };
    const refrBefore = waterCounters.__vbspWaterRefrRenders ?? 0;
    const mirrorBefore = waterCounters.__vbspWaterMirrorRenders ?? 0;
    info.autoReset = false;
    info.reset();
    let draws = 0;
    // 水面折射/镜像 pass 有「相机没动就跳过」的门控（`water.ts` `cameraChangedSinceRt`）。
    const savedCamPos = h.camera.position.clone();
    const savedCamWorld = h.camera.matrixWorld.clone();
    h.camera.position.set(
      savedCamPos.x + 1 + callNo,
      savedCamPos.y,
      savedCamPos.z,
    );
    h.camera.updateMatrixWorld(true);
    try {
      // 全量 index（restoreClusterIndex）+ 全部块可见，再跑一帧真实 pass。
      h.updateVisibility();
      h.frame({ updateVisibility: false, updateNearPlane: false });
      // 补一趟镜面 RT（见 water.ts `__vbspWaterForcePass`）：单次 frame 在折射/镜面都到期时
      // 恒选折射，镜面 RT 会拖到首飞第一个移动帧才渲。此刻粒子/光效还处于上面的 cullOff
      // 状态，随整场景 pass 一起进 program 缓存。失败只告警，不影响载图。
      try {
        // 走上下文而不是写 `__vbspWaterForcePass` 全局（逃生舱仍保留给外部脚本）。
        h.frameCtx.waterForcePass = 'mirror';
        renderWaterFramePasses(h.renderer, h.scene, h.camera, h.frameCtx);
        prewarmWaterV2(h.renderer, h.scene, h.camera);
      } catch (err) {
        console.warn(`[${h.app}][prewarm] 镜面 RT 预热失败（不影响运行，首飞会补编）:`, err);
      } finally {
        // 无论成败都必须清掉：否则后续每帧都会被强制只跑镜面 pass。
        h.frameCtx.waterForcePass = undefined;
      }
    } catch (err) {
      ok = false;
      console.warn(`[${h.app}][prewarm] 预热帧失败（不影响运行，着色器将按需编译）:`, err);
    } finally {
      draws = info.render.calls;
      info.autoReset = prevAutoReset;
      info.reset();
      h.renderer.setRenderTarget(prevTarget);
      // 相机还原（含 matrixWorld，避免析构帧仍用挪过的位姿）：只影响下一帧画面，
      // 下一帧的 `frame` 会自己重算矩阵。
      h.camera.position.copy(savedCamPos);
      h.camera.matrixWorld.copy(savedCamWorld);
      h.camera.matrixWorldInverse.copy(savedCamWorld).invert();
      h.camera.updateMatrixWorld(true);
      h.setPvsOverride(savedPvsOverride);
      h.visibility.enablePvs = savedEnablePvs;
      h.visibility.autoCullDistance = savedAutoCull;
      h.visibility.cullDistance = savedCull;
      h.setPvsAutoCull(savedAutoFlag);
      gw.__vbspWaterFrustumGate = savedWaterGate;
      gw.__vbspWaterRefrCadence = savedRefrCadence;
      gw.__vbspWaterMirrorCadence = savedMirrorCadence;
      gw.__vbspBudgetOn = savedBudgetOn;
      gc.__vbspParticleCullOff = savedParticleCullOff;
      // 预热期间 `__vbspBudgetOn=false` 不采样；把起点清零，让预热后的第一帧 dt 记为 0。
      // 否则那帧间隔会跨整个载图/预热段（数百 ms），被预算当成一次双槽（审查 P1-3）。
      h.budget.lastStart = 0;
      for (let i = restore.length - 1; i >= 0; i--) restore[i]();
      // 按真实状态重算一次：把 PVS 裁过的 index / 块可见性还原成出生点该有的样子。
      try {
        h.updateVisibility();
      } catch (err) {
        console.warn(`[${h.app}][prewarm] 预热后恢复可见性失败:`, err);
      }
    }
    const total = +(performance.now() - t0).toFixed(1);
    const programs = h.renderer.info.programs?.length ?? null;
    const refrDelta = (waterCounters.__vbspWaterRefrRenders ?? 0) - refrBefore;
    const mirrorDelta = (waterCounters.__vbspWaterMirrorRenders ?? 0) - mirrorBefore;
    g.__vbspPrewarmPasses = {
      call: callNo,
      total,
      ok,
      draws,
      programs,
      progsBefore,
      kids: h.scene.children.length,
      nearGrids,
      refr: refrDelta,
      mirror: mirrorDelta,
    };
    console.info(
      `[${h.app}][prewarm] #${callNo} 整帧预热 ${total}ms（放开 ${restore.length} 项，已还原）` +
        ` draws=${draws} programs=${progsBefore}→${programs ?? '?'} nearGrids=${nearGrids}` +
        ` refr=${refrDelta} mirror=${mirrorDelta} kids=${h.scene.children.length}`,
    );
  }
