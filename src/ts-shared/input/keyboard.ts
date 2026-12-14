/** 统一键盘输入控制器（合并原 debug 与 game 双端实现）： */
import { keysToMask } from './key-mask.js';
import { DEFAULT_KEYMAP, type BindableAction } from './keymap.js';

export interface KeyState {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  jump: boolean;
  duck: boolean;
  sprint: boolean;
  reset: boolean;
  wheelJump: boolean;
  yawLeft: boolean;
  yawRight: boolean;
};

export interface KeyboardInputOptions {
  keymap?: Record<BindableAction, string[]>;
  /** true = 默认禁用，需调用 setEnabled(true) 后才捕获（game 端）；false = 始终捕获但放行输入框（debug 端）。 */
  requireEnabled?: boolean;
}

const DEBUG_DEFAULT_KEYMAP: Record<BindableAction, string[]> = {
  ...DEFAULT_KEYMAP,
  forward: ['KeyW', 'ArrowUp'],
  backward: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  jump: ['Space'],
  duck: ['ControlLeft', 'ControlRight'],
  sprint: ['ShiftLeft', 'ShiftRight'],
  reset: ['KeyR'],
  yawLeft: ['KeyQ'],
  yawRight: ['KeyE'],
};

function buildCodeMap(keymap: Record<BindableAction, string[]>): Map<string, BindableAction> {
  const m = new Map<string, BindableAction>();
  for (const action of Object.keys(keymap) as BindableAction[]) {
    for (const code of keymap[action]) {
      m.set(code, action);
    }
  }
  return m;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

function createEmptyKeyState(): KeyState {
  return {
    forward: false,
    backward: false,
    left: false,
    right: false,
    jump: false,
    duck: false,
    sprint: false,
    reset: false,
    wheelJump: false,
    yawLeft: false,
    yawRight: false,
  };
}

export class KeyboardInput {
  private state: KeyState = createEmptyKeyState();
  private target: EventTarget | null = null;
  private codeMap: Map<string, BindableAction>;
  private readonly requireEnabled: boolean;
  private enabled: boolean;
  private keymapListener: (() => void) | null = null;
  onToggleNoclip?: () => void;
  private stateChangeListener: ((mask: number) => void) | null = null;

  constructor(keymapOrOpts?: Record<BindableAction, string[]> | KeyboardInputOptions) {
    if (keymapOrOpts && ('keymap' in keymapOrOpts || 'requireEnabled' in keymapOrOpts)) {
      const opts = keymapOrOpts as KeyboardInputOptions;
      this.requireEnabled = opts.requireEnabled === true;
      this.enabled = !this.requireEnabled;
      this.codeMap = buildCodeMap(opts.keymap ?? (this.requireEnabled ? DEFAULT_KEYMAP : DEBUG_DEFAULT_KEYMAP));
    } else if (keymapOrOpts) {
      this.requireEnabled = true;
      this.enabled = false;
      this.codeMap = buildCodeMap(keymapOrOpts as Record<BindableAction, string[]>);
    } else {
      this.requireEnabled = false;
      this.enabled = true;
      this.codeMap = buildCodeMap(DEBUG_DEFAULT_KEYMAP);
    }
  }

  onKeymapChange(fn: (() => void) | null): void {
    this.keymapListener = fn;
  }

  onStateChange(fn: ((mask: number) => void) | null): void {
    this.stateChangeListener = fn;
  }

  setKeymap(keymap: Record<BindableAction, string[]>): void {
    this.reset();
    this.codeMap = buildCodeMap(keymap);
    this.keymapListener?.();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.reset();
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (this.requireEnabled) {
      if (!this.enabled) return;
    } else if (isEditableTarget(e.target)) {
      return;
    }
    const action = this.codeMap.get(e.code);
    if (action === 'noclip') {
      if (!e.repeat && !e.altKey && !e.metaKey && !isEditableTarget(e.target)) this.onToggleNoclip?.();
      return;
    }
    if (action) {
      const changed = !this.state[action];
      this.state[action] = true;
      e.preventDefault();
      if (changed) this.stateChangeListener?.(this.getMask());
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    if (this.requireEnabled && !this.enabled) return;
    const action = this.codeMap.get(e.code);
    if (action === 'noclip') return;
    if (action) {
      const changed = this.state[action];
      this.state[action] = false;
      if (this.requireEnabled || !isEditableTarget(e.target)) e.preventDefault();
      if (changed) this.stateChangeListener?.(this.getMask());
    }
  };

  bind(target: EventTarget): void {
    this.unbind();
    this.target = target;
    target.addEventListener('keydown', this.handleKeyDown as EventListener);
    target.addEventListener('keyup', this.handleKeyUp as EventListener);
  }

  unbind(): void {
    if (this.target) {
      this.target.removeEventListener('keydown', this.handleKeyDown as EventListener);
      this.target.removeEventListener('keyup', this.handleKeyUp as EventListener);
      this.target = null;
    }
  }

  getState(): KeyState {
    return { ...this.state };
  }

  getStateRef(): Readonly<KeyState> {
    return this.state;
  }

  getMask(): number {
    return keysToMask(this.state);
  }

  reset(): void {
    this.state = createEmptyKeyState();
  }
}
