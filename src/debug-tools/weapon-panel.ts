/** 仅 debug 使用的武器调试子面板（双持贝瑞塔 92FS 领取/换弹/收起/试射与视觉开关）。 */
import type { WeaponControllerLike } from '../renderer-shared/weapon/types.js';

export interface DebugWeaponPanelHandle {
  sync(): void;
  dispose(): void;
}

export interface DebugWeaponPanelOptions {
  host: HTMLElement | null;
  getController: () => WeaponControllerLike | null;
  onDamageOptions?: (damage: number, showHealth: boolean, burstCount?: number) => void;
  onFireBurst?: (count: number) => void;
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

  const damageRow = document.createElement('label');
  damageRow.className = 'ctrl-check';
  damageRow.title = '单发伤害上限 1000，填 0 使用武器原值。地图按命中次数计血时仍只算一击';
  damageRow.textContent = '单发伤害 ';
  const damage = document.createElement('input');
  damage.id = 'weaponDamage';
  damage.type = 'number';
  damage.min = '0';
  damage.max = '1000';
  damage.value = '1000';
  damage.style.width = '64px';
  damageRow.append(damage);
  const health = makeCheck('weaponTargetHealth', '实体血量', '显示 4096 HU 内可击打目标的血量或剩余击数，绿色为准星命中');
  const infiniteCheck = makeCheck('weaponInfiniteAmmo', '无限子弹', '开启后不扣弹药、不换弹，HUD 显示 ∞');
  infiniteCheck.input.checked = false;

  const burstRow = document.createElement('div');
  burstRow.className = 'btn-row ctrl-full';
  const burstLabel = document.createElement('label');
  burstLabel.className = 'ctrl-check';
  burstLabel.title = '左键每次击发同时打出的子弹数（1–200，用于快速测试 Boss 血量/触发计数）';
  burstLabel.textContent = '单次发数 ';
  const burstInput = document.createElement('input');
  burstInput.id = 'weaponBurstCount';
  burstInput.type = 'number';
  burstInput.min = '1';
  burstInput.max = '200';
  burstInput.value = '1';
  burstInput.style.width = '54px';
  burstLabel.append(burstInput);
  const burst1Btn = document.createElement('button');
  burst1Btn.type = 'button';
  burst1Btn.id = 'weaponBurst1Btn';
  burst1Btn.textContent = '1发';
  burst1Btn.title = '恢复单发';
  const burst100Btn = document.createElement('button');
  burst100Btn.type = 'button';
  burst100Btn.id = 'weaponBurst100Btn';
  burst100Btn.textContent = '100发';
  burst100Btn.title = '左键单次击发设为 100 发';
  const fire100Btn = document.createElement('button');
  fire100Btn.type = 'button';
  fire100Btn.id = 'weaponFire100Btn';
  fire100Btn.textContent = '齐射100发';
  fire100Btn.title = '无需锁鼠标，立即沿当前准星一次性打出 100 发子弹';
  burstRow.append(burstLabel, burst1Btn, burst100Btn, fire100Btn);

  host.append(title, statusEl, btnRow, damageRow, health.row, infiniteCheck.row, modelCheck.row, fxCheck.row, burstRow);
  const readBurst = () => Math.min(200, Math.max(1, Math.round(burstInput.valueAsNumber || 1)));
  const updateDamage = () => options.onDamageOptions?.(damage.valueAsNumber, health.input.checked, readBurst());
  damage.addEventListener('change', () => {
    damage.value = String(Math.min(1000, Math.max(0, Math.round(damage.valueAsNumber || 0))));
    updateDamage();
  });
  health.input.addEventListener('change', updateDamage);
  burstInput.addEventListener('change', () => {
    burstInput.value = String(readBurst());
    updateDamage();
    sync();
  });
  burst1Btn.addEventListener('click', () => {
    burstInput.value = '1';
    updateDamage();
    sync();
  });
  burst100Btn.addEventListener('click', () => {
    burstInput.value = '100';
    updateDamage();
    sync();
  });
  fire100Btn.addEventListener('click', () => {
    options.onFireBurst?.(100);
  });
  infiniteCheck.input.addEventListener('change', () => {
    getController()?.setInfiniteAmmo?.(infiniteCheck.input.checked);
    sync();
  });

  let subscribed: WeaponControllerLike | null = null;

  const sync = (): void => {
    const ctrl = getController();
    if (ctrl !== subscribed) {
      subscribed?.setOnStateChange(null);
      subscribed = ctrl;
      subscribed?.setOnStateChange(sync);
      updateDamage();
    }
    if (!ctrl) {
      statusEl.textContent = '载入地图后可在完整调试模式下领取并测试枪模';
      grantBtn.disabled = true;
      reloadBtn.disabled = true;
      unequipBtn.disabled = true;
      testFireBtn.disabled = true;
      modelCheck.input.disabled = true;
      fxCheck.input.disabled = true;
      infiniteCheck.input.disabled = true;
      fire100Btn.disabled = true;
      return;
    }
    const snap = ctrl.getSnapshot();
    if (!snap.loaded) {
      statusEl.textContent = '等待地图加载完成…';
    } else if (!snap.equipped) {
      statusEl.textContent = '未装备 · 按 B 或点击「领取」启用双持贝瑞塔';
    } else if (snap.infiniteAmmo) {
      statusEl.textContent = '已装备 · 无限子弹 (∞)';
    } else if (snap.reloading) {
      statusEl.textContent = '已装备 · 换弹中…';
    } else {
      statusEl.textContent = `已装备 · 弹匣 ${snap.magazine} / ${snap.magazineSize}`;
    }
    grantBtn.disabled = !snap.loaded || snap.equipped;
    reloadBtn.disabled = !snap.loaded || !snap.equipped || snap.infiniteAmmo || snap.reloading || snap.magazine >= snap.magazineSize;
    unequipBtn.disabled = !snap.loaded || !snap.equipped;
    testFireBtn.disabled = !snap.loaded || !snap.equipped;
    infiniteCheck.input.disabled = !snap.loaded;
    infiniteCheck.input.checked = snap.infiniteAmmo;
    fire100Btn.disabled = !snap.loaded;
    const curBurst = readBurst();
    burst1Btn.classList.toggle('active', curBurst === 1);
    burst100Btn.classList.toggle('active', curBurst === 100);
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
