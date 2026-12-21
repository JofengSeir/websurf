/** 仅 debug 使用的武器调试子面板（双持贝瑞塔 92FS 领取/换弹/收起/试射与视觉开关）。 */
import type { WeaponControllerLike } from '../renderer-shared/weapon/types.js';

export interface DebugWeaponPanelHandle {
  sync(): void;
  dispose(): void;
}

export interface DebugWeaponPanelOptions {
  host: HTMLElement | null;
  getController: () => WeaponControllerLike | null;
  onSync?: () => void;
}

/** 挂载 debug 专属武器调试面板；`game`/`viewer` 不挂载本面板。 */
export function mountDebugWeaponPanel(options: DebugWeaponPanelOptions): DebugWeaponPanelHandle {
  const { host, getController, onSync } = options;
  if (!host) return { sync() {}, dispose() {} };

  host.innerHTML = '';

  const title = document.createElement('div');
  title.className = 'ctrl-full acc-section-title';
  title.textContent = '武器调试（双持贝瑞塔 92FS）';

  const statusEl = document.createElement('div');
  statusEl.id = 'weaponPanelStatus';
  statusEl.className = 'hint ctrl-full';

  const btnRow = document.createElement('div');
  btnRow.className = 'btn-row ctrl-full';

  const grantBtn = document.createElement('button');
  grantBtn.type = 'button';
  grantBtn.id = 'weaponGrantBtn';
  grantBtn.title = '调试领取双持贝瑞塔（快捷键 B）';
  grantBtn.textContent = '领取 (B)';

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.id = 'weaponReloadBtn';
  reloadBtn.title = '主动换弹（快捷键 R）';
  reloadBtn.textContent = '换弹 (R)';

  const unequipBtn = document.createElement('button');
  unequipBtn.type = 'button';
  unequipBtn.id = 'weaponUnequipBtn';
  unequipBtn.title = '收起双枪，恢复徒手攻击';
  unequipBtn.textContent = '收起';

  const testFireBtn = document.createElement('button');
  testFireBtn.type = 'button';
  testFireBtn.id = 'weaponTestFireBtn';
  testFireBtn.title = '不锁鼠标原地触发一次击发与抛壳动画，便于观察枪模';
  testFireBtn.textContent = '试射动画';

  btnRow.append(grantBtn, reloadBtn, unequipBtn, testFireBtn);

  const makeCheck = (id: string, labelText: string, titleText: string): { row: HTMLLabelElement; input: HTMLInputElement } => {
    const row = document.createElement('label');
    row.className = 'ctrl-check';
    row.title = titleText;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.checked = true;
    const span = document.createElement('span');
    span.textContent = labelText;
    row.append(input, span);
    return { row, input };
  };

  const modelCheck = makeCheck('weaponShowModel', '第一人称枪模', '开关双持 92FS 三维枪模显示');
  const fxCheck = makeCheck('weaponShowFx', '抛壳与火光', '开关枪口火光、曳光、抛壳与命中火花');

  host.append(title, statusEl, btnRow, modelCheck.row, fxCheck.row);

  let subscribed: WeaponControllerLike | null = null;

  const sync = (): void => {
    const ctrl = getController();
    if (ctrl !== subscribed) {
      subscribed?.setOnStateChange(null);
      subscribed = ctrl;
      subscribed?.setOnStateChange(sync);
    }
    if (!ctrl) {
      statusEl.textContent = '载入地图后可在完整调试模式下领取并测试枪模';
      grantBtn.disabled = true;
      reloadBtn.disabled = true;
      unequipBtn.disabled = true;
      testFireBtn.disabled = true;
      modelCheck.input.disabled = true;
      fxCheck.input.disabled = true;
      return;
    }
    const snap = ctrl.getSnapshot();
    if (!snap.loaded) {
      statusEl.textContent = '等待地图加载完成…';
    } else if (!snap.equipped) {
      statusEl.textContent = '未装备 · 按 B 或点击「领取」启用双持贝瑞塔';
    } else if (snap.reloading) {
      statusEl.textContent = '已装备 · 换弹中…';
    } else {
      statusEl.textContent = `已装备 · 弹匣 ${snap.magazine} / ${snap.magazineSize}`;
    }
    grantBtn.disabled = !snap.loaded || snap.equipped;
    reloadBtn.disabled = !snap.loaded || !snap.equipped || snap.reloading || snap.magazine >= snap.magazineSize;
    unequipBtn.disabled = !snap.loaded || !snap.equipped;
    testFireBtn.disabled = !snap.loaded || !snap.equipped;
    modelCheck.input.disabled = !snap.loaded;
    fxCheck.input.disabled = !snap.loaded;
    modelCheck.input.checked = snap.showModel;
    fxCheck.input.checked = snap.showEffects;
    onSync?.();
  };

  grantBtn.addEventListener('click', () => {
    getController()?.grantDebugWeapon();
    sync();
  });
  reloadBtn.addEventListener('click', () => {
    getController()?.reloadWeapon();
    sync();
  });
  unequipBtn.addEventListener('click', () => {
    getController()?.unequipWeapon();
    sync();
  });
  testFireBtn.addEventListener('click', () => {
    getController()?.testFireVisual();
  });
  modelCheck.input.addEventListener('change', () => {
    getController()?.setVisualOptions({ showModel: modelCheck.input.checked });
  });
  fxCheck.input.addEventListener('change', () => {
    getController()?.setVisualOptions({ showEffects: fxCheck.input.checked });
  });

  sync();

  return {
    sync,
    dispose() {
      subscribed?.setOnStateChange(null);
      subscribed = null;
      host.innerHTML = '';
    },
  };
}
