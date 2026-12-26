/** 仅 debug 使用的回合与关卡调试子面板（下一回合 / 复原当前关 / 原地重载地图归零）。 */
import type { RoundState } from '../ts-shared/gameplay/round-controller.js';
import type { InventoryItem } from '../ts-shared/gameplay/weapons/weapon-state.js';

export interface DebugRoundPanelHandle {
  sync(): void;
  dispose(): void;
}

export interface DebugRoundSnapshot {
  state: RoundState;
  levelCounter: number | null;
}

export interface DebugRoundPanelOptions {
  host: HTMLElement | null;
  getSnapshot: () => DebugRoundSnapshot | null;
  getItems: () => readonly InventoryItem[];
  getTeam: () => number;
  getHealth?: () => number;
  isInvulnerable: () => boolean;
  onToggleInvulnerability: () => void;
  onSetTeam: (team: number) => boolean;
  onStartNextRound: () => boolean;
  onResetCurrentStage: () => boolean;
  onRestartMap: () => boolean;
  /** 手动回合计时控制；返回操作是否生效。 */
  onControlRound?: (action: RoundControlAction) => boolean;
  getTDummyCount?: () => number;
  onSpawnTDummy?: () => number;
  onClearTDummies?: () => number;
  getTimeScale?: () => number;
  onSetTimeScale?: (scale: number) => number;
  onFastForward?: (seconds: number) => boolean;
}

export type RoundControlAction =
  | { kind: 'end' }
  | { kind: 'skip-freeze' }
  | { kind: 'toggle-pause' }
  | { kind: 'add-time'; seconds: number }
  | { kind: 'cvar'; name: 'mp_roundtime' | 'mp_freezetime' | 'mp_round_restart_delay'; value: number };

const PHASE_LABEL: Readonly<Record<RoundState['phase'], string>> = {
  freeze: '冻结期',
  active: '进行中',
  ended: '回合结束',
};

function formatTime(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function formatItems(items: readonly InventoryItem[]): string {
  if (items.length === 0) return '空';
  return items
    .map((item) => (item.isMapItem ? `${item.displayName}[${item.targetname}]` : item.displayName))
    .join('、');
}

function teamLabel(team: number): string {
  return team === 2 ? 'T (僵尸)' : 'CT (人类)';
}

/** 挂载 debug 专属回合、关卡与阵营控制面板；未定型前不下放至 `game`/`viewer`。 */
export function mountDebugRoundPanel(options: DebugRoundPanelOptions): DebugRoundPanelHandle {
  const {
    host,
    getSnapshot,
    getItems,
    getTeam,
    getHealth,
    onSetTeam,
    onStartNextRound,
    onResetCurrentStage,
    onRestartMap,
    onControlRound,
    getTDummyCount,
    onSpawnTDummy,
    onClearTDummies,
  } = options;
  if (!host) return { sync() {}, dispose() {} };

  host.innerHTML = '';

  const title = document.createElement('div');
  title.className = 'ctrl-full acc-section-title';
  title.textContent = '回合与关卡控制';

  const statusEl = document.createElement('div');
  statusEl.id = 'roundPanelStatus';
  statusEl.className = 'hint ctrl-full';

  const itemsEl = document.createElement('div');
  itemsEl.id = 'roundPanelItems';
  itemsEl.className = 'hint ctrl-full';

  const teamRow = document.createElement('div');
  teamRow.className = 'btn-row ctrl-full';

  const ctBtn = document.createElement('button');
  ctBtn.type = 'button';
  ctBtn.id = 'teamCtBtn';
  ctBtn.textContent = 'CT (人类)';
  ctBtn.title = '切换为 CT 阵营（team=3，用于人类防守/触发器）';

  const tBtn = document.createElement('button');
  tBtn.type = 'button';
  tBtn.id = 'teamTBtn';
  tBtn.textContent = 'T (僵尸)';
  tBtn.title = '切换为 T 阵营（team=2，用于僵尸传送/阵营过滤）';

  teamRow.append(ctBtn, tBtn);

  const btnRow = document.createElement('div');
  btnRow.className = 'btn-row ctrl-full';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.id = 'roundNextBtn';
  nextBtn.title = '回合号 +1，保留关卡计数器与存活玩家持有的枪械/道具，触发下一回合';
  nextBtn.textContent = '下一回合';

  const stageResetBtn = document.createElement('button');
  stageResetBtn.type = 'button';
  stageResetBtn.id = 'roundResetStageBtn';
  stageResetBtn.title = '保持回合号与跨关进度不变，仅复原当前关卡场景与本关内新拾取装备';
  stageResetBtn.textContent = '复原当前关';

  const mapRestartBtn = document.createElement('button');
  mapRestartBtn.type = 'button';
  mapRestartBtn.id = 'roundRestartMapBtn';
  mapRestartBtn.title = '原地重载地图（无需重新解析 BSP）：回合归回 1，清空关卡进度与全部装备';
  mapRestartBtn.textContent = '重载地图(归零)';

  btnRow.append(nextBtn, stageResetBtn, mapRestartBtn);

  const makeBtn = (id: string, text: string, tip: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = id;
    b.textContent = text;
    b.title = tip;
    return b;
  };
  const timerRow = document.createElement('div');
  timerRow.className = 'btn-row ctrl-full';
  const godBtn = makeBtn('roundGodBtn', '无敌关', '保护当前玩家并补满生命，换图后关闭。仍允许回合正常结束');
  teamRow.append(godBtn);
  const endBtn = makeBtn('roundEndBtn', '结束当前回合', '立即进入回合结束阶段，延时到点后自动开下一回合');
  const skipFreezeBtn = makeBtn('roundSkipFreezeBtn', '跳过冻结', '直接结束冻结期进入进行阶段');
  const pauseBtn = makeBtn('roundPauseBtn', '暂停计时', '暂停/恢复回合计时（不影响玩家物理与实体）');
  const subTimeBtn = makeBtn('roundSubTimeBtn', '−30s', '进行阶段剩余时间减 30 秒；减到 0 即超时结束');
  const addTimeBtn = makeBtn('roundAddTimeBtn', '+30s', '进行阶段剩余时间加 30 秒');
  timerRow.append(endBtn, skipFreezeBtn, pauseBtn, subTimeBtn, addTimeBtn);

  const cvarRow = document.createElement('div');
  cvarRow.className = 'btn-row ctrl-full';
  const makeNum = (id: string, label: string, tip: string): HTMLInputElement => {
    const wrap = document.createElement('label');
    wrap.className = 'hint';
    wrap.textContent = `${label} `;
    const input = document.createElement('input');
    input.type = 'number';
    input.id = id;
    input.min = '0';
    input.step = 'any';
    input.title = tip;
    input.style.width = '64px';
    wrap.append(input);
    cvarRow.append(wrap);
    return input;
  };
  const roundTimeInput = makeNum('roundTimeInput', '回合(分)', 'mp_roundtime，0 为不限时');
  const freezeTimeInput = makeNum('freezeTimeInput', '冻结(秒)', 'mp_freezetime');
  const endDelayInput = makeNum('roundEndDelayInput', '重开延时(秒)', 'mp_round_restart_delay');
  const applyCvarBtn = makeBtn('roundApplyCvarBtn', '应用', '写入回合/冻结/重开延时设置');
  cvarRow.append(applyCvarBtn);

  const botRow = document.createElement('div');
  botRow.className = 'btn-row ctrl-full';

  const spawnTBtn = document.createElement('button');
  spawnTBtn.type = 'button';
  spawnTBtn.id = 'spawnTDummyBtn';
  spawnTBtn.textContent = '前方添加 T 人物';
  spawnTBtn.title = '在玩家正前方 96 HU 处生成一个可受击的 T 阵营测试人物';

  const clearTBtn = document.createElement('button');
  clearTBtn.type = 'button';
  clearTBtn.id = 'clearTDummiesBtn';
  clearTBtn.textContent = '清空 T 人物';
  clearTBtn.title = '移除所有手动生成的 T 阵营测试人物';

  botRow.append(spawnTBtn, clearTBtn);

  const speedRow = document.createElement('div');
  speedRow.className = 'btn-row ctrl-full';
  const SPEED_VALUES = [1, 2, 4, 8, 16] as const;
  const speedBtns = SPEED_VALUES.map((val) => {
    const b = makeBtn(`simSpeed${val}Btn`, `${val}×`, `时间加速倍率 ${val}×（固定物理步长多步推进）`);
    b.addEventListener('click', () => {
      options.onSetTimeScale?.(val);
      sync();
    });
    speedRow.append(b);
    return { val, btn: b };
  });
  const ff10Btn = makeBtn('simFf10Btn', '快进+10s', '按固定物理步长同步快进 10 秒');
  const ff30Btn = makeBtn('simFf30Btn', '快进+30s', '按固定物理步长同步快进 30 秒');
  ff10Btn.addEventListener('click', () => {
    options.onFastForward?.(10);
    sync();
  });
  ff30Btn.addEventListener('click', () => {
    options.onFastForward?.(30);
    sync();
  });
  speedRow.append(ff10Btn, ff30Btn);

  host.append(title, statusEl, itemsEl, teamRow, btnRow, timerRow, speedRow, cvarRow, botRow);

  let cvarSig = '';
  const syncInputs = (state: RoundState): void => {
    const sig = `${state.roundTime}|${state.freezeTime}|${state.roundEndDelay}`;
    if (sig === cvarSig) return;
    cvarSig = sig;
    roundTimeInput.value = String(Math.round((state.roundTime / 60) * 100) / 100);
    freezeTimeInput.value = String(state.freezeTime);
    endDelayInput.value = String(state.roundEndDelay);
  };

  const sync = (): void => {
    const snap = getSnapshot();
    const protectedPlayer = options.isInvulnerable();
    godBtn.disabled = !snap;
    godBtn.classList.toggle('active', protectedPlayer);
    godBtn.setAttribute('aria-pressed', String(protectedPlayer));
    godBtn.textContent = protectedPlayer ? '无敌开' : '无敌关';
    const team = getTeam();
    ctBtn.classList.toggle('active', team !== 2);
    tBtn.classList.toggle('active', team === 2);
    const dummyCount = getTDummyCount ? getTDummyCount() : 0;
    clearTBtn.textContent = dummyCount > 0 ? `清空 T 人物 (${dummyCount})` : '清空 T 人物';
    const curScale = options.getTimeScale?.() ?? 1;
    for (const { val, btn } of speedBtns) {
      btn.disabled = !options.onSetTimeScale;
      btn.classList.toggle('active', Math.abs(curScale - val) < 0.01);
    }
    ff10Btn.disabled = !options.onFastForward || !snap;
    ff30Btn.disabled = !options.onFastForward || !snap;
    if (!snap) {
      statusEl.textContent = '载入地图后可切换阵营、回合、复原当前关或原地重载归零';
      itemsEl.textContent = '';
      ctBtn.disabled = true;
      tBtn.disabled = true;
      nextBtn.disabled = true;
      stageResetBtn.disabled = true;
      mapRestartBtn.disabled = true;
      for (const b of [endBtn, skipFreezeBtn, pauseBtn, subTimeBtn, addTimeBtn, applyCvarBtn]) b.disabled = true;
      spawnTBtn.disabled = true;
      clearTBtn.disabled = true;
      return;
    }
    const { state, levelCounter } = snap;
    const phaseText = PHASE_LABEL[state.phase];
    const pausedText = state.paused ? ' ⏸暂停' : '';
    const timerText = (state.phase === 'freeze'
      ? `冻结 ${Math.ceil(state.freezeRemaining)}s`
      : state.phase === 'ended'
        ? `重开 ${Math.ceil(state.roundEndRemaining)}s`
        : state.roundTime > 0
          ? `剩余 ${formatTime(state.roundRemaining)}`
          : '不限时') + pausedText;
    const canControl = !!onControlRound;
    const active = state.phase === 'active';
    endBtn.disabled = !canControl || state.phase === 'ended';
    skipFreezeBtn.disabled = !canControl || state.phase !== 'freeze';
    pauseBtn.disabled = !canControl;
    pauseBtn.textContent = state.paused ? '恢复计时' : '暂停计时';
    subTimeBtn.disabled = !canControl || !active || state.roundTime <= 0;
    addTimeBtn.disabled = subTimeBtn.disabled;
    applyCvarBtn.disabled = !canControl;
    syncInputs(state);
    const levelText = levelCounter !== null ? ` · 关卡计数 ${levelCounter}` : '';
    const hpText = getHealth ? ` · HP ${getHealth()}${protectedPlayer ? '（无敌）' : ''}` : '';
    statusEl.textContent = `第 ${state.roundNumber} 回合 · ${phaseText}（${timerText}）${levelText} · ${teamLabel(team)}${hpText}`;
    itemsEl.textContent = `持有装备/道具：${formatItems(getItems())}`;
    ctBtn.disabled = false;
    tBtn.disabled = false;
    nextBtn.disabled = false;
    stageResetBtn.disabled = false;
    mapRestartBtn.disabled = false;
    spawnTBtn.disabled = !onSpawnTDummy;
    clearTBtn.disabled = !onClearTDummies || dummyCount === 0;
  };

  ctBtn.addEventListener('click', () => {
    onSetTeam(3);
    sync();
  });
  tBtn.addEventListener('click', () => {
    onSetTeam(2);
    sync();
  });
  nextBtn.addEventListener('click', () => {
    onStartNextRound();
    sync();
  });
  stageResetBtn.addEventListener('click', () => {
    onResetCurrentStage();
    sync();
  });
  mapRestartBtn.addEventListener('click', () => {
    onRestartMap();
    sync();
  });
  const control = (action: RoundControlAction): void => {
    onControlRound?.(action);
    sync();
  };
  endBtn.addEventListener('click', () => control({ kind: 'end' }));
  skipFreezeBtn.addEventListener('click', () => control({ kind: 'skip-freeze' }));
  pauseBtn.addEventListener('click', () => control({ kind: 'toggle-pause' }));
  godBtn.addEventListener('click', () => {
    options.onToggleInvulnerability();
    sync();
  });
  subTimeBtn.addEventListener('click', () => control({ kind: 'add-time', seconds: -30 }));
  addTimeBtn.addEventListener('click', () => control({ kind: 'add-time', seconds: 30 }));
  applyCvarBtn.addEventListener('click', () => {
    const entries: Array<[HTMLInputElement, 'mp_roundtime' | 'mp_freezetime' | 'mp_round_restart_delay']> = [
      [roundTimeInput, 'mp_roundtime'],
      [freezeTimeInput, 'mp_freezetime'],
      [endDelayInput, 'mp_round_restart_delay'],
    ];
    for (const [input, name] of entries) {
      const value = Number(input.value);
      if (input.value.trim() !== '' && Number.isFinite(value) && value >= 0) onControlRound?.({ kind: 'cvar', name, value });
    }
    sync();
  });
  spawnTBtn.addEventListener('click', () => {
    onSpawnTDummy?.();
    sync();
  });
  clearTBtn.addEventListener('click', () => {
    onClearTDummies?.();
    sync();
  });

  sync();

  return {
    sync,
    dispose(): void {
      host.innerHTML = '';
    },
  };
}
