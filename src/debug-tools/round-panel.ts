/** 仅 debug 使用的回合与关卡调试子面板（下一回合 / 复原当前关 / 原地重载地图归零）。 */
import type { RoundState } from '../ts-shared/gameplay/round-controller.js';
import type { InventoryItem } from '../ts-shared/gameplay/weapon-state.js';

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
  onSetTeam: (team: number) => boolean;
  onStartNextRound: () => boolean;
  onResetCurrentStage: () => boolean;
  onRestartMap: () => boolean;
  getTDummyCount?: () => number;
  onSpawnTDummy?: () => number;
  onClearTDummies?: () => number;
}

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
  host.append(title, statusEl, itemsEl, teamRow, btnRow, botRow);

  const sync = (): void => {
    const snap = getSnapshot();
    const team = getTeam();
    ctBtn.classList.toggle('active', team !== 2);
    tBtn.classList.toggle('active', team === 2);
    const dummyCount = getTDummyCount ? getTDummyCount() : 0;
    clearTBtn.textContent = dummyCount > 0 ? `清空 T 人物 (${dummyCount})` : '清空 T 人物';
    if (!snap) {
      statusEl.textContent = '载入地图后可切换阵营、回合、复原当前关或原地重载归零';
      itemsEl.textContent = '';
      ctBtn.disabled = true;
      tBtn.disabled = true;
      nextBtn.disabled = true;
      stageResetBtn.disabled = true;
      mapRestartBtn.disabled = true;
      spawnTBtn.disabled = true;
      clearTBtn.disabled = true;
      return;
    }
    const { state, levelCounter } = snap;
    const phaseText = PHASE_LABEL[state.phase];
    const timerText = state.phase === 'freeze'
      ? `冻结 ${Math.ceil(state.freezeRemaining)}s`
      : state.phase === 'ended'
        ? `重开 ${Math.ceil(state.roundEndRemaining)}s`
        : state.roundTime > 0
          ? `剩余 ${formatTime(state.roundRemaining)}`
          : '不限时';
    const levelText = levelCounter !== null ? ` · 关卡计数 ${levelCounter}` : '';
    const hpText = getHealth ? ` · HP ${getHealth()}` : '';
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
