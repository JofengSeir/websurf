/** debug 端自定义传送点面板交互绑定（捕获位置 / 手动表单 / 传送与删除列表）。 */

import { fmtPos } from './status-panels.js';

export interface CustomTeleportRecord {
  id: string;
  name: string;
  pos: [number, number, number];
  yaw: number | null;
}

export interface CustomTeleportPanelDom {
  capturePosBtn: HTMLButtonElement | null;
  addTeleportBtn: HTMLButtonElement | null;
  addTeleportForm: HTMLFormElement | null;
  tpX: HTMLInputElement | null;
  tpY: HTMLInputElement | null;
  tpZ: HTMLInputElement | null;
  tpName: HTMLInputElement | null;
  tpYaw: HTMLInputElement | null;
  tpCancel: HTMLButtonElement | null;
  customTeleportList: HTMLElement | null;
}

export interface CustomTeleportPanelDeps<T extends CustomTeleportRecord = CustomTeleportRecord> {
  isSceneReady: () => boolean;
  hasInputBridge: () => boolean;
  getMapName: () => string;
  getPlayerState: () => { pos: { x: number; y: number; z: number }; yaw: number; pitch: number } | null;
  teleportTo: (pos: [number, number, number], yaw?: number) => void;
  loadList: (mapName: string) => T[];
  addItem: (mapName: string, item: { name: string; pos: [number, number, number]; yaw: number | null }) => T[];
  removeItem: (mapName: string, id: string) => T[];
  renderList: (list: T[]) => void;
  setStatus: (msg: string, cls: 'success' | 'error' | '') => void;
}

function clearTeleportForm(dom: CustomTeleportPanelDom): void {
  if (dom.tpX) dom.tpX.value = '';
  if (dom.tpY) dom.tpY.value = '';
  if (dom.tpZ) dom.tpZ.value = '';
  if (dom.tpName) dom.tpName.value = '';
  if (dom.tpYaw) dom.tpYaw.value = '';
  if (dom.addTeleportForm) dom.addTeleportForm.style.display = 'none';
}

/** 绑定自定义传送点捕获、添加表单与列表操作。 */
export function bindCustomTeleportPanel<T extends CustomTeleportRecord>(
  dom: CustomTeleportPanelDom,
  deps: CustomTeleportPanelDeps<T>,
): void {
  dom.capturePosBtn?.addEventListener('click', () => {
    if (!deps.isSceneReady()) {
      deps.setStatus('场景尚未就绪，请先加载地图。', 'error');
      return;
    }
    const mapName = deps.getMapName();
    if (!mapName) {
      deps.setStatus('未识别当前地图名称，无法保存传送点。', 'error');
      return;
    }
    const st = deps.getPlayerState();
    if (!st) {
      deps.setStatus('物理未就绪，无法获取位置。', 'error');
      return;
    }
    const list = deps.addItem(mapName, {
      name: `位置 ${st.pos.x.toFixed(0)},${st.pos.y.toFixed(0)},${st.pos.z.toFixed(0)}`,
      pos: [st.pos.x, st.pos.y, st.pos.z],
      yaw: st.yaw,
    });
    deps.renderList(list);
    deps.setStatus(
      `已保存当前位置 (${st.pos.x.toFixed(0)},${st.pos.y.toFixed(0)},${st.pos.z.toFixed(0)}) 为传送点。`,
      'success',
    );
  });

  dom.addTeleportBtn?.addEventListener('click', () => {
    if (!deps.isSceneReady() || !deps.hasInputBridge()) {
      deps.setStatus('场景尚未就绪，请先加载地图。', 'error');
      return;
    }
    if (!deps.getMapName()) {
      deps.setStatus('未识别当前地图名称，无法添加传送点。', 'error');
      return;
    }
    const form = dom.addTeleportForm;
    if (!form) return;
    const showing = form.style.display !== 'none';
    form.style.display = showing ? 'none' : 'flex';
    if (!showing) dom.tpX?.focus();
  });

  dom.addTeleportForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const mapName = deps.getMapName();
    if (!mapName) return;
    if (!deps.isSceneReady()) {
      deps.setStatus('场景尚未就绪，请先加载地图。', 'error');
      return;
    }
    const x = dom.tpX ? Number(dom.tpX.value) : NaN;
    const y = dom.tpY ? Number(dom.tpY.value) : NaN;
    const z = dom.tpZ ? Number(dom.tpZ.value) : NaN;
    if (![x, y, z].every((n) => Number.isFinite(n))) {
      deps.setStatus('X / Y / Z 三个框都必须填有效数字。', 'error');
      return;
    }
    const rawYaw = dom.tpYaw?.value?.trim() ?? '';
    let yaw: number | null = null;
    if (rawYaw !== '') {
      const yv = Number(rawYaw);
      if (!Number.isFinite(yv)) {
        deps.setStatus('yaw 必须是数字。', 'error');
        return;
      }
      yaw = ((yv % 360) + 360) % 360;
    }
    const name = (dom.tpName?.value ?? '').trim() || fmtPos([x, y, z]);
    const list = deps.addItem(mapName, { name, pos: [x, y, z], yaw });
    deps.renderList(list);
    clearTeleportForm(dom);
    deps.setStatus(`已添加传送点 (${x.toFixed(0)},${y.toFixed(0)},${z.toFixed(0)})。`, 'success');
  });

  dom.tpCancel?.addEventListener('click', () => {
    clearTeleportForm(dom);
  });

  dom.customTeleportList?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest('button');
    if (!target) return;
    const id = target.dataset.tpId;
    const mapName = deps.getMapName();
    if (!id || !mapName) return;
    const action = target.dataset.action;
    if (action === 'go') {
      const list = deps.loadList(mapName);
      const tp = list.find((t) => t.id === id);
      if (tp) {
        deps.teleportTo(tp.pos, tp.yaw ?? undefined);
        deps.setStatus(`传送到「${tp.name}」(${fmtPos(tp.pos)})。`, 'success');
      }
    } else if (action === 'delete') {
      const list = deps.removeItem(mapName, id);
      deps.renderList(list);
    }
  });
}
