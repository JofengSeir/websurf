import { SavePointStore, SAVEPOINT_MAX, type SavePoint } from './savepoint.js';
import { codeLabel, loadKeymap } from '../input/keymap.js';
import type { KeyboardInput } from '../input/keyboard.js';
import type { PlayerFullState } from '../app/renderer-main-base.js';
import { bindKeyEditor } from '../input/key-editor.js';

export const SPEED_MODES = { lateral: '横向速度', 'lateral-vertical': '横向 + 竖向', total: '综合速度' };
export type SpeedMode = keyof typeof SPEED_MODES;
export const HUD_DEFAULTS = { showSpeed: true, showKeys: true, showFps: true, speedMode: 'lateral' as SpeedMode };

export function speedReadout(v: { x: number; y: number; z: number }, mode: SpeedMode) {
  return {
    main: (mode === 'total' ? Math.hypot(v.x, v.y, v.z) : Math.hypot(v.x, v.z)).toFixed(0),
    second: mode === 'lateral-vertical' ? Math.abs(v.y).toFixed(0) : '',
  };
}

interface PracticeHost {
  getFullState(): PlayerFullState;
  loadSavepoint(point: PlayerFullState): void;
  setHoldPoint(point: PlayerFullState | null): void;
  setPredictionNoclip(active: boolean): void;
}

/** 定身只保留本次按下时的快照。换图取消，失焦等同松键。 */
export class Practice {
  readonly points = new SavePointStore();
  private held: SavePoint | null = null;
  constructor(private host: PracticeHost) {}

  loadMap(name: string): void {
    this.held = null;
    this.host.setHoldPoint(null);
    this.points.load(name);
  }

  save(): boolean {
    if (this.held) return false;
    this.points.add({ ...this.host.getFullState(), t: performance.now() });
    return true;
  }

  hold(): boolean {
    if (this.held) return true;
    this.held = this.points.latest();
    if (this.held) this.host.setHoldPoint(this.held);
    return !!this.held;
  }

  release(): void {
    if (!this.held) return;
    this.host.setHoldPoint(null);
    this.host.loadSavepoint(this.held);
    this.held = null;
  }
}

interface PracticeOptions {
  host: PracticeHost;
  keyboard: KeyboardInput;
  config: {
    hud: typeof HUD_DEFAULTS;
    physics: { mode: 'physics' | 'noclip' };
    input: { noclipSpeed: number };
  };
  canPlay(): boolean;
  onSpeed(value: number): void;
  onChange(): void;
  status(message: string, cls: 'success' | 'error'): void;
}

/** 两端挂载完全相同的练习操作。宿主只负责输入门控、存档及物理参数同步。 */
export function bindPractice(opts: PracticeOptions) {
  const { host, keyboard, config, status } = opts;
  const practice = new Practice(host);
  const get = <T extends HTMLElement>(id: string) => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`练习入口缺失 #${id}`);
    return el as T;
  };
  const toggle = get<HTMLButtonElement>('noclipToggle');
  const badge = get('noclipBadge');
  const speed = get<HTMLInputElement>('noclipSpeed');
  const num = get<HTMLInputElement>('noclipSpeedNum');
  const modeSelect = document.getElementById('physicsMode') as HTMLSelectElement | null;
  const syncMode = () => {
    const active = config.physics.mode === 'noclip';
    toggle.classList.toggle('active', active);
    toggle.setAttribute('aria-pressed', String(active));
    badge.hidden = !active;
    if (modeSelect) modeSelect.value = config.physics.mode;
  };
  const setMode = (active: boolean) => {
    practice.release();
    config.physics.mode = active ? 'noclip' : 'physics';
    host.setPredictionNoclip(active);
    syncMode();
  };
  const flip = () => setMode(config.physics.mode !== 'noclip');
  toggle.addEventListener('click', flip);
  modeSelect?.addEventListener('change', () => setMode(modeSelect.value === 'noclip'));
  keyboard.onToggleNoclip = () => { if (opts.canPlay()) flip(); };
  syncMode();
  speed.value = num.value = String(config.input.noclipSpeed);
  const updateSpeed = (value: number) => {
    config.input.noclipSpeed = Number.isFinite(value) ? Math.min(3000, Math.max(200, Math.round(value))) : config.input.noclipSpeed;
    speed.value = num.value = String(config.input.noclipSpeed);
    opts.onSpeed(config.input.noclipSpeed);
    opts.onChange();
  };
  speed.addEventListener('input', () => updateSpeed(speed.valueAsNumber));
  num.addEventListener('change', () => updateSpeed(num.valueAsNumber));

  const speedMode = get<HTMLSelectElement>('speedMode');
  for (const [value, label] of Object.entries(SPEED_MODES)) speedMode.add(new Option(label, value));
  speedMode.value = config.hud.speedMode;
  speedMode.addEventListener('change', () => {
    config.hud.speedMode = speedMode.value as SpeedMode;
    opts.onChange();
  });
  for (const key of ['showSpeed', 'showKeys', 'showFps'] as const) {
    const input = get<HTMLInputElement>(key);
    input.checked = config.hud[key];
    input.addEventListener('change', () => { config.hud[key] = input.checked; opts.onChange(); });
  }
  const syncKeys = () => {
    const key = loadKeymap().noclip.map(codeLabel).join(' / ') || '未绑定';
    get('noclipKey').textContent = key;
    badge.textContent = `穿墙飞行 · ${key}`;
  };
  syncKeys();
  const keyEditor = bindKeyEditor(keyboard, syncKeys);
  const cancelRecording = keyEditor.cancel;
  const syncControls = () => {
    syncMode();
    speed.value = num.value = String(config.input.noclipSpeed);
    speedMode.value = config.hud.speedMode;
    for (const key of ['showSpeed', 'showKeys', 'showFps'] as const) {
      get<HTMLInputElement>(key).checked = config.hud[key];
    }
    syncKeys();
  };
  const list = get('savepointList');
  const clear = get<HTMLButtonElement>('savepointClearBtn');
  const refresh = () => {
    const points = practice.points.all();
    clear.disabled = !points.length;
    list.replaceChildren();
    points.forEach((point, index) => {
      const row = document.createElement('div');
      row.className = 'savepoint-row';
      const idx = document.createElement('span');
      idx.className = 'sp-idx';
      idx.textContent = `#${index + 1}`;
      const position = document.createElement('span');
      position.className = 'sp-pos';
      position.textContent = `(${[point.x, point.y, point.z].map(Math.round).join(', ')})`;
      const vel = document.createElement('span');
      vel.className = 'sp-vel';
      vel.textContent = `${Math.round(Math.hypot(point.vx, point.vy, point.vz))} u/s`;
      row.append(idx, position, vel);
      const button = (text: string, cls: string, action: () => void) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = cls;
        el.textContent = text;
        el.addEventListener('click', action);
        row.append(el);
      };
      button('读点', 'small', () => { practice.release(); host.loadSavepoint(point); status(`已读点 #${index + 1}`, 'success'); });
      button('删除', 'small danger', () => { practice.points.delete(index); refresh(); });
      list.append(row);
    });
  };
  clear.addEventListener('click', () => { practice.points.clear(); refresh(); });
  window.addEventListener('keydown', e => {
    if (!opts.canPlay() || e.repeat || e.altKey || e.metaKey || (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]'))) return;
    if (e.code === 'KeyX') {
      if (practice.save()) {
        refresh();
        status(`已存点（${practice.points.all().length}/${SAVEPOINT_MAX}）`, 'success');
      }
    } else if (e.code === 'KeyC') {
      if (!practice.hold()) status('无存点，按 X 存点', 'error');
    } else if (e.code === 'KeyZ') {
      const point = practice.points.latest();
      if (point) { practice.release(); host.loadSavepoint(point); status('已读最近存点', 'success'); }
      else status('无存点，按 X 存点', 'error');
    } else return;
    e.preventDefault();
  });
  window.addEventListener('keyup', e => { if (e.code === 'KeyC') practice.release(); });
  window.addEventListener('blur', () => practice.release());
  document.addEventListener('pointerlockchange', () => {
    if (!document.pointerLockElement) practice.release();
    else cancelRecording();
  });
  return { cancelRecording, loadMap(name: string) { practice.loadMap(name); refresh(); }, resetKeys: keyEditor.reset, syncControls };
}
