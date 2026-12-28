/** debug 端只读状态与信息面板格式化工具（不进入 game / viewer 产物）。 */

import type { WorldMetadata } from '../ts-shared/phys/world-builder.js';

export interface PlaneInfoLike {
  type: 'mesh' | 'solid' | 'ladder' | 'trigger' | string;
  point: readonly [number, number, number];
  distance: number;
  meshName?: string;
  bspFace?: number | null;
  sourceTri?: number | null;
  materialName?: string;
  textureName?: string;
  meshMeta?: {
    isTools?: boolean;
    isNodraw?: boolean;
    isWater?: boolean;
    isTrans?: boolean;
    isLightEmissive?: boolean;
  };
  normal?: readonly number[] | null;
  brushIndex?: number;
  triggerTarget?: string;
  triggerDestIdx?: number;
  triggerClassname?: string;
  triggerStartDisabled?: boolean;
}

export interface CullStatsView {
  visible: number;
  total: number;
  cullDist: number;
  pvs: {
    cluster: number;
    visibleClusters: number;
    totalClusters: number;
    pvsHidden: number;
    near: number;
    far: number;
  };
  reasons?: { pvs?: number; distance?: number };
}

export interface PathStatusReader {
  getPathCounts(): { render: number; tick: number };
  isPathRecording(): boolean;
  getPathDeviStats(): {
    perp: { n: number; p50: number; p95: number; max: number };
    n: number;
    mean: number;
    max: number;
    green: number;
    yellow: number;
    red: number;
    residual: { n: number; p95: number };
  };
  getPathShapeStats(): { total: number; lenRatio: number; axis: number; hard45: number };
  getPathGhostStatus(): {
    playing: boolean;
    durationMs: number;
    elapsedMs: number;
    ratio: number;
    renderCount: number;
    tickCount: number;
    renderIndex: number;
    tickIndex: number;
    renderPosture: string;
    tickPosture: string;
    gapHu: number | null;
    rangeStartMs: number | null;
    rangeEndMs: number | null;
  };
  getFlightStatus(): { recording: boolean; count: number; durationMs: number };
  getFlightPlayback(): { paused: boolean; tMs: number; durationMs: number; speed: number; loop: boolean } | null;
  getFlightPreviewStatus(): { tMs: number; durationMs: number; ratio: number };
}

export interface PathGhostDom {
  pathGhostPlayBtn: HTMLButtonElement | null;
  pathGhostTimeEl: HTMLElement | null;
  pathGhostDetailEl: HTMLElement | null;
  pathGhostScrub: HTMLInputElement | null;
  pathGhostFill: HTMLElement | null;
  pathGhostRangeBand: HTMLElement | null;
}

export interface FlightStatusDom {
  flightStatusEl: HTMLElement | null;
  flightRecBtn: HTMLButtonElement | null;
  flightPlayBtn: HTMLButtonElement | null;
  flightPreviewTimeEl: HTMLElement | null;
  flightPreviewScrub: HTMLInputElement | null;
}

export interface CustomTeleportItem {
  id: string;
  name: string;
  pos: readonly number[];
}

/** 简单 HTML 转义。 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 格式化坐标（HU，取整）。 */
export function fmtPos(pos: readonly number[]): string {
  return pos.map((n) => n.toFixed(0)).join(', ');
}

/** 准星信息格式化（按 PlaneInfo.type 分 mesh / solid / ladder / trigger 四支）。 */
export function formatPlaneInfo(info: PlaneInfoLike | null): string {
  if (!info) return '—';
  const [px, py, pz] = info.point;
  const dist = info.distance.toFixed(0);
  switch (info.type) {
    case 'mesh': {
      const m = info.meshMeta;
      const flags = m
        ? [
            m.isTools ? '工具' : null,
            m.isNodraw ? 'nodraw' : null,
            m.isWater ? '水面' : null,
            m.isTrans ? '半透明' : null,
            m.isLightEmissive ? '发光' : null,
          ]
            .filter(Boolean)
            .join(' ')
        : '';
      return (
        `模型「${info.meshName ?? ''}」 ${dist}HU [${px.toFixed(0)},${py.toFixed(0)},${pz.toFixed(0)}]` +
        (info.bspFace != null ? ` 面#${info.bspFace}` : '') +
        (info.sourceTri != null && info.sourceTri >= 0 ? ` tri${info.sourceTri}` : '') +
        (info.materialName ? ` 材质:${info.materialName}` : '') +
        (info.textureName ? ` 纹理:${info.textureName}` : '') +
        (flags ? ` (${flags})` : '')
      );
    }
    case 'solid':
    case 'ladder': {
      const n = info.normal ? info.normal.map((v) => v.toFixed(2)).join(',') : '—';
      return (
        `${info.type === 'solid' ? '实体面' : '梯子面'}` +
        `#${info.brushIndex} ${dist}HU 法线(${n}) [${px.toFixed(0)},${py.toFixed(0)},${pz.toFixed(0)}]`
      );
    }
    case 'trigger': {
      const t = info.triggerTarget ?? '—';
      const dest = info.triggerDestIdx ?? -1;
      return (
        `触发面「${info.triggerClassname ?? 'trigger'}」→${t}(dest#${dest}) ${dist}HU` +
        (info.triggerStartDisabled ? ' [禁用]' : '')
      );
    }
    default:
      return '—';
  }
}

/** 渲染剔除与 PVS/LOD 统计行。 */
export function renderCullStatsHtml(msg: CullStatsView): string {
  const p = msg.pvs;
  const distText = Number.isFinite(msg.cullDist) ? msg.cullDist.toFixed(0) : '全加载';
  const clusterTag = p.cluster >= 0 ? `C#${p.cluster}` : 'C#—';
  const pvsText = p.totalClusters > 0
    ? `${clusterTag} · ${p.visibleClusters}/${p.totalClusters} (-${p.pvsHidden})`
    : `${clusterTag} · 未接线`;
  return (
    `<div class="hud-row"><span class="hud-k">渲染</span><span class="hud-v hud-split"><span>可见 ${msg.visible}/${msg.total}</span><span class="hud-sub">视距 ${distText}</span></span></div>` +
    `<div class="hud-row"><span class="hud-k">PVS</span><span class="hud-v">${pvsText}</span></div>` +
    `<div class="hud-row"><span class="hud-k">LOD</span><span class="hud-v hud-split"><span>近 ${p.near} / 远 ${p.far}</span><span class="hud-sub">pvs ${msg.reasons?.pvs ?? 0} · 距 ${msg.reasons?.distance ?? 0}</span></span></div>`
  );
}

/** 渲染物理路径点数、垂距/偏差梳与折线自检 HTML。 */
export function renderPathCountsHtml(reader: PathStatusReader): string {
  const c = reader.getPathCounts();
  const rec = reader.isPathRecording() ? '● 记录中' : '未开始';
  const d = reader.getPathDeviStats();
  const perp = d.perp.n
    ? `　<b>垂距</b> p50 ${d.perp.p50.toFixed(1)} / <b>p95 ${d.perp.p95.toFixed(1)}</b> / max ${d.perp.max.toFixed(1)} HU` +
      `（n=${d.perp.n}；HUD 近似 ±250ms 窗，<b>验收以 CI 脚本为准</b>）`
    : '';
  const devi = d.n
    ? `　<b>偏差梳</b>（时间对齐）均值 ${d.mean.toFixed(1)} / 最大 ${d.max.toFixed(1)} HU` +
      `（<span style="color:#26d966">≤10:${d.green}</span> <span style="color:#ffd926">≤30:${d.yellow}</span> <span style="color:#ff2626">&gt;30:${d.red}</span>）`
    : '';
  const resid = d.residual.n ? `　残差 p95 ${d.residual.p95.toFixed(2)} HU` : '';
  const sh = reader.getPathShapeStats();
  let shape = '';
  if (sh.total > 0) {
    const ratio = sh.lenRatio;
    const bad = ratio > 1.15;
    shape =
      `<br />折线自检：段 ${sh.total}　长度比 ${ratio.toFixed(3)}（直连=1.000）` +
      `　轴对齐 ${((100 * sh.axis) / sh.total).toFixed(0)}%　折角&gt;45° ${((100 * sh.hard45) / sh.total).toFixed(0)}%` +
      (bad
        ? ' <span style="color:#ff2626">← 长度比 >1.15：折线被展开成阶梯（异常）</span>'
        : ' <span style="color:#26d966">← 节点直连（正常）</span>');
  }
  return `${rec} · 渲染 ${c.render} 点 / tick ${c.tick} 点${perp}${devi}${resid}${shape}`;
}

/** 同步路径幽灵时间轴控件状态。 */
export function syncPathGhostTimelineUi(dom: PathGhostDom, reader: PathStatusReader): void {
  const gs = reader.getPathGhostStatus();
  if (dom.pathGhostPlayBtn) {
    dom.pathGhostPlayBtn.textContent = gs.playing ? '⏸' : '▶';
    dom.pathGhostPlayBtn.title = gs.playing ? '暂停播放' : '播放模型';
    dom.pathGhostPlayBtn.classList.toggle('playing', gs.playing);
  }
  const hasNodes = gs.durationMs > 0 || gs.renderCount > 0 || gs.tickCount > 0;
  if (dom.pathGhostTimeEl) {
    if (!hasNodes) {
      dom.pathGhostTimeEl.textContent = '无记录';
    } else {
      const rIdx = gs.renderIndex >= 0 ? gs.renderIndex + 1 : 0;
      const tIdx = gs.tickIndex >= 0 ? gs.tickIndex + 1 : 0;
      dom.pathGhostTimeEl.innerHTML =
        `<span>${(gs.elapsedMs / 1000).toFixed(3)}s / ${(gs.durationMs / 1000).toFixed(3)}s</span>` +
        `<span>R ${rIdx}/${gs.renderCount} · T ${tIdx}/${gs.tickCount}</span>`;
    }
  }
  if (dom.pathGhostDetailEl) {
    if (!hasNodes) {
      dom.pathGhostDetailEl.textContent = '渲染:无 / tick:无';
    } else {
      const gap = gs.gapHu !== null ? ` · 距 ${gs.gapHu.toFixed(1)} HU` : '';
      const ab =
        gs.rangeStartMs !== null || gs.rangeEndMs !== null
          ? ` · A:${((gs.rangeStartMs ?? 0) / 1000).toFixed(2)}s-B:${((gs.rangeEndMs ?? gs.durationMs) / 1000).toFixed(2)}s`
          : '';
      dom.pathGhostDetailEl.innerHTML =
        `<span class="lg-render">渲染:${gs.renderPosture}</span> / ` +
        `<span class="lg-tick">tick:${gs.tickPosture}</span>${gap}${ab}`;
    }
  }
  if (dom.pathGhostScrub) {
    dom.pathGhostScrub.max = String(Math.max(1, Math.round(gs.durationMs)));
    if (document.activeElement !== dom.pathGhostScrub) {
      dom.pathGhostScrub.value = String(Math.round(gs.elapsedMs));
    }
  }
  if (dom.pathGhostFill) dom.pathGhostFill.style.width = `${(gs.ratio * 100).toFixed(2)}%`;
  if (dom.pathGhostRangeBand) {
    if (gs.durationMs > 0 && (gs.rangeStartMs !== null || gs.rangeEndMs !== null)) {
      const aRatio = Math.max(0, Math.min(1, (gs.rangeStartMs ?? 0) / gs.durationMs));
      const bRatio = Math.max(aRatio, Math.min(1, (gs.rangeEndMs ?? gs.durationMs) / gs.durationMs));
      dom.pathGhostRangeBand.style.display = 'block';
      dom.pathGhostRangeBand.style.left = `${(aRatio * 100).toFixed(2)}%`;
      dom.pathGhostRangeBand.style.width = `${((bRatio - aRatio) * 100).toFixed(2)}%`;
    } else {
      dom.pathGhostRangeBand.style.display = 'none';
    }
  }
}

/** 同步飞行轨迹状态行与录制/复播按钮文案。 */
export function syncFlightStatusUi(dom: FlightStatusDom, reader: PathStatusReader): void {
  if (!dom.flightStatusEl) return;
  const st = reader.getFlightStatus();
  const pb = reader.getFlightPlayback();
  const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
  const mode = st.recording ? '● 录制中' : pb ? (pb.paused ? '⏸ 复播（暂停）' : '▶ 复播中') : st.count > 0 ? '已有轨迹' : '未录';
  const progress = pb
    ? `　进度 ${secs(pb.tMs)} / ${secs(pb.durationMs)}　${pb.speed}×${pb.loop ? ' 循环' : ''}`
    : '';
  dom.flightStatusEl.textContent = `${mode} · ${st.count} 点 · 时长 ${secs(st.durationMs)}${progress}`;
  if (dom.flightRecBtn) dom.flightRecBtn.textContent = st.recording ? '停止录制' : '开始录制';
  if (dom.flightPlayBtn) dom.flightPlayBtn.textContent = pb && !pb.paused ? '暂停复播' : pb ? '继续复播' : '从头复播';
  const fp = reader.getFlightPreviewStatus();
  if (dom.flightPreviewTimeEl) {
    dom.flightPreviewTimeEl.textContent =
      st.count > 0 ? `预览：${(fp.tMs / 1000).toFixed(2)}s / ${(fp.durationMs / 1000).toFixed(2)}s` : '预览：无轨迹';
  }
  if (dom.flightPreviewScrub && document.activeElement !== dom.flightPreviewScrub) {
    dom.flightPreviewScrub.value = String(Math.round(fp.ratio * 1000));
  }
}

/** 渲染场景元数据 KV 列表 HTML。 */
export function renderMetadataHtml(meta: WorldMetadata, filename: string): string {
  const dialectLabel = meta.dialect === 'csgo'
    ? 'CS:GO'
    : meta.dialect === 'css'
      ? 'CS:S'
      : meta.dialect === 'strata'
        ? 'Strata Source'
        : '';
  const rows: [string, string | number][] = [
    ['文件名', filename],
    ['魔术字', meta.magic ?? ''],
    ...(dialectLabel || meta.bspVersion !== undefined
      ? [['方言/版本', `${dialectLabel || 'VBSP'}${meta.bspVersion !== undefined ? ` (v${meta.bspVersion})` : ''}`] as [string, string | number]]
      : []),
    ['模型数', meta.numModels],
    ['面数', meta.numFaces],
    ['顶点数', meta.numVertices],
    ['Brush 数', meta.numBrushes],
    ['Leaf 数', meta.numLeaves ?? 0],
    ['Node 数', meta.numNodes ?? 0],
    ['实体数', meta.numEntities ?? 0],
    ['静态道具数', meta.numStaticProps ?? 0],
    ['Pakfile 文件数', meta.packedFiles ?? 0],
  ];
  return rows
    .map(([k, v]) => `<div class="kv-row"><span class="k">${escapeHtml(k)}</span><span class="v">${escapeHtml(String(v))}</span></div>`)
    .join('');
}

/** 渲染自定义传送点列表 HTML。 */
export function renderCustomTeleportsHtml(items: readonly CustomTeleportItem[]): string {
  if (items.length === 0) return '尚未添加传送点。保存当前位置或手动输入坐标，一键传送。';
  return (
    `<div class="tp-head">` +
    `<span class="tp-count">${items.length} 个传送点</span>` +
    `<button id="clearTeleportsBtn" class="tp-clear">清空全部</button>` +
    `</div>` +
    items
      .map(
        (tp) =>
          `<div class="tp-row">` +
          `<button data-tp-id="${tp.id}" data-action="go" class="tp-go" title="传送到 ${fmtPos(tp.pos)}">` +
          `▶ ${escapeHtml(tp.name)}</button>` +
          `<span class="tp-pos">${fmtPos(tp.pos)}</span>` +
          `<button data-tp-id="${tp.id}" data-action="delete" class="tp-del" title="删除此传送点">✕</button>` +
          `</div>`,
      )
      .join('')
  );
}
