/** 地图信息面板 + 出生点导航（右侧「地图」标签页的内容，挂在 `#pane-map` 下）。 */

import { el, foldBox, section } from '../../../ts-shared/app/dom-helpers.js';
import { spawnPointAng } from '../core/spawn.js';
import type { Pose } from '../../types.js';
import type { BspLoadResult } from '../core/bsp.js';

export interface WorldBox {
  min: [number, number, number];
  max: [number, number, number];
}

function kv(parent: HTMLElement, k: string, v: string, title?: string): HTMLElement {
  const row = el('div', 'kv');
  row.appendChild(el('span', 'k', k));
  const val = el('span', 'v', v);
  if (title) val.title = title;
  row.appendChild(val);
  parent.appendChild(row);
  return row;
}

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
}

export class MapPanel {
  private readonly infoBody: HTMLElement;
  private readonly spawnBody: HTMLElement;
  private readonly reloadWrap: HTMLElement;
  private readonly emptyNote: HTMLElement;
  /** 面板当前展示的出生点快照（`name` 已含 ★ 与坐标，`pos` 为脚底世界坐标）。 */
  private spawns: Array<{ name: string; pos: [number, number, number] }> = [];

  constructor(
    root: HTMLElement,
    private readonly onJump: (pose: Pose) => void,
  ) {
    // 选图 / 换图入口：无图时显示「选择地图（.bsp）…」，载入后切换为「更换地图…」
    this.reloadWrap = el('label', 'filebtn map-reload');
    this.reloadWrap.setAttribute('for', 'bspFile');
    this.reloadWrap.textContent = '选择地图（.bsp）…';
    this.reloadWrap.title = '选择 .bsp 地图文件（载入新地图会重建场景）';
    // 与引导按钮同链路：显式转发到 #bspFile.click（label 对隐藏 input 的默认激活不可靠）
    this.reloadWrap.addEventListener('click', (e) => {
      e.preventDefault();
      (document.getElementById('bspFile') as HTMLInputElement | null)?.click();
    });
    root.appendChild(this.reloadWrap);

    this.infoBody = section(root, '地图信息');
    this.emptyNote = el('div', 'note note-info', '尚未加载地图');
    this.infoBody.appendChild(this.emptyNote);

    this.spawnBody = section(root, '出生点导航');
  }

  /** 换图载入中：给「更换地图」入口加 `busy` 类（引导按钮的 busy 态由 app 管）。 */
  setLoadBusy(busy: boolean): void {
    this.reloadWrap.classList.toggle('busy', busy);
  }

  /** 渲染入口：`result`（null = 清空面板）+ 几何包围盒 + 推荐出生点下标。 */
  setMap(result: BspLoadResult | null, box: WorldBox | null, primaryIndex?: number): void {
    this.reloadWrap.textContent = result ? '更换地图…' : '选择地图（.bsp）…';
    this.reloadWrap.title = result ? '选择新的 .bsp 地图文件（载入新地图会重建场景）' : '选择 .bsp 地图文件';
    this.renderInfo(result, box);
    this.renderSpawns(result, primaryIndex ?? result?.primary ?? -1);
  }

  private renderInfo(result: BspLoadResult | null, box: WorldBox | null): void {
    const body = this.infoBody;
    body.innerHTML = '';
    if (!result) {
      body.appendChild(el('div', 'note note-info', '尚未加载地图'));
      return;
    }
    const m = result.meta;
    // 默认核心行：文件 / 出生点数 / 世界尺寸（更细的统计见下方折叠）
    kv(body, '文件', result.fileName, result.fileName);
    kv(body, '出生点数', fmt(result.spawnPoints.length));
    if (box) {
      const size = [
        box.max[0] - box.min[0],
        box.max[1] - box.min[1],
        box.max[2] - box.min[2],
      ];
      kv(
        body,
        '世界尺寸',
        `${size[0].toFixed(0)} × ${size[1].toFixed(0)} × ${size[2].toFixed(0)}`,
        'X × Y(高) × Z，单位 HU',
      );
    }

    // 统计明细（排障用）整段收进折叠容器
    const stats = foldBox(body, '统计明细');
    if (m.magic !== undefined) kv(stats.body, 'magic', m.magic ?? '—');
    kv(stats.body, 'brushes', fmt(m.num_brushes ?? Number.NaN));
    kv(stats.body, 'faces', fmt(m.num_faces ?? Number.NaN));
    kv(stats.body, 'models', fmt(m.num_models ?? Number.NaN));
    kv(stats.body, 'vertices', fmt(m.num_vertices ?? Number.NaN));
    kv(stats.body, 'static props', fmt(m.num_static_props ?? Number.NaN));
    kv(stats.body, 'PAKFILE 文件', fmt(m.packed_files ?? Number.NaN));
    kv(stats.body, '解析耗时', `${result.elapsedMs.toFixed(0)} ms`);
    if (box) {
      kv(stats.body, '包围盒 min', `${box.min[0].toFixed(0)}, ${box.min[1].toFixed(0)}, ${box.min[2].toFixed(0)}`);
      kv(stats.body, '包围盒 max', `${box.max[0].toFixed(0)}, ${box.max[1].toFixed(0)}, ${box.max[2].toFixed(0)}`);
    }
  }

  private renderSpawns(result: BspLoadResult | null, primaryIndex: number): void {
    const body = this.spawnBody;
    body.innerHTML = '';
    this.spawns = [];
    if (!result || result.spawnPoints.length === 0) {
      body.appendChild(el('div', 'note note-info', result ? '这张地图没有出生点' : '尚未加载地图'));
      return;
    }

    const list = el('div', 'spawn-list');
    result.spawnPoints.forEach((sp, i) => {
      const o = sp.origin ?? [];
      const pos: [number, number, number] = [o[0] ?? 0, o[1] ?? 0, o[2] ?? 0];
      this.spawns.push({
        name: `${i === primaryIndex ? '★ ' : ''}#${i} ${sp.classname}（${formatCoordinate(pos[0])}, ${formatCoordinate(pos[1])}, ${formatCoordinate(pos[2])}）`,
        pos,
      });

      // 单行 pill：类名 + 跳转按钮；坐标与角度全量放 title（角度按 viewer 约定）
      const [vyaw, vpitch] = spawnPointAng(sp);
      const item = el('div', 'spawn-item' + (i === primaryIndex ? ' primary' : ''));
      const star = i === primaryIndex ? '★ ' : '';
      const cls = el('span', 'cls', `${star}#${i} ${sp.classname}`);
      cls.title =
        `${star}#${i} ${sp.classname}（${formatCoordinate(o[0])}, ${formatCoordinate(o[1])}, ${formatCoordinate(o[2])}）` +
        `　yaw ${formatCoordinate(vyaw)}° pitch ${formatCoordinate(vpitch)}°（viewer 约定）`;
      item.appendChild(cls);

      const btn = el('button', undefined, '跳转', { type: 'button' });
      btn.title = '把相机移到这个出生点并套用其视角';
      btn.addEventListener('click', () => {
        this.onJump({
          pos: [o[0] ?? 0, o[1] ?? 0, o[2] ?? 0],
          ang: [vyaw, vpitch],
        });
      });
      item.appendChild(btn);
      list.appendChild(item);
    });
    body.appendChild(list);
  }
}

function formatCoordinate(v: number): string {
  return Number.isFinite(v) ? v.toFixed(1) : '—';
}
