/** debug 与 game 共用的游玩会话辅助：BSP 拖放、出生点选择、开火准星反馈、Q/E 转向步进、帧循环与 HUD 渲染器。 */

import { KEY_MASK, keysToMask, type KeyState } from '../input/key-mask.js';
import { qeEquivalentDx } from '../input/input-layer.js';
import { ACTION_LABELS, codeLabel, loadKeymap, type BindableAction } from '../input/keymap.js';

/** 绑定全局 .bsp 文件拖放加载。 */
export function bindBspDropTarget(onBspFile: (file: File) => void): void {
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    if (!/\.bsp$/i.test(file.name)) return;
    onBspFile(file);
  });
}

/** 绑定出生点下拉框（兼容 input + change 双事件并去重），返回换图重置游标的方法。 */
export function bindSpawnSelector(
  selectEl: HTMLSelectElement | null,
  onPick: (index: number) => void,
): { reset(): void } {
  let lastIdx = -1;
  const pick = (idx: number): void => {
    if (idx === lastIdx || Number.isNaN(idx)) return;
    lastIdx = idx;
    onPick(idx);
  };
  selectEl?.addEventListener('change', (e) => {
    pick(parseInt((e.target as HTMLSelectElement).value, 10));
  });
  selectEl?.addEventListener('input', (e) => {
    pick(parseInt((e.target as HTMLSelectElement).value, 10));
  });
  return {
    reset(): void {
      lastIdx = -1;
    },
  };
}

/** 左键开火准星反馈：miss 闪一下准星，命中显示中心交叉标记。 */
export function createAttackFeedback(getCrosshairEl: () => HTMLElement | null): (hit: number) => void {
  let shotTimer = 0;
  let hitTimer = 0;
  return (hit: number): void => {
    const crosshair = getCrosshairEl();
    if (!crosshair) return;
    crosshair.classList.remove('firing');
    void crosshair.offsetWidth;
    crosshair.classList.add('firing');
    window.clearTimeout(shotTimer);
    shotTimer = window.setTimeout(() => crosshair.classList.remove('firing'), 90);
    if (hit <= 0) return;
    crosshair.classList.remove('hit');
    void crosshair.offsetWidth;
    crosshair.classList.add('hit');
    window.clearTimeout(hitTimer);
    hitTimer = window.setTimeout(() => crosshair.classList.remove('hit'), 180);
  };
}

/** Q/E 键转向等效鼠标增量步进器（按帧间隔折算并限幅 dt）。 */
export function createQeStepper(): (now: number, mask: number, yawBindSpeed: number) => number {
  let lastMs = 0;
  return (now: number, mask: number, yawBindSpeed: number): number => {
    const dt = lastMs === 0 ? 1 / 144 : Math.min((now - lastMs) / 1000, 0.1);
    lastMs = now;
    const qe = qeEquivalentDx(yawBindSpeed, dt);
    return (mask & KEY_MASK.yawRight ? qe : 0) - (mask & KEY_MASK.yawLeft ? qe : 0);
  };
}

/** 把每帧采样回调挂到 renderer.onBeforeRender（无渲染器时回退到 rAF）。 */
export function bindRenderFrameLoop(
  renderer: { onBeforeRender: ((now: number) => void) | null } | null,
  onFrame: (now: number) => void,
): void {
  if (renderer) {
    renderer.onBeforeRender = onFrame;
    return;
  }
  const tick = (now: number): void => {
    requestAnimationFrame(tick);
    onFrame(now);
  };
  requestAnimationFrame(tick);
}

interface SpeedHudNodes {
  main: Text;
  sep: HTMLSpanElement;
  second: Text;
  unit: HTMLSpanElement;
}

/** 速度 HUD 持久文本节点更新器：首次创建节点，后续仅在文本变化时写 nodeValue（零额外 DOM 分配）。 */
export function createSpeedHudController(el: HTMLElement | null): {
  update(mode: string, mainText: string, secondText: string): void;
} {
  let nodes: SpeedHudNodes | null = null;
  let lastKey = '';
  const ensure = (host: HTMLElement): SpeedHudNodes => {
    if (nodes) return nodes;
    host.textContent = '';
    const main = document.createTextNode('');
    const sep = document.createElement('span');
    sep.className = 'vsep';
    sep.textContent = '｜';
    sep.style.display = 'none';
    const second = document.createTextNode('');
    const unit = document.createElement('span');
    unit.className = 'unit';
    unit.textContent = ' u/s';
    host.append(main, sep, second, unit);
    nodes = { main, sep, second, unit };
    return nodes;
  };
  return {
    update(mode: string, mainText: string, secondText: string): void {
      if (!el) return;
      const key = `${mode}|${mainText}|${secondText}`;
      if (key === lastKey) return;
      lastKey = key;
      const n = ensure(el);
      n.main.nodeValue = mainText;
      n.second.nodeValue = secondText;
      n.sep.style.display = secondText === '' ? 'none' : '';
    },
  };
}

const KEY_HUD_ACTIONS: readonly BindableAction[] = [
  'yawLeft', 'forward', 'yawRight', 'left', 'backward', 'right', 'duck', 'jump',
];

/** 左下角按键簇 HUD 控制器：标签与键位表同步，高亮仅在掩码变化时写 DOM。 */
export function createKeyHudController(container: HTMLElement | null): {
  init(): void;
  syncLabels(): void;
  update(state: KeyState): void;
} {
  const els = new Map<BindableAction, HTMLElement>();
  let lastMask = -1;

  const syncLabels = (): void => {
    if (els.size === 0) return;
    const keymap = loadKeymap();
    for (const [action, el] of els) {
      const codes = keymap[action] ?? [];
      if (codes.length === 0) {
        el.textContent = '—';
        el.classList.add('off');
        el.title = `${ACTION_LABELS[action]}：未绑定（已禁用）`;
      } else {
        el.textContent = codeLabel(codes[0]);
        el.classList.remove('off');
        el.title = `${ACTION_LABELS[action]}（${codes.map(codeLabel).join(' / ')}）`;
      }
    }
  };

  return {
    init(): void {
      if (!container) return;
      for (const el of Array.from(container.querySelectorAll<HTMLElement>('[data-action]'))) {
        const action = el.dataset.action as BindableAction | undefined;
        if (action && KEY_HUD_ACTIONS.includes(action)) els.set(action, el);
      }
      syncLabels();
    },
    syncLabels,
    update(state: KeyState): void {
      if (els.size === 0 || !container) return;
      const mask = keysToMask(state);
      if (mask === lastMask) return;
      lastMask = mask;
      for (const [action, el] of els) {
        el.classList.toggle('on', action !== 'noclip' && state[action] === true);
      }
    },
  };
}
