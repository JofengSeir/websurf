import type { KeyboardInput } from './keyboard.js';
import { ACTION_LABELS, codeLabel, isBindableCode, loadKeymap, resetKeymap, saveKeymap, type BindableAction } from './keymap.js';

export function bindKeyEditor(keyboard: KeyboardInput, onChange: () => void): { cancel: () => void; reset: () => void } {
  const list = document.getElementById('keyList')!;
  const hint = document.getElementById('keyRecHint')!;
  let keys = loadKeymap();
  let pending: AbortController | undefined;
  function cancel() {
    pending?.abort();
    pending = undefined;
    hint.classList.remove('show');
    list.querySelector('.recording')?.classList.remove('recording');
  }
  function commit() {
    cancel();
    saveKeymap(keys);
    keyboard.setKeymap(keys);
    render();
    onChange();
  }
  function record(action: BindableAction, button: HTMLElement, replace?: string) {
    cancel();
    pending = new AbortController();
    button.classList.add('recording');
    hint.textContent = `按下新键绑定「${ACTION_LABELS[action]}」，Esc 取消`;
    hint.classList.add('show');
    window.addEventListener('keydown', e => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (e.code === 'Escape') return cancel();
      if (!isBindableCode(e.code) || ['KeyX', 'KeyC', 'KeyT', 'KeyM', 'KeyF', 'KeyH'].includes(e.code)) {
        hint.textContent = '此键已保留，请换一个键或按 Esc 取消';
        return;
      }
      for (const name of Object.keys(keys) as BindableAction[]) {
        keys[name] = keys[name].filter(k => k !== e.code && (action !== name || k !== replace));
      }
      keys[action].push(e.code);
      commit();
    }, { capture: true, signal: pending.signal });
  }
  function render() {
    list.replaceChildren();
    for (const action of Object.keys(ACTION_LABELS) as BindableAction[]) {
      const row = document.createElement('div');
      row.className = 'key-row';
      row.dataset.action = action;
      const name = document.createElement('span');
      name.className = 'kname';
      name.textContent = ACTION_LABELS[action];
      const box = document.createElement('div');
      box.className = 'kkeys';
      if (keys[action].length === 0) {
        const empty = document.createElement('span');
        empty.className = 'kempty';
        empty.textContent = '未绑定';
        box.append(empty);
      }
      for (const code of keys[action]) {
        const pair = document.createElement('span');
        pair.className = 'key-pair';
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'key-chip';
        chip.textContent = codeLabel(code);
        chip.title = '点击重新录制此键';
        chip.onclick = () => record(action, chip, code);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'key-delete';
        del.textContent = '×';
        del.title = `移除 ${codeLabel(code)}`;
        del.onclick = () => { keys[action] = keys[action].filter(k => k !== code); commit(); };
        pair.append(chip, del);
        box.append(pair);
      }
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'key-add';
      add.textContent = '+ 添加';
      add.onclick = () => record(action, add);
      box.append(add);
      row.append(name, box);
      list.append(row);
    }
  }
  render();
  const reset = () => { keys = resetKeymap(); commit(); };
  document.getElementById('keyReset')!.onclick = reset;
  window.addEventListener('blur', cancel);
  return { cancel, reset };
}
