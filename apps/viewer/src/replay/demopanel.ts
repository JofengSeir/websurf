/**
 * Source 录像（`.dem`）专用面板。
 *
 * 与「录像」页（`.replay` / Shavit 计时赛）**分开**：`.dem` 能给出的东西与 `.replay` 不同 ——
 * 前者有地图名、时长、tick 率、字符串表、类别基线、玩家名单（`player_info_s`），但**玩家逐帧位姿
 * 只在少数帧可见**（坐标主要靠增量下发，且本工程实体流尚未逐位对齐）；后者是定长采样、位姿完整。
 * 因此本面板的看板不是「轨迹列表 + 播放控制」，而是**时间线 + 玩家标注**：把每位玩家在上场时间轴
 * 上占的区间画出来，点选某位玩家即展开其全部已知信息。
 *
 * 数据来源：`parseSourceDemo()` 的 `DemoParseResult`（`playerInfos` 为按 `player_info_s` 布局解出的
 * 玩家信息，`players` 为采到的玩家类轨迹）。信息不足时**如实留白并注明原因**，不做猜测填充。
 *
 * 入口只收 Source `.dem`：`load` 先按内容复核（`apps/viewer/src/core/filekind.ts`），
 * 选到 `.replay` / `.bsp` 时经 `onForeignFile` 交回 `apps/viewer/src/app.ts` 的 `routeFile` 改送，
 * 本面板不解析任何非 `.dem` 文件。
 */

import { isPlayerClass, parseSourceDemo, type DemoParseResult, type DemoPlayerInfo, type PlayerTrack } from './demo/demo.js';
import {
  CHAT_KINDS,
  CHAT_KIND_HINT,
  CHAT_KIND_LABEL,
  CHAT_RULE_HINT,
  classifyChatDetailed,
  countByKind,
  countFallback,
  filterChat,
  parseChatRecord,
  recordJumpSeconds,
  type ChatKind,
} from './demo/chatkind.js';
import { userinfoTimeline } from './demo/net.js';
import { decodePlayerInfoRecords, type PlayerSample } from './demo/demo.js';
import { buildAliasRegistry, normalizeName, type AliasRegistry } from './identity.js';
import { buildSessions } from './demo/sessions.js';
import { trackToClip } from './democlip.js';
import { TRACK_PALETTE } from './tracks.js';
import { FILE_KIND_LABEL, sniffFileKind } from '../core/filekind.js';
import type { Clip, RuleConfig } from './types.js';

/** 名称时间线里的一条「某槽位在某 tick 的名字」事件（预解码后的结果，不再保留原始字节）。 */
interface SlotNameEvent {
  tick: number;
  slot: number;
  name: string;
  guid: string;
  userId: number;
  isBot: boolean;
}

/**
 * userinfo 名称时间线的**预解码索引**（载入后不变）。
 *
 * 为什么需要：`nameAtSlot` / `nameAndGuidAtSlot` / `accountNames` 原先每次调用都从头遍历全部
 * `userinfoTimeline` 快照，并把每个条目的字节**重新解码**一遍（每次 new TextDecoder + 拆 132B 记录）。
 * 这三个函数在帧循环里被按玩家逐个调用（`refreshNames`），真录像上万快照时就是每帧上万次解码；
 * 载入时解一次、按槽位分桶 + 二分查找即可，语义（取最后一个 <= tick 的事件）完全不变。
 */
interface SlotNameIndex {
  /** 槽位 → 该槽位的全部名称事件（按快照顺序，tick 单调不减）。 */
  bySlot: Map<number, SlotNameEvent[]>;
  /** 同 `bySlot`，但只收「条目键号 == 记录槽号」的事件（`nameAndGuidAtSlot` 的旧口径）。 */
  byKeyedSlot: Map<number, SlotNameEvent[]>;
  /** guid → userinfo 里见过的名字（别名表用；与旧 `accountNames()` 同口径）。 */
  accounts: Map<string, Set<string>>;
}

/** 二分：`list` 中最后一个 `tick <= atTick` 的下标；没有则 -1。 */
function lastAtOrBefore(list: SlotNameEvent[], atTick: number): number {
  let lo = 0;
  let hi = list.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].tick <= atTick) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** 一位玩家在面板上的完整呈现数据：身份信息 + 其轨迹统计 + 在时间轴上的区间。 */
interface DemoPlayerRow {
  info: DemoPlayerInfo;
  /** 该玩家的轨迹（没有时为 null —— 实体流未对齐时采不到位姿）。 */
  track: PlayerTrack | null;
  /** 时间轴区间（秒），无轨迹时为 `null`。 */
  span: { from: number; to: number } | null;
  /** 轨迹汇总（帧数 / 跨度 / 队伍 / 生命 / 阵亡）；无轨迹时为 `null`。 */
  facts: TrackFacts | null;
}

/** 一个数值夹在区间内。 */
function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 把同一身份的多次在场并成**互不重叠的区间列表**（按起始升序）。
 *
 * 只并「相邻或重叠」的段：真断开的两段必须留着断口 —— 那正是「进过一次服、退出、又进来」在
 * 花名册与时间轴上唯一能被看见的形态（owner 实测 `LuoXuan` 就是这样）。合并时保留**先到的那段的
 * 实体号**（跳转要落到「此刻这一段」的那条轨迹上；同一段里实体号相同，取哪个都一样）。
 */
function mergeSpans(list: Array<{ from: number; to: number; entity: number }>): Array<{ from: number; to: number; entity: number }> {
  const sorted = [...list].sort((a, b) => a.from - b.from);
  const out: Array<{ from: number; to: number; entity: number }> = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    // `>=` 而不是 `>`：相邻（上一段结束 = 下一段开始）也算连续，不画一条零宽断口
    if (last && s.from <= last.to) {
      last.to = Math.max(last.to, s.to);
      continue;
    }
    out.push({ from: s.from, to: s.to, entity: s.entity });
  }
  return out;
}

/**
 * 一条采样是不是**观察/未分配**状态（team 0 = 未选阵营、1 = 观察者）。
 *
 * 为什么要单独一个判据并到处用：观察期间玩家实体的位姿是**镜头跟着别人**，不是他本人在走
 * —— 算运动量、算世界跨度、自动跟随挑人**都必须把这段排除**。实测（T-707）：
 * boreas2 里 98% 时间在观察的 `GenShinEnjoyer8267`，原始跨度 46638 HU，排除观察后只剩 **237** HU，
 * 而他的原始值还是全场最大 ⇒ 自动跟随会优先锁上他。
 */
function isObserveSample(p: PlayerSample): boolean {
  return p.team === 0 || p.team === 1;
}

/** Source 队伍号 → 显示标签（CS:S：0 未分配、1 观察者、2 T、3 CT）。 */
function teamLabel(team: number | null | undefined): string {
  switch (team) {
    case 1:
      return '观察者';
    case 2:
      return 'T';
    case 3:
      return 'CT';
    case 0:
      return '未分配';
    default:
      return '—';
  }
}

/**
 * 一条轨迹的**运动 + 生命体征**汇总：全部取自采样里已有的字段，不做推算。
 *
 * - `distance` / `yawRange`：世界跨度与朝向跨幅（运动量，自动跟随挑人时也用它）；
 * - `teams`：录像里下发过的队伍号（`PlayerSample.team`，去重升序）——`.dem` 的
 *   `m_iTeamNum` 逐帧在发，但此前没有任何消费点；
 * - `hp`：生命值区间（`PlayerSample.health`）；
 * - `deaths`：**阵亡时刻**（秒，整场口径）。判据取两条的并集并去重：`lifeState` **进入**「已死(2)」
 *   （`0 = 存活 / 2 = 已死`；实测本仓夹具：#2/#3/#4/#7 全程 `200/0`，#5 在 tick 49132 落到 `2/2`、
 *   tick 50918 回到 `200/0` —— 方向写反就把复活记成阵亡），或 `health` 从 >0 落到 ≤0；
 *   两条不保证同一条下发，单独用都会漏（同一 tick 只记一次）。
 * - `deadFrames`：判为已死（`lifeState === 2` 或生命值 ≤0）的采样条数。
 */
interface TrackFacts {
  frames: number;
  distance: number;
  yawRange: number;
  /**
   * **本人走位跨度**（世界包围盒对角线，HU）：只取**非观察**采样的包围盒。
   *
   * 与 `distance` 的分工：`distance` 是沿走位累加的路径长度，这里是活动范围的对角线 ——
   * 自动跟随靠它分辨「全程挂机的录制机器人」与「真的在动的人」（见 `apps/viewer/src/app.ts`
   * 的 `MOVING_MIN`）。T-726 起由本汇总统一给出：原先它在 `presenceWindows` 里另算一遍，
   * 而花名册行取的是**整条轨迹**的粒度 ⇒ 同一实体被多身份共用时几行的读数一字不差。
   */
  extent: number;
  teams: number[];
  hp: { min: number; max: number } | null;
  deaths: number[];
  deadFrames: number;
  /**
   * **死亡后的自由视角**时长（秒，时间加权，口径同 `observeSeconds`）。
   *
   * 为什么要单独一档（T-714，owner 2026-10-16 裁定「分开标注」）：死后 `m_iTeamNum` 仍是 2/3、
   * 不算 `team 0/1`，但那段位姿同样**不是本人走位**（是死后镜头的自由观察）。
   * 它与 `observeSeconds` 是**同一批采样的两个视角**（死后挂观察的人两边各计一次），
   * 故只作标注，**不**改动 `distance` / `yawRange` 的既有口径。
   */
  deadSeconds: number;
  /** **观察/未分配**的采样条数（`team === 0` 未选阵营 / `1` 观察者）。 */
  observeFrames: number;
  /**
   * 这些采样点覆盖的**总时长（秒）**与其中观察/未分配的时长 —— 占比一律用这两个数算。
   *
   * 为什么不能用条数算占比（T-713 实测）：`playerPosed` 模式下采样是**事件驱动**的，
   * 隔一条的中位间隔只有 2 tick，但同一条轨迹里最大空档可达 **171370 tick**（半场）。
   * 同一实体按条数算是「观察 47%」、按时间加权只有 **7%** —— 条数会被"某段时间更新密集"
   * 带偏，所以花名册的「观察时段 N%」必须按时间加权。
   */
  seconds: number;
  observeSeconds: number;
}

/**
 * 从一条轨迹的采样里切出落在 `ranges`（升序、互不重叠）内的采样段，追加到 `out`。
 *
 * 采样按 tick 升序 ⇒ 一趟扫描即可；某个区间内一条采样都没有时**不追加**任何段
 * （不拿别人的数据顶替这一段）。
 */
function collectSegments(
  samples: ReadonlyArray<PlayerSample>,
  ranges: ReadonlyArray<{ from: number; to: number }>,
  out: PlayerSample[][],
): void {
  let k = 0;
  for (const r of ranges) {
    const seg: PlayerSample[] = [];
    while (k < samples.length && samples[k].tick < r.from) k++;
    while (k < samples.length && samples[k].tick <= r.to) {
      seg.push(samples[k]);
      k++;
    }
    if (seg.length > 0) out.push(seg);
  }
}

/**
 * **一份采样集合的运动 + 生命体征汇总 —— 全仓唯一实现**（花名册行与详情都走这里）。
 *
 * `segs` 是**互不重叠、按时间升序**的采样段列表：每段来自**一条轨迹的一段在场区间**。
 * 段与段之间不算位移、不算时长（中间那段时间他不在场，那些采样是别人的）；一个身份先后占过
 * 多个实体时，段可以来自**不同轨迹** —— 段列表就是「这个人自己的采样」的完整表达（T-726）。
 *
 * @param tickInterval 秒/tick（= 头部 `playbackTime / playbackTicks`），用于把 tick 换算成秒。
 */
function factsFromSegments(segs: ReadonlyArray<PlayerSample[]>, tickInterval: number): TrackFacts | null {
  if (segs.length === 0) return null;
  // 段可能来自不同轨迹 ⇒ 按起始 tick 排一次，`deaths` 才是升序的
  // （其余读数都与顺序无关：极值、集合、求和、逐段位移）
  const ordered = [...segs].sort((a, b) => a[0].tick - b[0].tick);
  const bmin = [Infinity, Infinity, Infinity];
  const bmax = [-Infinity, -Infinity, -Infinity];
  let ylo = Infinity;
  let yhi = -Infinity;
  let ownFrames = 0;
  const teams = new Set<number>();
  let hpMin: number | null = null;
  let hpMax: number | null = null;
  let deadFrames = 0;
  let deadSeconds = 0;
  let observeFrames = 0;
  let totalSeconds = 0;
  let observeSeconds = 0;
  let frames = 0;
  const deaths: number[] = [];
  const deathTicks = new Set<number>();
  for (const s of ordered) {
    frames += s.length;
    for (let i = 0; i < s.length; i++) {
      const p = s[i];
      // 观察时段的位姿是**镜头跟着别人**：既不算他的走位（包围盒 / 朝向 / 位移），
      // 也不算「本人操作」的采样条数 —— 实测一位 98% 时间在观察的人，排除后跨度 46638 → 237 HU（T-707）
      if (!isObserveSample(p)) {
        ownFrames++;
        for (let k = 0; k < 3; k++) {
          const v = p.pos[k];
          if (v < bmin[k]) bmin[k] = v;
          if (v > bmax[k]) bmax[k] = v;
        }
        if (p.yaw < ylo) ylo = p.yaw;
        if (p.yaw > yhi) yhi = p.yaw;
      }
      if (p.team !== null) teams.add(p.team);
      // **每条采样代表它到下一条之间的时长**（段内最后一条沿用本段前一段的间隔）——占比按时间加权
      const dur = (i + 1 < s.length ? s[i + 1].tick - p.tick : i > 0 ? p.tick - s[i - 1].tick : 0) * tickInterval;
      if (dur > 0) totalSeconds += dur;
      if (isObserveSample(p)) {
        observeFrames++;
        if (dur > 0) observeSeconds += dur;
      }
      if (p.health !== null) {
        hpMin = hpMin === null ? p.health : Math.min(hpMin, p.health);
        hpMax = hpMax === null ? p.health : Math.max(hpMax, p.health);
        if (p.health <= 0 || p.lifeState === 2) {
          deadFrames++;
          // 死后自由视角的时长：与 `observeSeconds` 同一套「每条采样代表它到下一条之间的时长」
          if (dur > 0) deadSeconds += dur;
        }
      }
      if (i > 0) {
        const prev = s[i - 1];
        const byLife = prev.lifeState !== 2 && p.lifeState !== null && p.lifeState === 2;
        const byHp = (prev.health === null || prev.health > 0) && p.health !== null && p.health <= 0;
        if ((byLife || byHp) && !deathTicks.has(p.tick)) {
          deathTicks.add(p.tick);
          deaths.push(p.tick * tickInterval);
        }
      }
    }
  }
  let distance = 0;
  for (const s of ordered) {
    for (let i = 1; i < s.length; i++) {
      // 观察时段的位移不算他的（镜头在跟别人）；两侧任一为观察态就跳过这一步
      if (isObserveSample(s[i - 1]) || isObserveSample(s[i])) continue;
      const a = s[i - 1].pos;
      const b = s[i].pos;
      distance += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
  }
  return {
    frames,
    distance,
    // 一条「本人操作」的采样都没有（全程观察）时朝向跨幅无定义 ⇒ 记 0，不写 -Infinity
    yawRange: ownFrames > 0 ? yhi - ylo : 0,
    extent:
      ownFrames > 0 ? Math.round(Math.hypot(bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2])) : 0,
    teams: [...teams].sort((a, b) => a - b),
    hp: hpMin === null || hpMax === null ? null : { min: hpMin, max: hpMax },
    deaths,
    deadFrames,
    deadSeconds,
    observeFrames,
    seconds: totalSeconds,
    observeSeconds,
  };
}

/**
 * 一整条轨迹的汇总（= 把这个实体的全部采样当一段）—— 用于「身份没有切出在场段」或
 * 「按实体而非身份看」的场合（`buildRows` / `jumpTo` 的整条口径）。
 *
 * @param tickInterval 秒/tick（= 头部 `playbackTime / playbackTicks`）。
 */
function trackFacts(track: PlayerTrack, tickInterval: number): TrackFacts | null {
  if (track.samples.length === 0) return null;
  return factsFromSegments([track.samples], tickInterval);
}

/**
 * **一个身份自己的读数** —— 按它自己的在场区间逐段裁切，并跨轨迹合并（T-726）。
 *
 * 为什么必须这么取（T-719 的剩余半环，T-726 收口）：位姿按**实体**存，而花名册一行 = 一个**身份** ——
 * 同一实体先后被三个人占用时（boreas2 槽 4 实测），取整条实体轨迹会让那几行的队伍 / 阵亡 /
 * 观察时段 / 死后自由视角**一模一样**；反过来，一个身份也可能先后占过多个实体
 * （`spans[i].entity` 各不相同）⇒ 逐段取「该段那条轨迹」再合并，才是这个人自己的读数。
 *
 * `tracks` 是**可用视角**的轨迹表（`DemoPanel.viewTracks()`，过滤口径同 `presenceWindows`）——
 * 花名册行与详情传同一张表，两处口径才不会分叉。区间内一条采样都没有时返回 `null`
 * （如实留白，不拿别人的数据顶替）。
 */
function trackFactsAcross(
  tracks: ReadonlyMap<number, PlayerTrack>,
  spans: ReadonlyArray<{ from: number; to: number; entity: number }>,
  tickInterval: number,
): TrackFacts | null {
  // 逐实体分组：同一实体的多段用一趟扫描切（`spans` 已按起点升序且互不重叠）
  const rangesByEntity = new Map<number, Array<{ from: number; to: number }>>();
  for (const s of spans) {
    const list = rangesByEntity.get(s.entity);
    if (list) list.push({ from: s.from, to: s.to });
    else rangesByEntity.set(s.entity, [{ from: s.from, to: s.to }]);
  }
  const segs: PlayerSample[][] = [];
  for (const [entity, ranges] of rangesByEntity) {
    const track = tracks.get(entity);
    if (!track || track.samples.length === 0) continue;
    collectSegments(track.samples, ranges, segs);
  }
  return factsFromSegments(segs, tickInterval);
}

/** 面板与 3D 场景的挂钩：选中一条有轨迹的对象时把它变成可播放的轨道并切到对应视角。 */
export interface DemoPanelOptions {
  /** 取当前规则（与「录像」页同一套，保证变换/配色一致）。 */
  rule?: () => RuleConfig;
  /** 收到轨道：外部负责 `addTrack` / 替换并切视角。返回是否成功。 */
  onClip?: (clip: Clip) => void;
  /**
   * 载入入口收到**不是 `.dem`** 的文件时把原文件转发出去（由 `apps/viewer/src/app.ts` 的
   * `routeFile` 按内容改送到对应页面）。未提供该回调时只在看板上写一条错误文案、不做解析。
   */
  onForeignFile?: (file: File) => void;
  /** 无法提供位姿时的提示出口。 */
  onNotice?: (text: string) => void;
  /** 面板自己的文件框选中文件后，交给 app 的 `routeFile`（与拖放走同一条入口，才能先清 tab 状态）。 */
  onRequestLoad?: (file: File) => void;
  /** 载入后把秒/tick 交给时间轴（逐 tick 微调按钮用它）。 */
  onTickRate?: (secPerTick: number) => void;
  /**
   * 取当前播放位置的 **tick**（秒 × tick 率）。用于**名称轮换**：记录机器人共用同一人物、
   * 改名显示当前记录的关卡 ⇒ 名字是时变属性，必须按当前 tick 取，而不是取最后一张快照。
   */
  currentTick?: () => number;
  /** **.dem 载入成功**后调用：外部据此放出胶片进度条（不必等建出轨道）。 */
  onLoaded?: () => void;
  /**
   * **解析完成 / 清空**时把产物推给**录像信息条**（`apps/viewer/src/ui/demometa.ts` 的 `DemoMetaStrip`）。
   * 解析失败或换文件时传 `null`，条上不留上一份录像的旧事实。
   *
   * 为什么走回调而不是面板自己画：条子在**底部 dock**（会话容器的一层），面板的 DOM 在侧栏里；
   * 两者不同容器，由 `apps/viewer/src/app.ts` 接线 —— 与记录侧「`ReplayMetaPanel` 归会话、
   * 数据由 app 的 `sync` 推」是同一套分工。
   */
  onParsed?: (result: DemoParseResult | null, file: File, rosterCount: number) => void;
  /** **悬停花名册某一行**时回调该行的活跃区间（秒，**多段全给**）；移开传 null。时间轴据此在条上临时画区间。 */
  onHoverSpan?: (spans: Array<[number, number]> | null) => void;
  /**
   * **点了一个「过关记录」行** ⇒ 跳到那一跑（`toSec` = 会话内秒，已算好「播报时刻 − 用时 − 5 秒缓冲」）。
   *
   * `announceSec` 是这一行的会话内秒（= 播报时刻，区间带的右端）、`player` / `level` / `durationSec` 一并给出来，让 app 侧能顺手把视角切到过的那个人
   * （名字重复很少见，按名字认人足够；认不出来就只跳时间、不动视角）。
   */
  /** 跳到这一跑的起点（旧入口，保留兼容；新 UI 的灰色时间改为跳消息本身）。 */
  onRecordJump?: (toSec: number, announceSec: number, player: string, level: string, durationSec: number) => void;
  /** 行尾按钮：把这一跑标进进度条并跳到它的起点（owner 2026-10-16：不再叫「扣减」）。 */
  onRecordSpan?: (toSec: number, announceSec: number, player: string, level: string, durationSec: number) => void;
  /**
   * **让面板能动播放头**（T-715）：点花名册一行时，若播放头不在该身份的任何区间内，
   * 要跳到「下一段开头」（没有下一段则回第一段开头）。面板不持有播放器，故开这个通道。
   */
  onSeek?: (sec: number) => void;
  /**
   * **消息过滤（四个类别勾选框）变了** ⇒ 通知外部按新的可见集合重推一次消息。
   *
   * 浮层（`apps/viewer/src/ui/chatoverlay.ts`）吃的是同一份消息，过滤要一起生效：
   * 面板只负责算出「过滤后还剩哪些」并通报，谁消费谁自己取。
   */
  onChatFilter?: () => void;
  /**
   * **按人物切换 tick 点**（`entity` = 实体号，`on` = 是否显示）。
   *
   * tick 点原先是「录像」页与「录像」页**共用的一个全局开关**，在一边关掉另一边也跟着没，
   * 所以改为**每个人物一份设置**，入口放在本面板的详情里（owner 要求）。
   */
  onTickToggle?: (entity: number, on: boolean) => void;
  /**
   * **「与视角绑定的那个人」的显示名变了**时回调。`.dem` 的记录机器人会随关卡改名，而信息条
   * 显示的是跟随轨道的名字（建轨道那一刻定死）⇒ 外部据此改名并刷新信息条，否则名字会冻住。
   */
  onWhoName?: (entity: number, name: string) => void;
}

/** Source 把实体号 1..64 留给玩家槽位；更大的实体号是地图物件 / NPC，不是「人物视角」。 */
const MAX_PLAYER_ENTITY = 64;

/**
 * 花名册「算得上一条可用视角」的最小采样帧数。低于它的轨迹切过去看不出动作，不该当作可选视角。
 * 口径与 `presenceWindows` / `fastestAt` 一致（后者用 2，此处用 50）。
 */
const ROSTER_MIN_SAMPLES = 50;

/**
 * 文件大小的可读写法（看板右上角那一格）：小于 1 MB 用 KB，否则 MB（一位小数）。
 * 只服务于展示，不参与任何解析判断。
 */
function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** 花名册行：一次在场（占用会话）或一条可用轨迹，二者合并后的呈现单位。 */export interface RosterRow {
  key: number;
  name: string;
  /**
   * 这个人在录像里出现过的**全部写法**（本行当前显示名 + 聊天/连接行里同账号的其它名字）。
   *
   * 存在的理由：服务器会给玩家改名（实测同一个 `[U:1:1142669713]` 在 userinfo 里叫「她不一样」，
   * 而聊天里是带服务器前缀的 `[yuzusoft] GalgameEnjoyer1337`），只显示一个名字会让人以为名单里少了一个人。
   * 只登记**能连到账号**的名字（连接行的 SteamID 或与 userinfo 名字完全一致），连不上的另见详情里的说明。
   */
  aliases: string[];
  /** 真账号的 guid（bot / 无 userinfo 的行为空串）；用户手工并入名字时用它当键。 */
  guid: string;
  /** 观察/未分配的采样条数与该行统计用的总采样条数（比例见 `sampledFrames`；0 表示没统计到）。 */
  observeFrames: number;
  sampledFrames: number;
  /** 时长口径（秒）：观察占比用它算，避免采样密度带偏（见 `TrackFacts.seconds`）。 */
  seconds: number;
  observeSeconds: number;
  /** **死亡后自由视角**时长（秒），与 `observeSeconds` 分开标注（T-714；两者可能重叠，见 `TrackFacts`）。 */
  deadSeconds: number;
  isBot: boolean;
  /**
   * 该行是不是**真账号**（依据：`userinfo` 更新流里出现过 **非空且不是 `BOT`** 的 guid）。
   *
   * 为什么不能拿 `!isBot` 当「真人」：录制机器人在观察者录像里**从不更新 `userinfo`**，它的行来自
   * 「可用轨迹」那一支、`isBot` 无从判定（实测取假），于是它会被自动跟随当成「第一位真人」并一路锁住 ——
   * 真人 `LuoXuan` 反而永远等不到视角（owner 实测「进度条滚到他第二次进来也没跟过去」的成因之一）。
   * 判据收窄成「见过真 guid」后：录制机器人不是真人，`LuoXuan` 是。
   */
  human: boolean;
  /**
   * 该行的**主实体号**：**点选跳转与轨迹配色**取它 —— 主实体 = 他**最早那一段**的实体，
   * 于是「点这个人」= 从头看他，不会被他采样最长的那一段拽到中途（owner 实测过那版的问题）。
   * 生命体征（`team` / `deaths`）另取**采样最长**的那段轨迹统计（数据更多，见 `roster`）。
   * 一行可对应多个实体（同一身份先后占过多个槽位，见 `entities` / `spans`）。
   */
  entity: number;
  /**
   * 该身份**占过的全部实体号**（升序，`entity` 必在其中）。
   *
   * 为什么会有多个：同一名真人可以先后占两个槽位（实测本仓夹具 `LuoXuan` 在槽 6 与槽 4 各出现一次），
   * 而花名册要回答的是「这段录像里有谁」——一个人一行。位姿是**按实体**存的，故跳转只能落到主实体，
   * 其余实体在详情里如实列出（`jumpTo` 只认实体号，不合并轨迹）。
   */
  entities: number[];
  /**
   * 该身份**逐次在场**的区间（tick，升序，相邻/重叠已并段）—— `entities` 是「占过哪些实体」，
   * 这里是「什么时候在、什么时候不在」。
   *
   * 为什么必须留着：身份合并（同一台机器人重连、同一名真人换槽）会把「中途退出又进来」抹成一段
   * 连贯在场 —— 于是花名册的区间条、时间轴上的人物叠加带都看不出那个缺口，自动跟随也会在
   * 他**第二段**进场时停在他的**第一段**实体上不动（owner 实测：要再点一次才切过去）。
   * 每段自带 `entity`：跳转要落到「此刻这一段」的那条轨迹上。
   */
  spans: Array<{ from: number; to: number; entity: number }>;
  /**
   * **连接区间**（会话口径，与位姿无关）：被踢的人在重连窗口里"连着但没出生"，`spans` 里没有段，
   * 这里仍算在场。`spans` 回答"能不能看他的位姿"，`connected` 回答"他在不在服务器上"。
   */
  connected: Array<{ from: number; to: number }>;
  from: number;
  to: number;
  moving: number;
  /**
   * 该行是否有可用位姿轨迹。
   *
   * 为什么必须区分：本工程实体流尚未逐位对齐，**多数玩家实体采不到位姿**（实测本仓夹具：整份
   * 录像只有 1 个实体出轨迹）。没有轨迹的人仍然要出现在花名册里 —— 花名册回答的是「这段录像里
   * 有谁」，而「能不能切过去看」是另一件事，由本字段如实分开标注。
   */
  hasTrack: boolean;
  /** 队伍标签（`PlayerSample.team` → `teamLabel`）；没轨迹 / 没下发过队伍时为 `'—'`。 */
  team: string;
  /** 该行区间内的阵亡次数（无轨迹时为 0）。 */
  deaths: number;
  /** 该身份在场期间被管理员踢出的次数（出自断开公告）。 */
  kicks: number;
}

/**
 * 「在场窗口」：一条实体轨迹的 tick 覆盖范围 + 它的生命体征汇总（花名册的候选行）。
 * 由 `presenceWindows()` 计算并缓存在 `presenceCache` 里（载入后不变）。
 */
interface PresenceWindow {
  slot: number;
  name: string;
  isBot: boolean;
  from: number;
  to: number;
  /**
   * **本人走位跨度**（非观察采样的世界包围盒对角线，HU）= 该轨迹 `trackFacts().extent`。
   *
   * 自动跟随靠它分辨「全程挂机的录制机器人」与「真的在动的人」（`apps/viewer/src/app.ts`
   * 的 `MOVING_MIN`）。T-726 起不再在这里另算，改由读数汇总一并给出。
   */
  moving: number;
  /**
   * 该窗口对应的**轨迹本身**。
   *
   * 为什么把轨迹带在窗口里（T-726）：花名册行与详情要按**该身份自己的在场区间逐段裁切**读数，
   * 裁切用的正是这些轨迹（`trackFactsAcross`）；带的是引用，不复制采样。
   */
  track: PlayerTrack;
  team: number | null;
  deaths: number;
  /** 观察/未分配的采样条数与总采样条数（条数口径，仅留档；占比请用下面的秒数）。 */
  observeFrames: number;
  sampledFrames: number;
  /** 该窗口覆盖的时长（秒）与其中观察/未分配时长 —— 占比一律按这两个数算（见 `TrackFacts.seconds`）。 */
  seconds: number;
  observeSeconds: number;
  /** 其中**死亡后自由视角**的时长（秒）；与 `observeSeconds` 分开标注（T-714）。 */
  deadSeconds: number;
}

/** 「占用会话」：一个槽位一次「进服 → 换人/退场」（由 `occupancySessions()` 计算并缓存）。 */
interface OccupancySession {
  slot: number;
  name: string;
  /** `player_info_s` 的 guid（`BOT` = 服务器机器人；解码失败为空串）。花名册按它判身份。 */
  guid: string;
  isBot: boolean;
  from: number;
  to: number;
  /** 会话是怎么结束的：下一条 userinfo / 断开公告（`被管理员踢出` 等）/ 片尾。 */
  endReason?: string;
  /** 该次结束是断开公告给出的（而不是被下一条 userinfo 截断）⇒ 可精确到秒。 */
  fromDisconnect?: boolean;
}

/**
 * 详情面板的**取值主体**：一个身份，以及**只属于它**的那些读数。
 *
 * 为什么需要这个中间层（T-719）：位姿按**实体**存，而花名册一行 = 一个**身份** —— 同一实体先后被
 * 三个人占用时，按实体号回查只会拿到「第一条同实体的行」和整条实体轨迹的读数（实测两人读数一字不差）。
 * 现在 `jumpTo` 每次都以「用户点的那一行」为主体、按它自己的 `spans` 裁切统计，再交给 `renderDetail`。
 */
interface DetailSubject {
  /** 身份名：用户点的那一行为准；没有点时用该身份自己的账号名。 */
  name: string;
  /** 实际要看的实体号（可以是该身份的另一段占用）。 */
  entity: number;
  slot: number;
  userId: number;
  guid: string;
  isBot: boolean;
  track: PlayerTrack | null;
  /** 按 `spans` 裁切后的队伍 / 生命 / 阵亡；区间里没有任何采样时为 `null`。 */
  facts: TrackFacts | null;
  /** 该身份自己的在场区间（tick，升序）；空 = 没切出段（那时 `facts` 是整条轨迹口径）。 */
  spans: Array<{ from: number; to: number; entity: number }>;
  /** 该身份占过的全部实体号（供「同一身份另有实体」那一行）。 */
  entities: number[];
  /**
   * 主体来自哪条花名册行（回查得到时）。
   *
   * 为什么留着它：自动跟随是**按实体号**换绑的（`apps/viewer/src/app.ts` 的 `pickEntity(seg.entity)`），
   * 而同一实体可以被多条身份行共用 —— 不留住「现在看的是谁」，逐帧换绑就会把主体换成同实体的
   * 另一个人（浏览器实测：点「？！刚刚？！」后详情又跳回「西绪弗斯」）。
   */
  identity: RosterRow | null;
}
export class DemoPanel {
  private readonly opts: DemoPanelOptions;
  /**
   * **当前录像轨道的真实配色**（由 `app.ts` 在建/换轨道后写入）。
   *
   * 为什么不能自己算：轨迹颜色是 `TrackList` 按**轨道下标**取模分配的，**与实体号无关** ——
   * 录像只占一条轨道，它的颜色是固定的；早先我按实体号另算一套色板，于是看板上的点
   * 与 3D 里那条轨迹**永远对不上**（owner 实测「还是乱的」）。这里改成**如实取那条轨道的色**。
   */
  private trackColor: number | null = null;
  /** 最近一次被"点选/跟随"的实体号（详情名牌与信息条都以它为准）。 */
  private lastPickedEntity: number | null = null;
  /** 最近一次向外部通报的名字（去重用）。 */
  private lastReportedName = '';

  /** 由 `app.ts` 在录像轨道建立/替换后调用，写入其真实配色并重渲染详情。 */
  setTrackColor(color: number): void {
    if (this.trackColor === color) return;
    this.trackColor = color;
    this.renderDetail();
  }

  /** **按人物**记住「tick 点已关闭」的实体号（默认全部显示 ⇒ 只记关闭的那些）。 */
  private readonly tickOff = new Set<number>();
  private readonly root: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly meta: HTMLElement;
  private readonly track: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly note: HTMLElement;
  /** 对话区容器（录像内的文本消息）。 */
  private readonly chat: HTMLElement;
  /** 消息过滤的四个勾选框（`renderChat` 里顺带刷新每类的实时条数）。 */
  private readonly chatFilter: HTMLElement;
  /** 「档案里连不到账号的名字」提示行（T-717）；元素缺失时静默跳过。 */
  private aliasHint: HTMLElement | null = null;
  /**
   * **详情面板当前读的身份**（不是「当前跟随的实体」）。
   *
   * 为什么不能只按实体号回查（T-719）：同一实体可能被多条身份行共用（boreas2 实测西绪弗斯与
   * GenShinEnjoyer8267 都用过实体 #6）—— ① 按实体号在 `rows` 里 findIndex 只会拿到**第一条**同实体的
   * 条目，点第三条仍是第一条的名字；② 区间与生命体征取整条实体轨迹，同一实体的几行读数一模一样。
   * 现在每次跳转都以「用户点的那一行」为主体（自动跟随 / 过关记录跳转则按实体号回查身份）。
   */
  private detailSubject: DetailSubject | null = null;
  /**
   * 四个类别里**被勾选要过滤掉**的那些（缺省全不勾 = 一条都不滤）。
   * 语义按 owner 的说法：「过滤掉…相关的」——**勾上 = 不显示这一类**。
   */
  /**
   * 过滤勾选：`true` = **只看这一类**（owner 2026-10-16 定）。
   * 全不勾 = 全勾 = 默认全显示；只有勾了一部分时才真的过滤（见 `chatAllow()`）。
   */
  /** 身份别名表（解析完成后建，见 `accountNames`）。 */
  private aliases: AliasRegistry = { namesByGuid: new Map(), guidByName: new Map(), unlinkedNames: new Set() };

  private chatOnly: Record<ChatKind, boolean> = { chat: false, join: false, announce: false, record: false };
  private rows: DemoPlayerRow[] = [];
  private result: DemoParseResult | null = null;
  private duration = 0;
  /** 全程总 tick 数（进度条的刻度基准；currentTick 也按同一 tick 口径）。 */
  private totalTicks = 1;
  private selected = -1;
  /** 最近一次载入的文件：重复载入（例如换文件）时按它重来。 */
  private lastFile: File | null = null;
  /** 最近一次解析耗时（毫秒）—— 看板上如实报出来，用户据此判断这份录像「重不重」。 */
  private parseMs = 0;
  /**
   * 载入后**不变的**中间结果缓存（`load()` 起始处清空）。
   *
   * 为什么必须缓存：花名册由帧循环每帧经 `refreshRoster()` 重算，而 `presenceWindows()` 要为每个
   * 实体遍历其**全部采样**求包围盒（实测本仓夹具 373 条轨迹、最大的那条近 6 万采样）——
   * 不缓存就是每帧上千万次浮点运算，页面会肉眼可见地卡。
   */
  private presenceCache: PresenceWindow[] | null = null;
  /** 占用会话缓存（同上；`occupancySessions()` 的结果载入后不再变）。 */
  private sessionsCache: OccupancySession[] | null = null;
  /** 载入序号：连续放入两份 .dem 时，只有最后一次载入允许写 UI（防止先发后至的解析覆盖新文件）。 */
  private loadSeq = 0;
  /**
   * **花名册缓存**（载入后不变）。
   *
   * 为什么必须缓存（T-726）：行的读数现在按该身份自己的 `spans` **逐段裁切并跨轨迹合并**
   * （`trackFactsAcross`）—— 那是一趟采样扫描，而 `roster()` 被帧循环每帧调用
   * （`refreshRosterState` 刷新在线态）。不缓存就是每帧把所有身份的采样重扫一遍。
   * 行的每个字段都只依赖载入后不变的数据（区间、别名、读数；在线/离线由 `refreshRosterState`
   * 另按当前 tick 管），故整表缓存安全。
   */
  private rosterCache: RosterRow[] | null = null;
  /** 「可用视角」轨迹表缓存（`viewTracks()`；口径同 `presenceWindows`）。 */
  private viewTrackCache: Map<number, PlayerTrack> | null = null;
  /** 秒/tick（头部 `playbackTime / playbackTicks`）；`tickRate()` 是它的倒数。 */
  private tickInterval = 1 / 66;

  /** 名称时间线预解码索引（`load()` 解析完立即建；`reset()` 清空）。 */
  private nameIndex: SlotNameIndex | null = null;
  /** 对话区**渲染行**的会话秒（升序；`refreshChatState()` 的二分基础）。 */
  private chatTimes: number[] = [];
  /** 已点亮（`.dmp-chat-on`）的对话行数（增量刷新游标；暂停时它不变 ⇒ 零 DOM 写）。 */
  private chatLit = 0;

  constructor(root: HTMLElement, opts: DemoPanelOptions = {}) {
    this.opts = opts;
    this.root = root;
    root.innerHTML = `
      <div class="sec sec-load">
        <div class="sec-title">载入与看板</div>
        <div class="sec-body">
          <div class="dmp-load">
            <label class="filebtn" for="demoFile">载入录像（.dem）</label>
            <input id="demoFile" type="file" accept=".dem" />
            <span class="dmp-drop">也可以直接把 .dem 拖进窗口</span>
          </div>
          <div class="dmp-meta" id="demoMeta"><div class="dmp-empty">尚未载入录像</div></div>
          <div class="dmp-note" id="demoNote"></div>
        </div>
      </div>
      <div class="sec sec-roster">
        <div class="sec-title">详情与花名册</div>
        <div class="sec-body">
          <div class="dmp-detail" id="demoDetail"></div>
          <!-- **花名册必须落在这个 sec 里**：它原先渲染进「载入与看板」的 dmp-timeline，
               于是本节标题写着"花名册"、内容却是空的（owner 实测）。 -->
          <div class="dmp-roster-list" id="demoRoster" hidden></div>
        </div>
      </div>
      <div class="sec sec-chat">
        <div class="sec-title">对话</div>
        <div class="sec-body">
          <!-- 消息过滤（owner 要求）：四个类别各一个复选框，**勾上 = 这一类过滤掉（不显示）**。
               类别判据在 apps/viewer/src/replay/demo/chatkind.ts（纯函数，按真实语料定的顺序：
               进服 → 过关 → 服务器公告 → 玩家对话 → 兜底算公告）。
               这一行同时是**实时读数**：每个框后面跟「已隐藏 / 共几条」。 -->
          <div class="dmp-chat-filter" id="demoChatFilter"></div>
          <!-- 歧义名提示（T-717）：档案里连不到账号的名字如实列出 —— 只说明，不需要用户操作 -->
          <div class="dmp-alias-hint" id="demoAliasHint"></div>
          <!-- 录像内的文本消息（svc_Print / svc_StringCmd / svc_Disconnect，以及
               svc_UserMessage 的 SayText2——玩家聊天与 SourceMod 播报走它，
               由解析层按「控制字节边界 + UTF-8」解出可读文本）。
               **与时间轴绑定，但只做明暗**：已发生的行正常亮度、未发生的压暗（见 refreshChatState）；
               这一份是**完整留档**，不自动滚动、不设自己的滚动条 —— 「当前这一刻说了什么」贴在
               画面左下角的浮层上（ui/chatoverlay.ts，元素 #chatOverlay）。
               过关记录那几行会多一个「跳到这一跑」的按钮（见 renderChat）。
               本节类名 sec-chat 只作结构标记，布局不依赖它（面板仍是整列滚动）。
               注意：本段在模板字符串里，注释内一律不写反引号（否则会截断它）。 -->
          <div class="dmp-chat" id="demoChat"></div>
        </div>
      </div>`;
    this.input = root.querySelector<HTMLInputElement>('#demoFile')!;
    this.meta = root.querySelector<HTMLElement>('#demoMeta')!;
    this.track = root.querySelector<HTMLElement>('#demoRoster')!;
    this.detail = root.querySelector<HTMLElement>('#demoDetail')!;
    this.note = root.querySelector<HTMLElement>('#demoNote')!;
    this.chat = root.querySelector<HTMLElement>('#demoChat')!;
    this.chatFilter = root.querySelector<HTMLElement>('#demoChatFilter')!;
    this.aliasHint = root.querySelector<HTMLElement>('#demoAliasHint');
    this.buildChatFilter();
    // 注：**「运动优先（实验展平顺序）」开关已撤除**（owner：用不上了）。它当时只切换
    // `demo/tables.ts` 里的属性展平顺序实验分支（`SPROP_CHANGES_OFTEN` 排头还是排尾），
    // 默认路径本来就是「排头」，撤掉开关后该分支一并删除，属性展平只剩一条确定路径。
    // 参考解析器（tf2-demo-parser）输出 JSON：直接吃它的 `users` / `chat` —— 那是**已验证可用**的
    // Source 1 解码结果（我们的 .dem 实测出 12 个用户，含真人 `Mon3tr`）。本工程自己的解析尚未对齐，
    // 故先提供这条**能直接看到全部名单**的通道，同时保留 .dem 通道继续收敛。
    this.input.addEventListener('change', () => {
      const f = this.input.files?.[0];
      // 清空 value：再次选同一个文件也要触发 change；并且走 app 的 routeFile，和拖放同一条入口。
      this.input.value = '';
      if (!f) return;
      if (this.opts.onRequestLoad) this.opts.onRequestLoad(f);
      else void this.load(f);
    });
  }

  /**
   * 载入并解析一份 `.dem`。
   *
   * **先按内容复核**（`sniffFileKind`，不看扩展名）：不是 `.dem` 就交给 `onForeignFile`
   * 转发（`.replay` 会被改送到记录页、`.bsp` 会被当地图加载），本面板不解析它；
   * 确认是 `.dem` 后才开始解析。解析失败时只显示错误文本，不清空既有内容以外的状态。
   */
  /**
   * **清空本面板的载入态**（换文件 / 关标签前调用）。
   *
   * 为什么需要它：`load()` 只重置"载入后不变"的缓存，详情主体、花名册 DOM、对话区、别名表仍是上一份的；
   * 连续载入两份 .dem 时用户会看到旧详情/旧名单，误以为第二份没载入。这里把**结果与 DOM 一起清掉**，
   * 再走正式载入。
   */
  reset(): void {
    this.result = null;
    this.rows = [];
    this.selected = -1;
    this.lastFile = null;
    this.parseMs = 0;
    this.duration = 0;
    this.totalTicks = 0;
    this.presenceCache = null;
    this.sessionsCache = null;
    this.rosterCache = null;
    this.viewTrackCache = null;
    this.nameIndex = null;
    this.chatTimes = [];
    this.chatLit = 0;
    this.detailSubject = null;
    this.aliases = { namesByGuid: new Map(), guidByName: new Map(), unlinkedNames: new Set() };
    this.meta.textContent = '';
    this.detail.innerHTML = '';
    this.note.textContent = '';
    this.track.innerHTML = '';
    this.track.hidden = true;
    this.chat.innerHTML = '';
  }

  async load(file: File): Promise<void> {
    const seq = ++this.loadSeq;
    const kind = await sniffFileKind(file);
    if (seq !== this.loadSeq) return; // 这次载入已被后一次取代
    if (kind !== 'demo') {
      if (this.opts.onForeignFile) {
        // 去向与文案都归 `routeFile`（本面板不替它决定是记录页还是地图）
        this.opts.onForeignFile(file);
        return;
      }
      this.meta.textContent =
        `${file.name} 不是 ${FILE_KIND_LABEL.demo}文件（识别为 ${FILE_KIND_LABEL[kind]}）——本页只收 .dem`;
      return;
    }
    // **在 load 内部先做一次全量清空**：文件框（`#demoFile`）这条入口不经过 app 的 `routeFile`，
    // 之前只清缓存不清结果/DOM，第二份的解析与第一份的结果叠在一起（内存与 UI 都受影响）。
    // 清空放在这里，两条入口（拖放 / 文件框）就都走同一条路径。
    this.reset();
    this.lastFile = file;
    // 换文件即作废所有「载入后不变」的缓存（它们全是从上一份 `result` 里算出来的）
    this.presenceCache = null;
    this.sessionsCache = null;
    this.rosterCache = null;
    this.viewTrackCache = null;
    // 详情主体也随之作废：它引用的是上一份录像里的身份与区间
    this.detailSubject = null;
    this.meta.textContent = `解析中…（${file.name}，${(file.size / 1048576).toFixed(1)} MB）`;
    this.detail.innerHTML = '';
    this.note.textContent = '';
    this.track.hidden = true;
    let result: DemoParseResult;
    const t0 = performance.now();
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      if (seq !== this.loadSeq) return; // 等 buffer 期间又放入了新文件
      // **口径 = `'playerPosed'`（玩家类 + 有世界坐标即可，朝向缺省记 0）**，不是 `'posed'`。
      // `'posed'` 会给**任何**有坐标的实体逐 tick 建采样 —— 一个 30 分钟的录像里那是 200 多条
      // 地图物件 / NPC 轨迹、上千万个采样点（实测 227 条 × 59,948 帧 ≈ 2 GB，浏览器 Worker 直接
      // 崩）。而本面板的消费面**只用玩家实体**（见 `presenceWindows` 的过滤：实体号 1..64 + 玩家类），
      // 那些轨迹建出来就被丢掉。取 `'playerPosed'` 后实体数降到个位数、内存回到几十 MB。
      // 不用 `'players'`：那一档要求每帧都有朝向，而 `m_angEyeAngles` 在真录像里极少下发（见
      // `samplePlayers` 的注释），会把整条玩家轨迹丢掉 —— `'playerPosed'` 正是 `importer.ts`
      // 在同样情形下的兜底档。
      result = parseSourceDemo(buf, { sampleMode: 'playerPosed' });
    } catch (e) {
      this.meta.textContent = `解析失败：${e instanceof Error ? e.message : String(e)}`;
      // 失败即清空信息条：留着上一份录像的服务器 / 事件数会被读成「这份文件就是这样」
      this.opts.onParsed?.(null, file, 0);
      return;
    }
    this.result = result;
    // 名称时间线**预解码一次**（`nameAtSlot` 在帧循环里按玩家逐个调用，见 `SlotNameIndex` 注释）。
    this.nameIndex = this.buildNameIndex();
    console.info('[demo] loaded', file.name, result.header.mapName, result.header.playbackTicks, 'ticks');
    // **别名表必须在渲染之前建好**（T-709 浏览器实测）：`renderTimeline` 在下面第 601 行就画了，
    // 而它读的是 `this.aliases`；先前把建表放在 `onParsed` 之前（更靠后）⇒ 首次载入时行提示里
    // 看不到用户手工并入的别名（手动并入那次因为当场重渲染才看着正常）。
    this.rebuildAliases();
    this.parseMs = performance.now() - t0;
    this.duration = Math.max(1e-3, result.header.playbackTime);
    this.totalTicks = Math.max(1, result.header.playbackTicks);
    // 秒/tick 由头部两个字段推出（头部不直接记 tick 率）；花名册与阵亡时刻都按它换算
    this.tickInterval = this.duration / this.totalTicks;
    this.opts.onTickRate?.(this.tickInterval);
    this.buildRows();
    this.renderMeta(file);
    this.renderTimeline();
    this.renderDetail();
    this.renderChat();
    // **载入成功即通知外部**：底部那条胶片进度条要立刻放出来，而不是等用户点了某个玩家、
    // 建出第一条轨道之后才出现 —— 那时进度条才冒出来会显得"没加载成功"。
    // 同时把解析产物推给**录像信息条**（服务器 / 天空盒 / 协议 / 事件 / 实体流 / 字符串表）。
    // 身份别名表（T-701）：连接行的 SteamID + 已知账号名 ⇒ 同一个人在这份录像里的多个写法能对上
    this.refreshAliasHint();
    this.opts.onParsed?.(result, file, this.roster(0).length);
    this.opts.onLoaded?.();
  }

  /** 把「玩家信息」与「玩家类轨迹」按实体号配成一行；轨迹缺失的行如实留空。 */
  /**
   * **按当前 tick 取该槽位的显示名**（名称轮换）。
   *
   * 记录机器人共用同一人物、把名字改成「当前记录的关卡 + 玩家名」⇒ 名字是**时变属性**；
   * 锚定用**槽位**（与真人还是脚本控制无关）。取「最后一个 `tick <= 当前 tick` 且含该槽位的快照」。
   */
  private nameAtSlot(slot: number, atTick?: number): string {
    const now = atTick ?? (this.opts.currentTick ? this.opts.currentTick() : Infinity);
    const list = this.nameIndex?.bySlot.get(slot);
    if (!list || list.length === 0) return '';
    // 取最后一个 <= now 且带合法名字的事件（解码器已挡掉乱码，空名跳过，与旧实现的 best 覆盖语义一致）
    for (let i = lastAtOrBefore(list, now); i >= 0; i--) {
      if (list[i].name.length > 0) return list[i].name;
    }
    return '';
  }

  /**
   * **按当前 tick 刷新「在服是谁」的抬头**（名称轮换，帧循环调用）。
   *
   * 记录机器人会沿用同一人物改名显示当前记录的关卡 ⇒ 名字是**时变属性**，必须按当前 tick 取。
   *
   * 进度条与人物区间**不在这里画**：它们统一打在底部时间轴的滑杆上（录像会话自己那条
   * `apps/viewer/src/replay/timeline.ts` 的 `Timeline`）。侧栏自画一条只会和时间轴打架，
   * 也正是「看板东西太多」的来源之一。
   */
  refreshNames(): void {
    // 「在服」行已挪进 demoMeta（owner：花名册不显示在线状态）⇒ 到 meta 里找它。
    // 看板那一行是「标签 + 名单 + 计数」三段（`dmp-live-tag` / `dmp-live` / `dmp-live-n`），
    // 名字列表会很长（本仓夹具最多 5 位、真服上更多）⇒ **名单允许换行**，
    // 计数单独一格，这样长名单不会把标签挤走、也不会把行高撑成一条歪的。
    const head = this.meta.querySelector<HTMLElement>('.dmp-live');
    const count = this.meta.querySelector<HTMLElement>('.dmp-live-n');
    if (!head || this.rows.length === 0) return;
    const now = this.opts.currentTick ? this.opts.currentTick() : 0;
    // **只列此刻真的在区间里的人**：原先遍历 `this.rows`（签名表快照）逐个取 `nameAtSlot`，
    // 不看这一行在不在场 ⇒ 06:59 就走的人到 49:49 还挂在「在服」里。改成按花名册行的 `spans`
    // 过滤；名字仍按当前 tick 取（记录机器人会改名），查不到时退回行名。
    const live: string[] = [];
    const seen = new Set<string>();
    for (const row of this.roster(0)) {
      if (!row.connected.some((s) => now >= s.from && now <= s.to)) continue;
      const nm = this.nameAtSlot(row.entity - 1, now) || row.name;
      if (nm.length === 0 || seen.has(nm)) continue;
      seen.add(nm);
      live.push(nm);
    }
    const text = live.length > 0 ? live.join(' · ') : '—';
    if (head.textContent !== text) head.textContent = text;
    const badge = live.length > 0 ? `${live.length} 人` : '';
    if (count && count.textContent !== badge) count.textContent = badge;
  }

  private buildRows(): void {
    const r = this.result!;
    const byEntity = new Map<number, PlayerTrack>();
    for (const t of r.players) byEntity.set(t.entityIndex, t);
    this.rows = r.playerInfos.map((info) => {
      const track = byEntity.get(info.entityIndex) ?? null;
      const facts = track ? trackFacts(track, this.tickInterval) : null;
      let span: DemoPlayerRow['span'] = null;
      if (track && track.samples.length > 0) {
        span = {
          from: track.samples[0].tick * this.tickInterval,
          to: track.samples[track.samples.length - 1].tick * this.tickInterval,
        };
      }
      return { info, track, span, facts };
    });
    this.rows.sort((a, b) => a.info.slot - b.info.slot);
    this.selected = this.rows.length > 0 ? 0 : -1;
  }

  private renderMeta(file: File): void {
    const h = this.result!.header;
    const r = this.result!;
    const tickRate = h.playbackTicks > 0 ? h.playbackTicks / Math.max(1e-3, h.playbackTime) : 0;
    // **人数取花名册里的实体数**（不是签名表条目数）：签名表只给开局名单，中途加入的人
    // （实测真人 `LuoXuan` 就是中途加入）不在里面 ⇒ 用签名表会少报人头，与下面花名册对不上。
    const people = new Set(this.roster(0).map((r2) => r2.entity)).size;
    // **取舍（owner：把地方让给对话区）**：地图 / 服务器 / 时长 / 玩家数这些事实现在由
    // **底部那条录像信息条**（`apps/viewer/src/ui/demometa.ts` 写 `#demoInfo`）常驻展示，
    // 看板上再摆一遍就是重复占地方 ⇒ 压成**标题行里的一串摘要**（悬停仍是完整诊断），
    // 板上只留一行真正**逐帧在变**的「在服」+ 来源文件。
    // 协议号 / 字符串表 / 类别数 / 消息号计数等解析内部量一律只进悬停提示，需要排查时停一下鼠标。
    const summary =
      `${fmtSize(file.size)} · ${(h.playbackTime / 60).toFixed(1)} 分钟 · ${people} 位` +
      (h.serverName ? ` · ${h.serverName}` : '');
    const serverTip =
      `录像头 serverName${h.serverName ? ` = ${h.serverName}` : '（空）'}；客户端 ${h.clientName || '（空）'}；` +
      `游戏目录 ${h.gameDirectory || '（空）'}`;
    // 解析内部量：真录像的实体流对齐情况（`entityPayloadExact` / `entityUnknownClass` / `entityOverread`）
    // 与各类别实体数一并收进悬停提示 —— 这些字段此前只在自检脚本里被读过。
    const topClasses = Object.entries(r.classCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([cls, n]) => `${cls}×${n}`)
      .join('、');
    const propSummary = Object.entries(r.playerPropNames)
      .map(([cls, names]) => `${cls}: ${names.length} 项`)
      .join('；');
    const internals =
      `解析内部量（排查用）：文件 ${file.name}；tick 率 ${tickRate.toFixed(1)}/s；` +
      `录像头 播放帧 ${h.playbackFrames} / signon ${h.signonLength} 字节；` +
      `录像协议 ${h.demoprotocol} ／ 网络协议 ${h.networkprotocol}；客户端 ${h.clientName || '（空）'}；` +
      `游戏目录 ${h.gameDirectory || '（空）'}；` +
      `字符串表 ${r.stringTables.length} 张（网络流 ${r.packetStringTables.length} 张）；` +
      `服务器类别 ${r.dataTables.classes.length} 个；解析结束仍在实体表 ${r.entityCount} 个` +
      (topClasses ? `（${topClasses}）` : '') +
      `；包 ${r.stats.packetsParsed}/${r.stats.packetsParsed + r.stats.packetsFailed} 解析成功；` +
      `实体消息 ${r.stats.entityMessages} 条 / 更新 ${r.stats.entityUpdates} 次；` +
      `载荷恰好用尽 ${r.stats.entityPayloadExact}、多读 ${r.stats.entityOverread}、类别未知 ${r.stats.entityUnknownClass}；` +
      `玩家类属性 ${propSummary || '（无）'}；属性位图极性 legacyPropOrder=${r.legacyPropOrder}`;
    this.meta.innerHTML = `
      <div class="dmp-board">
        <div class="dmp-title dmp-title-row" title="${this.esc(serverTip)}">
          <span class="dmp-file">${this.esc(file.name)}</span>
          <span class="dmp-sum">${this.esc(summary)}</span>
        </div>
        <dl class="dmp-facts">
          <div><dt>地图</dt><dd class="dmp-mono">${this.esc(h.mapName || '（缺）')}</dd></div>
          <div><dt>服务器</dt><dd title="${this.esc(h.serverName || '（录像头未记服务器名）')}">${this.esc(
            h.serverName || '（缺）',
          )}</dd></div>
          <div><dt>天空</dt><dd class="dmp-mono" title="svc_ServerInfo 的 skyName —— .dem 里只有这一处记录天空盒">${this.esc(
            this.result?.serverInfo?.skyName || '（未下发）',
          )}</dd></div>
          <div>
            <dt>时长</dt>
            <dd><span class="dmp-mono">${this.fmtClock(h.playbackTime)}</span><em class="dmp-sub2">${
              h.playbackTicks
            } tick · ${tickRate.toFixed(1)}/s</em></dd>
          </div>
          <div>
            <dt>人数</dt>
            <dd><span class="dmp-mono">${people} 位</span><em class="dmp-sub2">轨迹 ${r.players.length} 条 · 对话 ${
              r.chat.length
            } 条</em></dd>
          </div>
          <div>
            <dt>解析</dt>
            <dd>
              <span class="dmp-mono">包 ${r.stats.packetsParsed}/${r.stats.packetsParsed + r.stats.packetsFailed}</span>
              <em class="dmp-sub2" title="${this.esc(internals)}">实体 ${r.stats.entityMessages} 条 · ${(
                this.parseMs / 1000
              ).toFixed(1)} s</em>
            </dd>
          </div>
        </dl>
        <div class="dmp-live-row" title="当前 tick 在服务器上的人（名字随录像轮换，逐帧更新）">
          <span class="dmp-live-tag">在服</span>
          <span class="dmp-live">—</span>
          <span class="dmp-live-n"></span>
        </div>
      </div>`;
  }

  /**
   * **在场区间**：每条实体轨迹的 tick 覆盖范围 = 这个占用者「在场」的时间窗。
   *
   * 为什么不用 `userinfo` 表来判断在场：那张表是**累积**的，槽位一旦出现就不会消失，
   * 因此从它看不出「谁退服了」。轨迹是逐帧采样的，**采样停了就是人走了**——
   * 这是本仓库里唯一可测的在/离场依据。名字取窗口末端那一刻的名字（同一窗内改过名时以末端为准）。
   */
  private presenceWindows(): PresenceWindow[] {
    if (this.presenceCache) return this.presenceCache;
    const r = this.result;
    if (!r) return [];
    const out: PresenceWindow[] = [];
    for (const t of r.players) {
      // **只收录有有效视角的轨迹**：采样点太少的实体切过去也看不出动作，不该占一个圆。
      if (t.samples.length < 50) continue;
      // **只收录玩家实体**：`r.players` 里混着地图物件与 NPC（实测有 `CWorld #0`、`CBaseEntity #145`、
      // `CDynamicProp #148`、`CFuncRotating #149` 等），它们不是"人物视角"，列进花名册会让圆的数量
      // 与人对不上（owner 实测到的"数量对不上"）。判据：实体号 ≤ 64 —— Source 把 1..MAX_PLAYERS(64)
      // 留给玩家槽位。
      // **实体号 0 必须排除**：Source 的 0 号实体是 worldspawn（世界本身），
      // 旧判据只挡 `> 64`，于是 `CWorld #0` 混进了花名册（owner 实测）。
      // 另用 `isPlayerClass` 挡掉道具 / NPC（`CBaseEntity` / `CDynamicProp` / `CFuncRotating` …）——
      // 原注释里写了这条，但代码里并没有真的判类名。
      if (t.entityIndex < 1 || t.entityIndex > MAX_PLAYER_ENTITY) continue;
      if (!isPlayerClass(t.className)) continue;
      const slot = t.entityIndex - 1;
      // **不再要求该槽在 `userinfo` 里有名字**：原先这里有一条 `nameAtSlot(...) === '' ⇒ continue`，
      // 而实测这些录像的 `userinfo` **只有槽 0（录制机器人）**（这一缺口过去有实测记录；原工程文档已随 2026-10 的
      // agent 工作流拆除移出仓库树）⇒ 真人全被滤掉、槽 0 那位又常无位姿轨迹 ⇒ **花名册整个为空** ⇒ 自动跟随选不出人
      // ⇒ 信息条与详情名牌永远停在第一个人身上（owner 报的「滚动名称被锁死」）。
      // 名字本来就不必是判据：下面一行就有兜底（`|| className #实体号`）。
      // **按采样断口切成多段**（实体号会被回收给下一个占用者）：实测 boreas 实体 #5 上
      // 「她不一样」0:37–6:58 走人，49:46 同一个槽被回放 bot 顶替，中间 42 分钟没有采样。
      // 早先取「首帧..末帧」一个窗 ⇒ 两个身份共用一条窗，花名册两行的区间、相机、读数全相同。
      // 断口阈值按 tick 率折算（约 4 秒）：连续在场的人逐帧都有 m_flSimulationTime，不会出现秒级空档。
      const gapTicks = Math.max(60, Math.round(4 / Math.max(1e-6, this.tickInterval)));
      const runs: Array<{ from: number; to: number; seg: PlayerSample[] }> = [];
      let run: { from: number; to: number; seg: PlayerSample[] } | null = null;
      for (const s of t.samples) {
        if (!run) run = { from: s.tick, to: s.tick, seg: [s] };
        else if (s.tick - run.to > gapTicks) {
          runs.push(run);
          run = { from: s.tick, to: s.tick, seg: [s] };
        } else {
          run.to = s.tick;
          run.seg.push(s);
        }
      }
      if (run) runs.push(run);
      for (const w of runs) {
      const name = this.nameFor(slot, t.entityIndex, w.to);
      const guidIsBot = (this.nameAndGuidAtSlot(slot, w.to)?.guid ?? 'BOT') === 'BOT';
      // **运动量**（本人走位跨度＝非观察采样的世界包围盒对角线）：给自动跟随当判据用。
      //
      // 为什么需要它：录制机器人自己也是一个**合法占用者** —— 实测实体 #1 就是
      // `ERDY-SURF Recorder`，它有名字、有 `playerInfo`、有一条覆盖全场的轨道，
      // 但它**是观察者、全程挂机不动**。自动跟随若选中它，速度读数恒为 `0｜0`、
      // 电平表与按键永远不亮（owner 实测）。而"按进场时间"或"按有无名字"都分不开它
      // 与真人（真人 `Mon3tr` 26:05 才进场，之前那段只能从机器人里挑）。
      // 唯一分得开的是**它到底动没动**：静物的包围盒是 0，冲浪的人动辄几千单位。
      // 这个数由 `trackFacts` 一并给出（T-726 之前在这里另算一遍，且花名册行取的是整条轨迹粒度）。
      // **生命体征 + 运动量摘要**：`factsFromSegments`（`trackFacts` / `trackFactsAcross`）是唯一一处
      // 读 `PlayerSample.team` / `health` / `lifeState` 与算走位跨度的地方，花名册与详情都从这里取。
      const facts = factsFromSegments([w.seg], this.tickInterval);
      out.push({
        slot,
        name,
        isBot: guidIsBot,
        from: w.from,
        to: w.to,
        track: t,
        moving: facts ? facts.extent : 0,
        team: facts && facts.teams.length > 0 ? facts.teams[0] : null,
        deaths: facts ? facts.deaths.length : 0,
        observeFrames: facts ? facts.observeFrames : 0,
        sampledFrames: facts ? facts.frames : 0,
        seconds: facts ? facts.seconds : 0,
        observeSeconds: facts ? facts.observeSeconds : 0,
        deadSeconds: facts ? facts.deadSeconds : 0,
      });
      }
    }
    this.presenceCache = out;
    return out;
  }

  /**
   * 时间线：横轴 = 录像时长；每位**在场过的人**一行。
   *
   * 行来源见 `roster()`（占用会话 ∪ 可用轨迹）。两种行的呈现差别只有一处、且**如实标注**：
   * 无位姿的行在时间读数后带「· 无位姿」，点它由 `jumpTo` 说明原因 —— 不隐藏、也不假装。
   */
  private renderTimeline(): void {
    // **花名册回到右侧看板**（owner 定稿）：条上只留「当前视角人物的活跃区间」与「悬停高亮」，
    // 这里把**所有活跃过的人**（占用事件粒度，含中途加入的记录机器人）列成纵向列表。
    // - 每行一根按整场时长换算的**活跃条**；
    // - **当前时刻还在线** ⇒ 高亮；**已离线 / 还没加入** ⇒ 半透明；
    // - **鼠标悬停某行** ⇒ 回调 `onHoverSpan`，由时间轴把该行区间画到进度条上；移开清除。
    const roster = this.roster(0);
    if (roster.length === 0) {
      this.track.innerHTML = '<div class="dmp-empty">这条录像里没有可解出的人物。</div>';
      this.track.hidden = false;
      return;
    }
    const total = Math.max(1, this.totalTicks);
    const rows = roster
      .map((p, i) => {
        // 观察占比：观察期间实体位姿是**镜头跟着别人**（T-702），必须让用户看得见，否则会以为轨迹是他走的
        // **按时间加权**（T-713）：采样事件驱动、间隔极不均，按条数算会失真（实测同一实体 47% → 7%）
        const obsPct = p.seconds > 0 ? Math.round((p.observeSeconds / p.seconds) * 100) : 0;
        // **死亡后的自由视角**（T-714，owner 裁定「与观察时段分开标注」）：死后 `m_iTeamNum` 仍是 2/3、
        // 不计入观察占比，但那段位姿同样不是本人走位（是死后镜头的自由观察）⇒ 单独给一条读数与一枚标记。
        const deadPct = p.seconds > 0 ? Math.round((p.deadSeconds / p.seconds) * 100) : 0;
        // 无位姿的行：区间条改**弱色**（内联，避免为这一个状态新增 CSS 规则）、时间读数后带「· 无位姿」。
        // 别用 `opacity` 内联压暗整行——`refreshRosterState` 每帧用它切换 `.off`（在线/离线），内联会盖掉它。
        const barFill = p.hasTrack ? '' : ';background:var(--muted)';
        // **连接段先画一层浅色**：被踢/重连但没出生的时间在 `connected` 里有、在 `spans` 里没有，
        // 只画位姿条会把「他在服务器上但没出生」这段画成空白；浅色层让断口与重连一眼可见。
        const connFill = ';background:var(--muted);opacity:.35';
        const connBars = p.hasTrack
          ? p.connected
              .map((s) => {
                const left = clamp((s.from / total) * 100, 0, 100);
                const right = clamp((s.to / total) * 100, 0, 100);
                const w = Math.max(0.4, right - left);
                return '<i style="left:' + left.toFixed(3) + '%;width:' + w.toFixed(3) + '%' + connFill + '"></i>';
              })
              .join('')
          : '';
        // **区间条按 `spans` 逐段画**（此前一行只画一根条）：同一身份中途退出又进来时，断口在这里可见。
        const bars = p.spans
          .map((s) => {
            const left = clamp((s.from / total) * 100, 0, 100);
            const right = clamp((s.to / total) * 100, 0, 100);
            const w = Math.max(0.4, right - left);
            return '<i style="left:' + left.toFixed(3) + '%;width:' + w.toFixed(3) + '%' + barFill + '"></i>';
          })
          .join('');
        // 队伍与阵亡来自 `PlayerSample.team` / `health` / `lifeState`（`trackFacts` 汇总）：
        // 队伍做成一枚小标签贴在名字后，阵亡数接在时间读数后 —— 都不占新格子，长名仍然省略号收尾。
        // **队伍不标**：这份录像里回放/观察实体也带 m_iTeamNum，和"当前观看者到底是观察、CT 还是 T"对不上，
        // 标了只会误导；要看队伍去详情页的原始字段。
        // 过半时间在观察 ⇒ 名字后加一枚「观」标记（不占文字宽度，长名仍省略号收尾）
        const observeTag = obsPct >= 50 ? '<i class="dmp-who-observe" title="过半时间在观察（这段位姿是镜头跟着别人）">观</i>' : '';
        // 过半时间已死 ⇒ 一枚「亡」标记（与「观」并列；T-714：死后自由视角同样不是本人走位）
        const deadTag = deadPct >= 50 ? '<i class="dmp-who-dead" title="过半时间已死（死亡期间镜头自由观察，不是本人走位）">亡</i>' : '';
        const deaths = p.deaths > 0 ? ' · 阵亡 ' + p.deaths : '';
        // 被管理员踢出：断开公告里带原因，踢几次就在读数后标几次（时间轴上的断口与这句互为佐证）。
        const kicks = p.kicks > 0 ? ' · 被踢 ' + p.kicks : '';
        // 时间读数：多段时先报段数（读数格窄，逐段列全会被省略号吃掉），逐段时刻进悬停提示。
        const seg = p.spans.length > 1 ? p.spans.length + ' 段 ' : '';
        const spanList = p.spans.map((s) => this.fmtClock(this.secAt(s.from)) + '–' + this.fmtClock(this.secAt(s.to))).join('、');
        const alts = [...new Set(p.aliases.filter((a) => a && a !== p.name))];
        // **悬停只列解析出来的数据**（别名 / 区间 / 被踢次数 / 有无位姿），不写解释性长句。
        const tip = [
          alts.length > 0 ? '别名：' + alts.join(' / ') : '',
          spanList ? '区间：' + spanList : '',
          p.kicks > 0 ? '被踢 ' + p.kicks + ' 次' : '',
          p.hasTrack ? '' : '无位姿',
        ].filter(Boolean).join(' · ');
        const nameText = [p.name, ...alts.slice(0, 2)].filter(Boolean).join(' / ');
        return (
          '<button class="dmp-who' + (p.hasTrack ? '' : ' dmp-who-notrack') + '" type="button" data-who="' + i + '" title="' + this.esc(tip) + '">' +
          '<span class="dmp-whoname">' + this.esc(nameText) + observeTag + deadTag + '</span>' +
          '<span class="dmp-whobar">' + connBars + bars + '</span>' +
          '<span class="dmp-whotime">' + seg + this.fmtClock(this.secAt(p.from)) + '–' + this.fmtClock(this.secAt(p.to)) + (p.hasTrack ? deaths : ' · 无位姿') + kicks + '</span>' +
          '</button>'
        );
      })
      .join('');
    // 抬头（`.dmp-live`）保留：`refreshNames()` 每帧往这里写在服名单 + 轮换后的名字。
    // **「在服」抬头已撤**（owner：不该显示在这里）——在线状态挪到 demoMeta 的 `#dmp-live` 显示。
    this.track.innerHTML = '<div class="dmp-roster">' + rows + '</div>';
    this.track.hidden = false;
    for (const btn of Array.from(this.track.querySelectorAll<HTMLButtonElement>('.dmp-who'))) {
      const p = roster[Number(btn.dataset.who)];
      if (!p) continue;
      // 悬停高亮**该行的全部区间**（多段时一次全亮，断口也能看见），不再只给一段。
      const spans: Array<[number, number]> = p.spans.map((s) => [this.secAt(s.from), this.secAt(s.to)] as [number, number]);
      btn.addEventListener('mouseenter', () => this.opts.onHoverSpan?.(spans));
      btn.addEventListener('mouseleave', () => this.opts.onHoverSpan?.(null));
      btn.addEventListener('click', () => this.jumpTo(p.entity, p));
    }
    this.refreshRosterState();
  }

  /**
   * 取某实体所属的**花名册行**（同一身份可占过多个实体，故 `entity` 与 `entities` 都要查）；没有则 `null`。
   *
   * 供 `apps/viewer/src/app.ts` 在「跟随某人」时取他的**全部在场区间**（画人物叠加带用）——
   * 一个人中途退出又进来时，条上必须是分开的几段。
   */
  /**
   * 把 `userinfoTimeline` 一次性解成**按槽位分桶的事件数组**（`SlotNameIndex`）。
   *
   * 与旧实现逐字节等价：同一快照里同一槽位可能有多条记录（`decodePlayerInfoRecords` 会拆 132B 分条），
   * 桶内按快照顺序 push ⇒ 后出现的事件在数组后面，二分取最后一个 <= tick 即旧实现的「最后一个命中」。
   */
  private buildNameIndex(): SlotNameIndex {
    const bySlot = new Map<number, SlotNameEvent[]>();
    const byKeyedSlot = new Map<number, SlotNameEvent[]>();
    const accounts = new Map<string, Set<string>>();
    const push = (target: Map<number, SlotNameEvent[]>, slot: number, ev: SlotNameEvent): void => {
      const list = target.get(slot);
      if (list) list.push(ev);
      else target.set(slot, [ev]);
    };
    for (const snap of userinfoTimeline) {
      for (const e of snap.entries) {
        if (!e.value || e.value.length === 0) continue;
        for (const rec of decodePlayerInfoRecords(e.value, e.idx)) {
          const ev: SlotNameEvent = {
            tick: snap.tick,
            slot: rec.slot,
            name: rec.name,
            guid: rec.guid,
            userId: rec.userId,
            isBot: rec.isBot,
          };
          push(bySlot, rec.slot, ev);
          // `nameAndGuidAtSlot` 的旧口径：只认「条目键号 == 记录槽号」的条目。
          if (rec.slot === e.idx) push(byKeyedSlot, rec.slot, ev);
          if (rec.guid.length > 0 && rec.guid !== 'BOT') {
            let names = accounts.get(rec.guid);
            if (!names) {
              names = new Set<string>();
              accounts.set(rec.guid, names);
            }
            names.add(rec.name);
          }
        }
      }
    }
    return { bySlot, byKeyedSlot, accounts };
  }

  /**
   * 真账号的已知名字（guid → userinfo 里见到的名字）。别名表用它把聊天里的候选名按**完全同名**连回账号
   * （实测 boreas2 的 `KKKsc01` 没有连接行，只能这样连）。
   */
  private accountNames(): Map<string, Set<string>> {
    return this.nameIndex ? this.nameIndex.accounts : new Map();
  }

  /** 重建别名表（userinfo 名字 + 连接行 + 聊天发送者槽位一起重算）。 */
  private rebuildAliases(): void {
    this.aliases = buildAliasRegistry(
      this.result?.chat ?? [],
      this.accountNames(),
      // 发送者槽位 → guid：聊天行的 `from`（ent_idx）与 userinfo 同一坐标系，据此把发言连回账号
      (slot, tick) => {
        const at = this.nameAndGuidAtSlot(slot, tick);
        return at ? at.guid : '';
      },
    );
  }

  /** 某槽位在 tick 时刻的 userinfo 名字与 guid（取最后一个 <= tick 的快照；没有则 null）。 */
  private nameAndGuidAtSlot(slot: number, tick: number): { name: string; guid: string } | null {
    const list = this.nameIndex?.byKeyedSlot.get(slot);
    if (!list || list.length === 0) return null;
    const i = lastAtOrBefore(list, tick);
    return i >= 0 ? { name: list[i].name, guid: list[i].guid } : null;
  }

  /**
   * 刷新「档案里连不到账号的名字」提示（T-717，只读）：这些名字在聊天里出现过，但**没有任何字段**
   * 能把它们连到账号（同一个显示名可能被两个账号先后用过 ⇒ 程序不硬猜，如实列出即可，不需要用户操作）。
   */
  private refreshAliasHint(): void {
    if (!this.aliasHint) return;
    const names = [...this.aliases.unlinkedNames].filter((x) => x.length > 0);
    this.aliasHint.textContent =
      names.length > 0
        ? '另有 ' + names.length + ' 个名字在档案里连不到账号（可能被多个账号先后用过）：' + names.join('、')
        : '';
  }

  /** 该账号的别名集合（含本行当前显示名）；没有额外写法时只含它自己。 */
  private aliasesFor(guid: string, ownName: string): string[] {
    const set = new Set<string>();
    if (ownName) set.add(ownName);
    for (const n2 of this.aliases.namesByGuid.get(guid) ?? []) set.add(n2);
    return [...set];
  }

  /**
   * **按名字找人**（供「点过关记录跳转」切视角）：先原样比，再按归一化名（剥服务器前缀）比，
   * 最后查别名表 —— 服务器改过名的人也能被认出来（T-701）。
   */
  resolveEntityByName(name: string): number | null {
    const want = normalizeName(name);
    if (!want) return null;
    const roster = this.roster(0);
    const hit =
      roster.find((p) => p.name.trim() === name.trim()) ??
      roster.find((p) => normalizeName(p.name) === want) ??
      roster.find((p) => p.aliases.some((a) => normalizeName(a) === want));
    return hit ? hit.entity : null;
  }

  rosterFor(entity: number): RosterRow | null {
    return this.roster(0).find((p) => p.entity === entity || p.entities.includes(entity)) ?? null;
  }

  /**
   * **此刻这个实体属于哪个身份**（同一实体被先后占用时按各自的 spans 判断）。
   *
   * 为什么需要它：进度条上的人物带与「当前在看谁」必须随**身份**走，不能随实体号走 ——
   * 实测 boreas 实体 5 先是「她不一样」（00:38–06:59），49:49 起被回放 bot 占用；
   * 用 `rosterFor(entity)` 只会拿到"进场最早的那一行"，于是看到 bot 时条上画的还是前一个人的区间。
   */
  identityAtTick(entity: number, tick: number): RosterRow | null {
    const rows = this.roster(0).filter((r) => r.entity === entity || r.entities.includes(entity));
    if (rows.length === 0) return null;
    return rows.find((r) => r.spans.some((s) => tick >= s.from && tick <= s.to)) ?? rows[0];
  }

  /** tick → 秒（整场口径，与 `secAt` 同一换算）；供外部换算花名册区间。 */
  secondsAt(tick: number): number {
    return this.secAt(tick);
  }

  /**
   * **该身份此刻在不在场**，在场返回**此刻那一段**（含该段对应的实体号），不在场返回 `null`。
   *
   * 自动跟随的判据：只看「行的进场时刻」会在「中途退出又进来」的人身上失灵 —— 他的行从第一段
   * 就开始了，于是第二段进场时视角仍停在第一段那条轨迹上（owner 实测：要再点一次才切过去）。
   * 逐段判断才能在他**第二段**进场时自动切过去；缺口期间返回 null，由调用方退回「跟当前最快的那位」。
   */
  spanAt(entity: number, tick: number): { from: number; to: number; entity: number } | null {
    // **身份解析走 `identityFor`**（T-719）：同一实体被多条身份行共用时，`rosterFor` 只会给
    // 「进场最早的那条」——实测点「？！刚刚？！」后，这里把当前段判成「西绪弗斯 51:28–51:37」
    // （实体号不同）⇒ `app.ts` 的逐帧换绑立刻把视角与详情都换成西绪弗斯。
    const row = this.identityFor(entity);
    if (!row) return null;
    return row.spans.find((s) => tick >= s.from && tick <= s.to) ?? null;
  }

  /** tick → 秒（整场时间轴口径）。 */
  private secAt(tick: number): number {
    return (tick / Math.max(1, this.totalTicks)) * this.duration;
  }

  /** 秒 → `m:ss`。 */
  private fmtClock(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  /** 供帧循环调用：刷新看板每行的在线/离线态。 */
  /**
   * **按「当前时刻谁真的在动」挑一个人**，给自动跟随用。返回实体号，无人可选时 null。
   *
   * 为什么不能用静态属性（实测教训，三条判据都试过）：
   *   · 「按进场时刻」—— 记录机器人的四个槽位区间完全相同（都是 0:03–59:57），分不开；
   *   · 「按有无名字」—— 只能排除槽 0（它没有 `userinfo` 名字、显示为类名兜底），剩四个仍分不开；
   *   · 「按峰值速度」—— 四条轨道峰值都在 3585~4991，同样分不开。
   * 唯一随时间变化、且真正有意义的是**此刻的运动状态**：同一个记录机器人轮流占用不同槽位，
   * 某一时刻只有其中一个在跑。跟错槽位就会出现「速度读数恒 0、电平表与按键永不亮」。
   *
   * @param tick 当前播放头对应的 tick
   * @param preferNamed 为真时优先在「有真名」的候选里挑（排除类名兜底串）
   */
  fastestAt(tick: number, preferNamed: boolean): number | null {
    const r = this.result;
    if (!r) return null;
    const tickRate = this.tickRate();
    let bestEntity: number | null = null;
    let bestSpeed = -1;
    let bestNamedEntity: number | null = null;
    let bestNamedSpeed = -1;
    for (const t of r.players) {
      if (t.samples.length < 2) continue;
      if (t.entityIndex < 1 || t.entityIndex > MAX_PLAYER_ENTITY) continue;
      if (!isPlayerClass(t.className)) continue;
      // 当前时刻所在采样（二分定位）
      let lo = 0;
      let hi = t.samples.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (t.samples[mid].tick <= tick) lo = mid;
        else hi = mid - 1;
      }
      if (lo < 1) continue;
      // **速度要跨「上一次位置真正变化」的采样算，不能只看相邻一条。**
      // `sampleMode: 'posed'` 下每个实体逐 tick 都有采样，但姿态只在少数帧更新，
      // 其余是原样重复（`Δpos = 0`）。按相邻帧差分会让**所有实体**都算出 ≈0 的速度，
      // 于是这个判据完全失去区分力、等于随机挑一个 —— 这正是早先那版「按速度挑人」实现无效的原因。
      let j = lo - 1;
      while (
        j > 0 &&
        t.samples[j].pos[0] === t.samples[lo].pos[0] &&
        t.samples[j].pos[1] === t.samples[lo].pos[1] &&
        t.samples[j].pos[2] === t.samples[lo].pos[2]
      ) {
        j--;
      }
      const a = t.samples[j];
      const b = t.samples[lo];
      const dt = (b.tick - a.tick) / tickRate;
      if (!(dt > 1e-6)) continue;
      const speed = Math.hypot((b.pos[0] - a.pos[0]) / dt, (b.pos[1] - a.pos[1]) / dt);
      if (speed > 6000) continue; // 瞬移样本不算「在动」
      const nm = this.nameAtSlot(t.entityIndex - 1, tick) || t.className + ' #' + t.entityIndex;
      const named = !/^[A-Za-z_]+ #\d+$/.test(nm);
      if (speed > bestSpeed) {
        bestSpeed = speed;
        bestEntity = t.entityIndex;
      }
      if (named && speed > bestNamedSpeed) {
        bestNamedSpeed = speed;
        bestNamedEntity = t.entityIndex;
      }
    }
    if (preferNamed && bestNamedEntity !== null) return bestNamedEntity;
    return bestEntity;
  }

  /**
   * 建**消息过滤**那一行：四个类别各一个复选框（**勾上 = 这一类过滤掉**），后面跟该类共几条。
   *
   * 为什么把「几条」摆在框里：分类是有判据的（见 `apps/viewer/src/replay/demo/chatkind.ts`），
   * 摆出条数用户一眼就能核对自己想滤掉的是不是真的被认成了那一类；勾上后标签加删除线（`.off`）。
   * 末尾另有一个**兜底读数**（`.dmp-cf-fb`，只在非零时显示）：它是「没命中任何具体规则、
   * 按服务端打印归到公告」的条数 —— 新录像里出现没见过的写法时它会涨，拿那些行去补判据最快。
   */
  private buildChatFilter(): void {
    this.chatFilter.innerHTML =
      '<span class="dmp-cf-title" title="勾上 = 这一类不显示（四个类别都按 apps/viewer/src/replay/demo/chatkind.ts 的判据分类）">过滤</span>' +
      CHAT_KINDS.map(
        (k) =>
          '<label class="dmp-cf" data-kind="' +
          k +
          '" title="' +
          this.esc(CHAT_KIND_HINT[k]) +
          '"><input type="checkbox" data-kind="' +
          k +
          '" /><span class="dmp-cf-name">' +
          this.esc(CHAT_KIND_LABEL[k]) +
          '</span><span class="dmp-cf-n" data-n="' +
          k +
          '"></span></label>',
      ).join('') +
      '<span class="dmp-cf-fb" data-fb hidden></span>';
    for (const box of Array.from(this.chatFilter.querySelectorAll<HTMLInputElement>('input[data-kind]'))) {
      box.addEventListener('change', () => {
        const k = box.dataset.kind as ChatKind;
        this.chatOnly[k] = box.checked;
        this.renderChat(); // 重画列表时一并刷新每类条数与勾选态
        this.opts.onChatFilter?.(); // 浮层吃同一份消息，过滤要一起生效
      });
    }
  }

  /**
   * 当前生效的白名单：**一个都没勾**或**全勾**都返回 `null`（= 不过滤，默认全显示）；
   * 只有勾了一部分时，才只留勾上的那几类。
   */
  private chatAllow(): Set<ChatKind> | null {
    const on = CHAT_KINDS.filter((k) => this.chatOnly[k]);
    return on.length === 0 || on.length === CHAT_KINDS.length ? null : new Set(on);
  }

  /**
   * 过滤后的消息（浮层与「当前这一刻说了什么」都用这一份）；`tick` 原样保留，口径不变。
   */
  filteredChat(): ReadonlyArray<{ tick: number; text: string }> {
    return filterChat(this.result?.chat ?? [], this.chatAllow());
  }

  /**
   * 渲染**对话区**：录像内的文本消息，来源两条——`svc_Print` / `svc_StringCmd` /
   * `svc_Disconnect`，以及 `svc_UserMessage` 的 **SayText2**（CS:S 用户消息号 4，玩家聊天与
   * SourceMod 的连接/掉线/计时播报走它）。两者都由 `apps/viewer/src/replay/demo/demo.ts`
   * 收进 `chat`（**每条带 tick**，上限 4000 条）。
   *
   * **与时间轴绑定，但只做明暗**（owner 复核后定稿）：每行带 `data-at`（会话内秒数）与时间前缀；
   * 帧循环按当前播放头给**已发生的行**加 `.dmp-chat-on`（正常亮度）、**未发生的行**压暗
   * （见 `refreshChatState`）。这一份是**完整留档**，**不自动滚动、不设自己的滚动条** ——
   * 「当前这一刻说了什么」由画面左下角的浮层负责（`apps/viewer/src/ui/chatoverlay.ts`）。
   *
   * **在基础聊天渲染上多两件事**：① 按 `chatkind.ts` 的分类过滤（勾上的类别不渲染）；
   * ② **过关记录那几行多一个「跳到这一跑」按钮** —— 服务器是跑完才播报的，所以目标时刻 =
   * 播报时刻 − 这一跑用时 − 5 秒缓冲（`recordJumpSeconds`），点击经 `onRecordJump` 交 app 去 seek。
   */
  private renderChat(): void {
    const r = this.result;
    const msgs = r?.chat ?? [];
    // 每类的条数（读数与删除线）：即使一条都没渲染也要刷新，否则过滤行会一直显示上一份录像的数
    const counts = countByKind(msgs);
    for (const k of CHAT_KINDS) {
      const n = this.chatFilter.querySelector<HTMLElement>('[data-n="' + k + '"]');
      if (n) n.textContent = counts[k] > 0 ? '×' + counts[k] : '';
      // 勾上的高亮（.on），没勾的压暗（.off）—— 不再用删除线（owner 2026-10-16）
      this.chatFilter
        .querySelector<HTMLElement>('label[data-kind="' + k + '"]')
        ?.classList.toggle('on', this.chatOnly[k]);
    }
    // 兜底读数：没命中任何具体规则、被归到「服务器公告」的条数（非零才显示）——
    // 新录像里出现没见过的写法时它会涨，悬停能读到「拿这些行去补判据」的提示。
    const fbEl = this.chatFilter.querySelector<HTMLElement>('[data-fb]');
    if (fbEl) {
      const fb = countFallback(msgs);
      fbEl.hidden = fb === 0;
      fbEl.textContent = fb > 0 ? `兜底 ${fb}` : '';
      fbEl.title =
        fb > 0
          ? `${fb} 条消息没命中任何具体判据（既不是进服/过关，也不是「[ 标签 ] - 正文」形状，又看不出说话人），` +
            '按服务端打印归到了「服务器公告」。换新录像后这个数变大就说明有没见过的写法 —— 把这些行发我即可补判据。'
          : '';
    }
    if (msgs.length === 0) {
      this.chat.innerHTML =
        '<div class="dmp-chat-empty">本录像没有文本消息' +
        '<span class="dmp-chat-hint">（服务端打印与玩家聊天都为空，才是真的没人说话）</span></div>';
      this.chatTimes = [];
      this.chatLit = 0;
      return;
    }
    // 与看板其余部分同一套语彙：等宽小字、行间发丝线、不铺色块。
    // `data-at` 是**会话内秒数**（与时间轴同一口径）；正文原样转义，不解析颜色码。
    const rows: string[] = [];
    const allow = this.chatAllow();
    let shown = 0;
    const times: number[] = [];
    for (const m of msgs) {
      const det = classifyChatDetailed(m.text);
      const kind = det.kind;
      if (allow && !allow.has(kind)) continue;
      shown++;
      const sec = this.secAt(m.tick);
      times.push(Number(sec.toFixed(3)));
      const rec = kind === 'record' ? parseChatRecord(m.text) : null;
      // owner 2026-10-16：把两个相近但需求不同的功能拆开 ——
      //   · **跳转**挂在行首那个灰色时间上（点它 = 切到那人 + 跳到这一跑起点）
      //   · **观看扣减**留在行尾按钮上（把 落点→播报 这一段标进进度条、从观看时长里扣）
      const to = rec ? recordJumpSeconds(sec, rec.durationSec) : 0;
      const dataAttrs = rec
        ? ' data-jump="' + to.toFixed(3) +
          '" data-at="' + sec.toFixed(3) +
          '" data-player="' + this.esc(rec.player) +
          '" data-level="' + this.esc(rec.level) +
          '" data-dur="' + rec.durationSec + '"'
        : '';
      const jumpTitle = rec
        ? '跳到这一跑开始前 5 秒：播报 ' + this.fmtClock(sec) + ' − 用时 ' + rec.durationSec.toFixed(3) +
          ' 秒 − 5 秒缓冲 = ' + this.fmtClock(to) + (rec.level ? '（' + this.esc(rec.level) + '）' : '')
        : '';
      // **标区间按钮**（owner 2026-10-16 定稿）：标签 = 符号 + 记录开始时间（与行首灰色时间同口径）；
      // 点击 = 把这一跑标进进度条 **并跳到它的起点**。名字里不再出现「扣减」（那只是 owner 解释需求用的词），
      // 早先 tooltip 还写着「从观看时长里扣掉」—— 那是一句**没有实现**的承诺（全仓没有观看时长记账）。
      const deduct = rec
        ? '<button type="button" class="dmp-chat-deduct"' + dataAttrs +
          ' title="跳到记录开始前 5 秒（播报 ' + this.fmtClock(sec) + ' − 用时 ' +
          rec.durationSec.toFixed(3) + ' 秒 − 5 秒 = ' + this.fmtClock(to) + '），并把这一跑标进进度条">⏱ ' +
          this.fmtClock(to) + '</button>'
        : '';
      rows.push(
        '<div class="dmp-chat-line' +
          (rec ? ' dmp-chat-rec' : '') +
          '" data-at="' +
          sec.toFixed(3) +
          '" data-kind="' +
          kind +
          '" data-rule="' +
          det.rule +
          '" title="' +
          this.esc(CHAT_KIND_LABEL[kind] + '：' + CHAT_RULE_HINT[det.rule]) +
          '">' +
          // **每一行的灰色时间都可点**：跳到这条消息自己的时刻（不是"记录才可点"）。
          '<button type="button" class="dmp-chat-t dmp-chat-t-seek" data-at="' + sec.toFixed(3) +
          '" title="跳到 ' + this.fmtClock(sec) + '">' + this.fmtClock(sec) + '</button>' +
          '<span class="dmp-chat-x">' +
          this.esc(m.text) +
          '</span>' +
          deduct +
          '</div>',
      );
    }
    this.chat.innerHTML =
      shown > 0
        ? rows.join('')
        : '<div class="dmp-chat-empty">勾选的类别里没有消息' +
          '<span class="dmp-chat-hint">（默认全显示：全勾或全不勾都是全显示，只有勾了一部分才过滤）</span></div>';
    this.chatTimes = shown > 0 ? times : [];
    this.chatLit = 0;
    /** 两个按钮共用同一份 data-*，参数口径也一致；区别只在调哪个回调。 */
    const bindRecordBtn = (
      sel: string,
      fire: (to: number, at: number, player: string, level: string, dur: number) => void,
    ): void => {
      for (const b of Array.from(this.chat.querySelectorAll<HTMLButtonElement>(sel))) {
        b.addEventListener('click', () => {
          fire(
            Number(b.dataset.jump ?? '0'),
            Number(b.dataset.at ?? '0'), // 播报时刻 = 这一行的会话内秒（区间带的右端）
            b.dataset.player ?? '',
            b.dataset.level ?? '',
            Number(b.dataset.dur ?? '0'),
          );
        });
      }
    };
    // 灰色时间：一律跳到该条消息自己的时刻。
    for (const b of Array.from(this.chat.querySelectorAll<HTMLButtonElement>('.dmp-chat-t-seek'))) {
      b.addEventListener('click', () => this.opts.onSeek?.(Number(b.dataset.at ?? '0')));
    }
    bindRecordBtn('.dmp-chat-deduct', (to, at, player, level, dur) => this.opts.onRecordSpan?.(to, at, player, level, dur));
  }

  /**
   * **按播放头刷新对话区**（帧循环每帧调用，与花名册的在线态同一处）：已发生的行正常亮度
   * （`.dmp-chat-on`）、未发生的压暗。
   *
   * **这里只做明暗**（owner 复核后定稿）：不自动滚动、不设独立滚动条 —— 「当前这一刻说了什么」
   * 由画面左下角的浮层负责（`apps/viewer/src/ui/chatoverlay.ts`），侧栏这一份是**完整留档**，
   * 玩家想看哪一段自己滚整列即可，程序不跟用户抢滚动位置。
   */
  private refreshChatState(): void {
    const now = this.secAt(this.opts.currentTick ? this.opts.currentTick() : 0);
    const box = this.chat;
    if (!box.firstElementChild) return;
    // 对话行按 tick 升序渲染 ⇒ 「已发生」的行是**前缀**：二分出前缀长度，只改跨越边界的行。
    // 旧实现每帧 Array.from(所有行) + classList.toggle：暂停回看时仍是每帧几百次 DOM 写。
    const times = this.chatTimes;
    let lo = 0;
    let hi = times.length - 1;
    let lit = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= now) {
        lit = mid + 1;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (lit > box.children.length) lit = box.children.length;
    if (lit === this.chatLit) return;
    const prev = this.chatLit;
    this.chatLit = lit;
    const children = box.children;
    if (lit > prev) {
      for (let i = prev; i < lit; i++) (children[i] as HTMLElement).classList.add('dmp-chat-on');
    } else {
      for (let i = lit; i < prev; i++) (children[i] as HTMLElement).classList.remove('dmp-chat-on');
    }
  }

  /**
   * **该实体的轨迹配色**：与「录像」页的轨迹点同一种分配口径（按序号取模），
   * 这样看板上的色点与 3D 视口里那条轨迹颜色一致，不用读文字就能对上号。
   * 用实体号做稳定键 —— 同一实体每次进来颜色不变。
   */
  private colorOf(entity: number): number {
    // **复用「录像」页那张色板**（`TRACK_PALETTE`），并同样按下标取模 —— 两边同源同算法，
    // 于是看板上的色点与 3D 里的轨迹线是**同一个颜色值**，不是"看着差不多"。
    return TRACK_PALETTE[(entity - 1) % TRACK_PALETTE.length];
  }

  /** 某个人物应有的轨迹配色（`app.ts` 据此写入轨道，保证 3D 与看板一致）。 */
  colorFor(entity: number): number {
    return this.colorOf(entity);
  }

  /**
   * 某个人物的 tick 点是否显示（app 在切到该人物时据此落到轨道上）。
   *
   * 判据是「有没有被这个人**自己**关掉」—— 该开关原先在详情面板里（逐实体的 `.dmp-opts`），
   * 已按 owner 要求移除（与时间轴 `.tl-opts` 的同名开关重复且互相打架）⇒ 现在恒为真：
   * 逐人默认都显示 tick 点，**总开关**归时间轴那一处。保留这个入口是为了让 app 侧的
   * 「切人时把该轨道恢复成默认显隐」这条语义不丢。
   */
  tickVisibleFor(entity: number): boolean {
    return !this.tickOff.has(entity);
  }

  refreshRoster(): void {
    this.refreshRosterState();
  }

  /**
   * 逐帧更新每行：**在线态**（当前 tick 落在该行区间内 ⇒ 不透明，否则半透明）
   * 与**显示名**。
   *
   * 名字必须在这里刷新：记录机器人沿用同一个人物、把名字改成「当前记录的关卡 + 玩家名」，
   * 所以名字是**时变属性**。早先名字是在 `renderTimeline()` 建行时按窗口终点 `p.to` 烘焙死的，
   * 而 `refreshNames()` 又只更新 `.dmp-live` 抬头（那个元素在改成花名册后已不存在，
   * 函数直接 return）—— 两处叠加的结果就是**名字再也不切换**（owner 实测）。
   *
   * **对话区的点亮 / 滚动也在这一处**（同一份「当前 tick」、同一帧率，不另开计时器）。
   */
  private refreshRosterState(): void {
    const tick = this.opts.currentTick ? this.opts.currentTick() : 0;
    this.refreshChatState();
    const roster = this.roster(0);
    for (const btn of Array.from(this.track.querySelectorAll<HTMLButtonElement>('.dmp-who'))) {
      const p = roster[Number(btn.dataset.who)];
      if (!p) continue;
      // **在线 = 任意一段覆盖当前 tick**（此前用并集 `from..to`，会把「中途退出的缺口」也算成在线）。
      const on = p.spans.some((s) => tick >= s.from && tick <= s.to);
      btn.classList.toggle('on', on);
      btn.classList.toggle('off', !on);
      // **名字按当前 tick 取**（`roster()` 里给的是窗口末端那一刻的名字，只作初值）。
      // **行名不再跟着播放头改名**（owner 2026-10-16 明确，T-715）：早先每帧用
      // `nameAtSlot(p.entity - 1, tick)` 覆盖行名，而槽位会被后来的人复用 ⇒ 同一时刻三行都显示
      // 当时占用该槽位那个人的名字（boreas2 实测 tick 135354/180000/212700 三处都是「？！刚刚？！」×3），
      // 点 A 显示 B 也由此而来。行名一律用该身份自己的账号名（首渲染写好，含队伍/观察标签）。
      void tick;
    }
    // **详情里的「人物名牌」也要跟着 tick 走**：它此前取建行时烘焙的 `row.info.name`，
    // 于是花名册在换名、详情却停在上一个名字（owner 实测「滚动名称没起效、被锁死」）。
    if (this.selected >= 0 && this.selected < this.rows.length) {
      const row = this.rows[this.selected];
      // **详情名牌也不再按 tick 改名**（T-715，理由同行名）：它取的 `row.info.slot` 来自签名表匹配，
      // 槽位复用后会显示成别人的名字（owner 实测：点 GenShinEnjoyer8267 显示「？！刚刚？！」）。
      const nm = this.nameAtSlot(row.info.slot, tick) || row.info.name;
      // **跟随中那个人改了名 ⇒ 通知外部**（信息条据此改跟随轨道名；去重，避免每帧刷新）
      if (
        this.lastPickedEntity !== null &&
        row.info.entityIndex === this.lastPickedEntity &&
        nm.length > 0 &&
        nm !== this.lastReportedName
      ) {
        this.lastReportedName = nm;
        this.opts.onWhoName?.(row.info.entityIndex, nm);
      }
    }
  }

  /**
   * **供底部时间轴使用的占用标记**：每个「进服 / 换人」点一条，带那一刻的在场名单。
   *
   * 位置按**整条录像**的 tick 归一（`ratio = tick / 总 tick`）—— 录像片段在时间轴上就是整段窗口，
   * 故该比例与滑杆的 `0..1` 位置一一对应。
   */
  /**
   * **此刻在场的人**（供滑杆上的圆簇按播放头查询）。
   *
   * `ratio` = 主时钟在整条录像里的比例；乘总 tick 得到当前 tick，再取覆盖该 tick 的轨迹区间。
   * 名字按当前 tick 从名称时间线取 —— 记录机器人会沿用同一人物改名，名字是时变属性。
   */
  /** 录像总时长（秒），供播放器在还没有轨道时也能播放/暂停。 */
  totalSeconds(): number {
    return this.duration;
  }

  /**
   * **录像的真实 tick 率**（总 tick / 总秒数）。
   *
   * 录像页把「当前时间」换算成 tick 时必须用它 —— 早先在 `app.ts` 里把 tick 率写死成 100，
   * 而这份录像实际是 66.67，于是「当前 tick」跑得比真实快 1.5 倍：播到后半段 `currentTick`
   * 早已超过 `totalTicks`，花名册里**所有在线的人都被判成离线**（owner 实测）。
   */
  tickRate(): number {
    return this.duration > 0 ? Math.max(1, this.totalTicks) / this.duration : 1;
  }

  /** 全程总 tick，供时间轴把花名册的 tick 区间换算成时间标注。 */
  totalTickCount(): number {
    return Math.max(1, this.totalTicks);
  }

  /**
   * **花名册 = 占用身份 ∪ 可用轨迹**（**一个人一行**，不是「一次占用一行」、也不是「实体轨迹表」）。
   *
   * 数据两条来源，各补对方的缺口：
   *
   * ① **占用身份**（`userinfo` 更新流 → `occupancyIdentities`）：这是「这段录像里有谁」的**唯一真相**
   *    —— 签名表只给开局名单，中途加入的人只有在更新流里才看得见（实测本仓夹具：真人 `LuoXuan`
   *    就是中途加入，只出现在更新流里）。**按身份合并**，因为同一台机器人被复用做回放时会反复
   *    重连（实测 3 台各重连 3 次 = 9 条占用事件），同一个真人也曾先后占两个槽位。
   * ② **可用轨迹**（`presenceWindows`：有采样、玩家类、1..64 号）：有轨迹的行把区间换成
   *    **采样首末帧**——这与 `jumpTo` 抛出的 `clip.t[0]` 同口径，看板与点击后起点才对得上。
   *
   * 为什么要并集（两边的缺口各自实测过）：
   * - 只用轨迹（旧实现）：本工程实体流尚未逐位对齐，**整份录像只有 1 个实体出轨迹** ⇒ 花名册
   *   只剩 1 行，真人、回放机器人全部不见（owner 实测）。
   * - 只用占用会话：录制机器人只在**签名表**里、从不更新 `userinfo`，且在观察者录像里它常是
   *   唯一有位姿的那位 ⇒ 只用会话会把它整条漏掉。
   *
   * 每行带 `hasTrack`：没有位姿的人照常列出（如实标注「无位姿」），点它由 `jumpTo` 如实报缺，
   * **不假装切过去了**。
   */
  roster(ratio: number): RosterRow[] {
    void ratio;
    if (!this.result) return [];
    // 载入后不变 ⇒ 整表缓存（见 `rosterCache` 的说明）；帧循环每帧都会调到这里
    if (this.rosterCache) return this.rosterCache;
    const rows: RosterRow[] = [];
    // 一个实体可能有多段在场窗（实体号被回收，见 `presenceWindows` 的分段）⇒ 值必须是数组
    const wins = new Map<number, PresenceWindow[]>();
    for (const p of this.presenceWindows()) {
      const list = wins.get(p.slot + 1);
      if (list) list.push(p);
      else wins.set(p.slot + 1, [p]);
    }
    // 读数裁切用的轨迹表（口径同 `presenceWindows`）—— 行与详情共用同一张，见 `viewTracks`
    const tracks = this.viewTracks();
    const covered = new Set<number>();
    // ── ① 占用身份（已按身份合并）──
    for (const g of this.occupancyIdentities()) {
      for (const e of g.entities) covered.add(e);
      // **逐次在场的区间列表**（合并身份会抹掉「退出又进来」这件事）：每次占用一条，
      // 有位姿就用该实体的采样窗口（与点击跳转同口径），没有就用占用事件本身的 tick 区间；
      // 相邻/重叠的再并成一段，免得同一段被画成两条。
      // **区间 =「这次占用自己的时间」∩「该实体有采样的时间」**（T-718 根因修复）。
      // 原先直接取实体窗口（`w.from/w.to`）：同一槽位先后被多人占用时他们共用同一条实体轨迹，
      // 于是三段的区间全被写成同一整条 —— 实测 boreas2 槽 4 的三个身份（西绪弗斯 22760→132274、
      // ？！刚刚？！ 132274→370060、回放 bot 370060→386727）区间全变成 `#5 23232→373006`，
      // 结果：多个身份行同源、读数相同、点谁都不跳（区间覆盖全场 ⇒ jumpTo 认为播放头已在段内）。
      const spans = mergeSpans(
        g.sessions
          .flatMap((s) => {
            const ws = wins.get(s.entity) ?? [];
            // 没有窗的实体（还没进实体流）沿用占用事件本身的区间；有窗的交集可能不止一段。
            if (ws.length === 0) return [{ from: s.from, to: s.to, entity: s.entity }];
            return ws
              .map((w) => ({ from: Math.max(w.from, s.from), to: Math.min(w.to, s.to), entity: s.entity }))
              .filter((x) => x.to > x.from);
          })
          // 该次占用期间实体没有任何采样 ⇒ 这一段没有位姿，丢掉；
          // 丢掉后 spans 为空时，下面用占用事件本身的区间兜底并与旧行为一致。
          ,
      );
      // **主实体 = 他最早那一段的实体**：点花名册就是「从头看他」，`jumpTo` 也以它为跳转基准
      // （早先取「采样最长的那段」，于是 0 s 点 `LuoXuan` 会越过第一段、直接跳到第二段开头 —— owner 实测）。
      const entity = spans.length > 0 ? spans[0].entity : g.entities[0];
      const slot = entity - 1;
      // **读数 = 该身份自己的那几段在场区间的汇总**（T-726）：逐段取「该段那条轨迹」再合并。
      // 早先取「该身份占过的实体里采样跨度最长的那条轨迹」的**整条**口径 ⇒ 同一实体被多身份共用时
      // 几行读数一字不差（boreas2 实测三行都是「观察时段 2%」「本人走位跨度 45460 HU」；
      // 西绪弗斯**行**报「死后自由视角 81 秒（2%）」，而他的**详情**是「已死采样 0 条」）。
      // 现在行与详情走同一份实现（`trackFactsAcross` + 同一张轨迹表），口径不可能再分叉。
      const facts = trackFactsAcross(tracks, spans, this.tickInterval);
      // 该身份有没有「可用视角」（任一实体有采样窗口）—— 无位姿的行照常列出，只是点它切不过去。
      const hasTrack = g.entities.some((e) => (wins.get(e)?.length ?? 0) > 0);
      // **行的区间取自 `spans`**（与进度条上画的区间、点击跳转同口径，见上面那段 `mergeSpans` 的说明）：
      // `spans` 已按 from 升序 ⇒ 首段起点、末段终点就是这一行的时间范围。没有任何位姿时才退回
      // 占用事件本身的并集（那时只有更新流能作证）。早先用实体窗口 ⇒ 同一槽位多身份的行读数一模一样。
      const from = spans.length > 0 ? spans[0].from : g.from;
      const to = spans.length > 0 ? spans[spans.length - 1].to : g.to;
      // 名字可能整场都取不到（T-700 实测：存档里该槽位的 userinfo 值长度为 0，见 boreas dem 的键 2/3）
      // ⇒ 与其留空，不如把「存档没给名字」这件事写在名字位上。
      // **名字优先取「该身份自己的 userinfo 名」**（T-703 浏览器实测抓到的 bug）：`nameFor(slot, entity, to)`
      // 取的是**该槽位在行尾那一刻**的名字，而槽位会被后来的人复用 ⇒ 身份被贴上别人的名字
      // （boreas2 实测：`？！刚刚？！` 与 `GenShinEnjoyer8267` 两行变成了后来那个回放 bot 的名字，
      // 看起来像"两个人不见了"）。guid 的名字来自 userinfo 记录本身，不受槽位复用影响。
      const ownNames = g.guid ? [...(this.aliases.namesByGuid.get(g.guid) ?? [])] : [];
      const rowName =
        ownNames[0] || this.nameFor(slot, entity, to) || `未知名 · 实体 #${entity}（存档 userinfo 为空）`;
      rows.push({
        key: rows.length,
        name: rowName,
        aliases: this.aliasesFor(g.guid, rowName),
        guid: g.guid,
        observeFrames: facts ? facts.observeFrames : 0,
        sampledFrames: facts ? facts.frames : 0,
        seconds: facts ? facts.seconds : 0,
        observeSeconds: facts ? facts.observeSeconds : 0,
        // 死后自由视角（T-714）：与观察时长分开标注，不参与观察占比
        deadSeconds: facts ? facts.deadSeconds : 0,
        isBot: g.isBot,
        human: g.human,
        entity,
        entities: g.entities,
        spans,
        connected: mergeSpans(g.sessions.map((s) => ({ from: s.from, to: s.to, entity: s.entity }))).map((s) => ({ from: s.from, to: s.to })),
        from,
        to,
        moving: facts ? facts.extent : 0,
        hasTrack,
        team: facts && facts.teams.length > 0 ? teamLabel(facts.teams[0]) : '—',
        kicks: g.sessions.filter((s) => /踢|kick/i.test(s.reason ?? '')).length,
        deaths: facts ? facts.deaths.length : 0,
      });
    }
    // ── ② 有轨迹但更新流里没有的实体（录制机器人：只在签名表里、从不更新 userinfo）──
    // 同一实体可能有多段在场窗（实体号回收）⇒ 先按实体归组，一行画多段，不拆成多行。
    const winByEntity = new Map<number, PresenceWindow[]>();
    for (const p of this.presenceWindows()) {
      const entity = p.slot + 1;
      const list = winByEntity.get(entity);
      if (list) list.push(p);
      else winByEntity.set(entity, [p]);
    }
    for (const [entity, ws] of winByEntity) {
      if (covered.has(entity)) continue;
      const spans = ws.map((w) => ({ from: w.from, to: w.to, entity }));
      const facts = trackFactsAcross(tracks, spans, this.tickInterval);
      const head = ws[0];
      rows.push({
        key: rows.length,
        name: this.nameFor(head.slot, entity, head.to) || `未知名 · 实体 #${entity}（存档 userinfo 为空）`,
        // 这一支没有 userinfo 会话 ⇒ 没有 guid 可查别名（聊天里连不连得上另说，见详情面板的说明）
        aliases: [],
        guid: '',
        observeFrames: facts ? facts.observeFrames : 0,
        sampledFrames: facts ? facts.frames : 0,
        seconds: facts ? facts.seconds : 0,
        observeSeconds: facts ? facts.observeSeconds : 0,
        deadSeconds: facts ? facts.deadSeconds : 0,
        isBot: head.isBot,
        // 这一支来自「可用轨迹」而没有 `userinfo` 会话 ⇒ 无 guid 可判，**不当作真账号**
        human: false,
        entity,
        entities: [entity],
        spans,
        connected: spans.map((s) => ({ from: s.from, to: s.to })),
        from: spans[0].from,
        to: spans[spans.length - 1].to,
        moving: facts ? facts.extent : 0,
        hasTrack: true,
        team: facts && facts.teams.length > 0 ? teamLabel(facts.teams[0]) : '—',
        kicks: 0,
        deaths: facts ? facts.deaths.length : 0,
      });
    }
    this.rosterCache = rows.sort((a, b) => a.from - b.from);
    return this.rosterCache;
  }

  /**
   * **「可用视角」的轨迹表**（实体号 → 轨迹），过滤口径同 `presenceWindows`
   * （采样够多、玩家类、实体号 1..64）。
   *
   * 花名册行与详情的读数裁切都从这张表取（`trackFactsAcross`）—— 表只有这一份，
   * 两处口径才不会分叉（T-726 判据③）。
   */
  private viewTracks(): Map<number, PlayerTrack> {
    if (!this.viewTrackCache) {
      this.viewTrackCache = new Map(this.presenceWindows().map((p) => [p.slot + 1, p.track]));
    }
    return this.viewTrackCache;
  }

  /**
   * **占用身份表**：把「占用会话」按**身份**合并 —— 花名册要回答的是「这段录像里有谁」。
   *
   * 合并键（判据取自 `player_info_s` 的两个字段，实测本仓夹具可区分）：
   * - **guid 不是 `BOT`** ⇒ 键 = guid：同一名真人跨槽位算一人（实测 `LuoXuan` 在槽 6 与槽 4 各出现
   *   一次、`guid` 同为 `[U:1:196340649]`，逐条事件成行时名单上会出现两个同名的他）；
   * - **guid 是 `BOT`** ⇒ 键 = 槽位：`BOT` 是**所有**机器人共用的 guid，无法据此区分具体哪一台；
   *   同一槽位上的多次重连按「同一台被复用」处理 —— 正是 owner 指出的场景（实测 3 台回放机器人
   *   各重连 3 次：每台的 `userId` 每次都变、名字不变、guid 恒为 `BOT`，逐条事件成行时
   *   11 条事件会摊成 11 行，而真实身份只有 3 台 + 1 名真人）。
   *
   * 返回的 `entities` 是该身份占过的全部实体号（升序）；`from` / `to` 是**占用事件**的并集
   * —— 有位姿时由 `roster` 换成采样窗口的并集（占用会话的 `to` 会一路记到片尾）。
   *
   * `sessions` 是**逐次在场的原始记录**（每次占用一条，带它自己的实体号与 tick 区间）：
   * 身份合并会抹掉「同一个人中途退出又进来」这件事，而这件事必须能被看见 ——
   * `roster` 用它算出该行的**区间列表** `spans`（owner 实测：`LuoXuan` 进过一次服、退出、又进来，
   * 而合并后的行显示成一段连贯的在场）。
   */
  private occupancyIdentities(): Array<{
    entities: number[];
    /** 真账号的 guid（bot 为空串）；别名表按它取该人的其它写法。 */
    guid: string;
    isBot: boolean;
    /** 该身份是不是**真账号**（`userinfo` 里 guid 非空且不是 `BOT`）。见 `RosterRow.human`。 */
    human: boolean;
    from: number;
    to: number;
    sessions: Array<{ entity: number; from: number; to: number; reason?: string }>;
  }> {
    const groups = new Map<
      string,
      {
        entities: Set<number>;
        guid: string;
        isBot: boolean;
        human: boolean;
        from: number;
        to: number;
        sessions: Array<{ entity: number; from: number; to: number; reason?: string }>;
      }
    >();
    for (const s of this.occupancySessions()) {
      const human = s.guid.length > 0 && s.guid !== 'BOT';
      const key = human ? `g:${s.guid}` : `s:${s.slot}`;
      const one = { entity: s.slot + 1, from: s.from, to: s.to, reason: s.endReason };
      const cur = groups.get(key);
      if (!cur) {
        groups.set(key, {
          entities: new Set([s.slot + 1]),
          guid: human ? s.guid : '',
          isBot: s.isBot,
          human,
          from: s.from,
          to: s.to,
          sessions: [one],
        });
        continue;
      }
      cur.entities.add(s.slot + 1);
      cur.isBot = cur.isBot && s.isBot;
      cur.human = cur.human || human;
      cur.from = Math.min(cur.from, s.from);
      cur.to = Math.max(cur.to, s.to);
      cur.sessions.push(one);
    }
    return [...groups.values()].map((g) => ({
      entities: [...g.entities].sort((a, b) => a - b),
      guid: g.guid,
      isBot: g.isBot,
      human: g.human,
      from: g.from,
      to: g.to,
      sessions: g.sessions.sort((a, b) => a.from - b.from),
    }));
  }

  /**
   * **占用会话表**：某槽位一次「进服 → 换人/退场」= 一条。
   *
   * 由 `demo/sessions.ts` 的状态机产出：同槽同 `userId` 的 userinfo 只算改名、换 `userId` 才切会话，
   * 聊天里的断开公告（带 SteamID + 原因）优先于"下一条 userinfo"收口。粒度是「占用会话」而不是「实体」——
   * 一个实体可以先后被多个人占用（记录机器人换 uid 重连、回放机器人轮流上任），且槽位被谁占用不依赖顺序。
   */
  private occupancySessions(): OccupancySession[] {
    if (this.sessionsCache) return this.sessionsCache;
    if (!this.result) return [];
    // 会话由 `demo/sessions.ts` 的状态机统一产出（按事件推，不依赖槽位顺序）；这里只做形状适配。
    const out: OccupancySession[] = buildSessions(this.result, this.totalTicks).map((s) => ({
      slot: s.slot,
      name: s.name,
      guid: s.guid,
      isBot: s.isBot,
      from: s.from,
      to: s.to,
      endReason: s.endReason,
      fromDisconnect: s.end === 'disconnect',
    }));
    this.sessionsCache = out;
    return out;
  }

  /**
   * **名字三级兜底**（顺序固定，判据都是「拿得到才用」）：
   *
   * 1. `userinfo` **更新流**里该槽位在 `atTick` 时的名字（时变名：记录机器人沿用同一人物改名）；
   * 2. `playerInfos`（**签名表**快照）里该槽位的名字 —— 更新流里没有的槽位只能靠它
   *    （实测槽 0 = 录制机器人 `ERDY-SURF Recorder` 从不更新，删掉这一级它就无名可显示）；
   * 3. 实体流里的类名 + 实体号（`CCSPlayer #3`）。
   *
   * 缺了第 2 级就会出现「有名单但一个名字都不显示」：本仓夹具的**唯一**一条可用轨迹恰好是
   * 槽 0 的录制机器人，而它不在更新流里 ⇒ 整份花名册只剩类名兜底串。
   */
  private nameFor(slot: number, entity: number, atTick: number): string {
    const live = this.nameAtSlot(slot, atTick);
    if (live.length > 0) return live;
    const signed = this.result?.playerInfos.find((p) => p.slot === slot)?.name;
    if (signed !== undefined && signed.length > 0) return signed;
    const cls = this.result?.players.find((t) => t.entityIndex === entity)?.className;
    return cls ? `${cls} #${entity}` : `#${entity}`;
  }

  occupancyMarks(): Array<{ ratio: number; items: Array<{ name: string; isBot: boolean; entity: number }> }> {
    const total = Math.max(1, this.totalTicks);
    const presence = this.presenceWindows();
    return this.buildEvents().map((e) => ({
      ratio: clamp(e.tick / total, 0, 1),
      items: presence
        .filter((p) => e.tick >= p.from && e.tick <= p.to)
        .map((p) => ({ name: p.name, isBot: p.isBot, entity: p.slot + 1 })),
    }));
  }

  /**
   * **占用事件**：从 `userinfoTimeline` 里按「槽位的 `userId` 发生变化」抽出进服 / 换人点。
   *
   * `userinfo` 的条目值是 `player_info_s`：名字在偏移 0（32 字节，NUL 终止）、`userID` 在 32
   * （i32 小端）、`guid` 在 36（33 字节）。同一个槽位 `userId` 变了就说明**换了一个占用者**
   * （真人进出、或记录机器人重连），这正是「谁什么时候进服/退服」可测的定义。
   * 解码出替换字符（U+FFFD）的条目是录像里个别未解对的记录，**跳过而不展示乱码**。
   */
  private buildEvents(): Array<{ tick: number; slot: number; name: string; userId: number; guid: string; isBot: boolean }> {
    const out: Array<{ tick: number; slot: number; name: string; userId: number; guid: string; isBot: boolean }> = [];
    // 去重键是**记录自己的槽号**（一个条目可能含多条 `player_info_s`，槽号 ≠ 条目键）；
    // 名字/guid 的可打印性与 userID 合理性统一在解码器里判（T-699 收敛口径）。
    const lastUid = new Map<number, number>();
    for (const snap of userinfoTimeline) {
      for (const ent of snap.entries) {
        for (const rec of decodePlayerInfoRecords(ent.value, ent.idx)) {
          if (lastUid.get(rec.slot) === rec.userId) continue;
          lastUid.set(rec.slot, rec.userId);
          out.push({ tick: snap.tick, slot: rec.slot, name: rec.name, userId: rec.userId, guid: rec.guid, isBot: rec.isBot });
        }
      }
    }
    return out;
  }

  /**
   * 按「一个身份 + 实际要看的那个实体」拼出详情主体。
   *
   * 为什么要分别给「身份」与「实体」（T-719）：同一身份可以先后占多个实体（`identity.spans` 的每段
   * 自带实体号），跳转落到的是**此刻那一段**的实体；而读数要按**整个身份**的在场区间裁切。
   */
  private subjectFor(entity: number, identity: RosterRow | null, name?: string): DetailSubject {
    const info = this.rows.find((x) => x.info.entityIndex === entity)?.info ?? null;
    const track = this.result?.players.find((t) => t.entityIndex === entity) ?? null;
    const spans = identity?.spans ?? [];
    const slot = info ? info.slot : entity - 1;
    return {
      name: (name ?? identity?.name ?? '').trim() || this.nameAtSlot(slot) || (info?.name ?? '') || `槽 ${slot}`,
      entity,
      slot,
      userId: info?.userId ?? 0,
      guid: identity?.guid || info?.guid || '',
      isBot: identity?.isBot ?? info?.isBot ?? false,
      track,
      // **区间裁切 + 跨轨迹合并**：该身份自己的在场区间 —— 同一实体被多位占用者共用时，不裁切就会把
      // 别人的队伍 / 生命 / 阵亡算进这一行（T-719 实测两人读数一字不差）；一个身份占过多个实体时，
      // 只取其中一条轨迹又会漏掉别的段（T-726）。故与花名册行走同一份实现 `trackFactsAcross`。
      // 该身份没切出在场段（`spans` 为空）时才退回「整条实体轨迹」的整条口径，并在读数说明里注明。
      facts:
        spans.length > 0
          ? trackFactsAcross(this.viewTracks(), spans, this.tickInterval)
          : track
            ? trackFacts(track, this.tickInterval)
            : null,
      spans,
      entities: identity?.entities ?? [entity],
      identity,
    };
  }

  /**
   * **按实体号回查身份 —— 但优先沿用「现在正在看的那个人」**。
   *
   * 花名册一行 = 一个身份，位姿却按实体存：同一实体先后被多人占用时（boreas2 实测槽 4/5 都出现过）
   * 单纯按实体号回查只会拿到**第一条**同实体的行。自动跟随是逐帧按实体号换绑的（`app.ts` 的
   * `pickEntity(seg.entity)`），于是刚点中的人会被同实体的另一个人顶掉（浏览器实测：
   * 点「？！刚刚？！」后详情又跳回「西绪弗斯」）。判据取『当前主体占过这个实体』，
   * 命中就继续用它；没命中（真的是另一个人/别的段）才按实体号回查。
   */
  private identityFor(entity: number): RosterRow | null {
    const cur = this.detailSubject?.identity ?? null;
    if (cur && cur.entities.includes(entity)) return cur;
    return this.rosterFor(entity);
  }

  /**
   * 详情面板当前该显示的那个**身份**（T-719）。
   *
   * 两条来源归一成一种形状：① `detailSubject`（用户刚点了花名册某一行 / 刚跳转到某人）——它是权威，
   * 因为同一实体可能被多条身份行共用；② 没有主体时（首渲染、载入后的默认详情）按 `rows[selected]`
   * 的实体回查身份。两条都**按该身份自己的 spans 裁切**读数，拿不到区间才退回整条轨迹并如实标注。
   */
  private detailView(): DetailSubject | null {
    if (this.detailSubject) return this.detailSubject;
    if (this.selected < 0 || this.selected >= this.rows.length) return null;
    const entity = this.rows[this.selected].info.entityIndex;
    return this.subjectFor(entity, this.rosterFor(entity));
  }

  /** 选中玩家的详细信息；缺失项如实写「未采到」并给出原因，不留空也不编造。 */
  private renderDetail(): void {
    const v = this.detailView();
    if (v === null) {
      this.detail.innerHTML = '<div class="dmp-empty">本录像的 `userinfo` 表里没有可解出的玩家条目。</div>';
      this.note.textContent =
        '说明：玩家名单来自 `userinfo` 字符串表（按 `player_info_s` 布局解码）。表里没有条目时本面板无内容可显示。';
      return;
    }
    // 渲染主体一律走 `v`；`i` / `row` 两个名字保持原样，只为让下面那段模板不必重排
    const i = { slot: v.slot, entityIndex: v.entity, userId: v.userId, guid: v.guid, isBot: v.isBot, name: v.name };
    const row = { facts: v.facts, track: v.track, span: null };
    const kind = i.isBot ? '服务器机器人' : i.guid ? '真人' : '真伪未知';
    // **取舍**：看板上只留「看录像时要判断的几件事」——**身份**（真人还是脚本）、**在场区间**、
    // **队伍 / 生命**、**位姿有没有采到**。槽号 / 实体号 / userID / guid / 采样帧数 / 世界跨度 /
    // yaw 跨幅 / 类别与属性表名 / 阵亡时刻都是解析内部量，堆在板上只会挤占视线；
    // 它们全部收进悬停提示（`title`），需要排查时停一下就能读到。
    const facts = row.facts;
    // **在场 = 这个身份自己的区间**（T-719）：`spans` 按起点升序且已并段，首段起点与末段终点就是这一行的时间范围。
    // 原先取整条实体轨迹的窗口 ⇒ 同一实体上先后三位占用者的读数完全一样。
    const spanText =
      v.spans.length > 0
        ? this.fmtClock(this.secAt(v.spans[0].from)) +
          '–' +
          this.fmtClock(this.secAt(v.spans[v.spans.length - 1].to)) +
          (v.spans.length > 1 ? `（在场分 ${v.spans.length} 段）` : '')
        : '—';

    const teamText = facts && facts.teams.length > 0 ? facts.teams.map((t) => teamLabel(t)).join(' / ') : '—';
    // 生命：区间 + 阵亡次数 + 阵亡时刻（后两项直接来自 `PlayerSample.health` / `lifeState`）
    const hpText = facts?.hp
      ? `${facts.hp.min}–${facts.hp.max}` + (facts.deaths.length > 0 ? `，阵亡 ${facts.deaths.length} 次` : '')
      : facts && facts.deaths.length > 0
        ? `阵亡 ${facts.deaths.length} 次（未下发血量）`
        : '—';
    const deathTimes =
      facts && facts.deaths.length > 0
        ? `；阵亡时刻 ${facts.deaths.map((s2) => this.fmtClock(s2)).join('、')}`
        : '';
    // **死亡后的自由视角**（T-714，单独一格，不并进观察占比）：死后 `m_iTeamNum` 仍是 2/3，
    // 但那段位姿同样不是本人走位。没有这一段时这一格整对不渲染，不占地方。
    const deadText =
      facts && facts.deadSeconds > 0
        ? `${Math.round(facts.deadSeconds)} 秒` +
          (facts.seconds > 0 ? `（${Math.round((facts.deadSeconds / facts.seconds) * 100)}%）` : '')
        : '';
    // **同一身份占过多个实体时如实列出**（花名册按身份合并成一行，位姿却是按实体存的）：
    // 跳转只能落到当前这一段的主实体，其余实体在这里点名，避免读者以为「这个人只有这一条轨迹」。
    // 身份信息来自 `detailView()`（`rows` 是「按 userinfo 条目」的另一张表，同一实体的多行无法区分）。
    const others = v.entities.filter((e) => e !== i.entityIndex);
    const alsoAt = others.length > 0 ? `；同一身份另有实体 ${others.map((e) => `#${e}`).join('、')}` : '';
    // **读数口径如实写出来**（T-719）：是切到这个身份自己的区间，还是只能退回整条轨迹
    const scopeNote =
      v.spans.length === 0
        ? '读数口径 整条实体轨迹（该身份未切出在场段）'
        : v.facts === null
          ? '读数口径 该身份在场区间内没有任何采样'
          : `读数口径 该身份自己那 ${v.spans.length} 段在场区间`;
    const internals = facts
      ? `槽号 ${i.slot}；实体号 #${i.entityIndex}；userID ${i.userId}；guid ${i.guid || '（空）'}；` +
        `类别 ${row.track?.className ?? '—'}（${row.track?.dtName ?? '—'}，classId ${row.track?.classId ?? '—'}）；` +
        `采样帧数 ${facts.frames}；世界跨度 ${facts.distance.toFixed(0)} u；yaw 跨幅 ${facts.yawRange.toFixed(1)}°；` +
        `已死采样 ${facts.deadFrames} 条` +
        (facts.deadSeconds > 0 ? `（其中死亡后的自由视角 ${Math.round(facts.deadSeconds)} 秒，时间加权）` : '') +
        `${deathTimes}${alsoAt}；${scopeNote}`
      : `槽号 ${i.slot}；实体号 #${i.entityIndex}；userID ${i.userId}；guid ${i.guid || '（空）'}；未采到位姿${alsoAt}；${scopeNote}`;
    // **人物名牌**（与「录像」页同一套语彙）：轨迹色点 + 名字 + 角色标签。
    // 色点取该实体的**轨迹配色**（`rows` 里按序号分配，与录像页的 `.track-dot` 同源），
    // 这样「看板上这个人 / 3D 里那条轨迹」一眼能对上，不必读文字。
    const color = '#' + (this.trackColor ?? this.colorOf(i.entityIndex)).toString(16).padStart(6, '0');
    const tag = i.isBot ? '脚本' : i.guid ? '真人' : '未知';
    this.detail.innerHTML = `
      <div class="dmp-who-head">
        <span class="dmp-who-dot" style="background:${color}" title="轨迹配色（与录像页的轨迹点同源）"></span>
        <span class="dmp-who-name">${this.esc(
          // **以用户点的那一行为准**（跨实体号也认）：同一实体被多条身份行共用时，按签名表槽位
          // 取名字会把两个人对调（浏览器实测：点 GenShin 显示西绪弗斯、反之亦然）。
          // 自动跟随 / 过关记录跳转没有「点的那一行」，改按实体号回查身份（见 `detailView`）。
          v.name,
        )}</span>
        <span class="dmp-who-tag${i.isBot ? '' : ' human'}">${tag}</span>
      </div>
      <div class="dmp-grid" title="解析内部量（排查用）：${this.esc(internals)}">
        <span>在场</span><b>${spanText}</b>
        <span>队伍</span><b>${this.esc(teamText)}</b>
        <span>生命</span><b>${this.esc(hpText)}</b>${
          // **死亡后的自由视角**（T-714）：与观察时段分开一格；没有这一段时整对不渲染
          deadText ? `\n        <span>死后视角</span><b>${this.esc(deadText)}</b>` : ''
        }
      </div>
      </div>`;
    // **这里原先还有一个「tick 采样点」复选框**（逐实体的 `.dmp-opts`）—— owner 实测：
    // 它与时间轴 `.tl-opts` 里的同名开关**功能重叠且互相打架**（两处写同一件事，
    // 面板那处点不动/状态对不上），已按 owner 要求**移除**；tick 点的显隐现在只有
    // 时间轴那一处开关，逐人默认显隐仍由 `tickVisibleFor()` 提供（见其注释）。
    // **这段说明不再常驻**（owner：把地方让给对话区）：它讲的是「采样从哪来、为什么会不全」，
    // 属于一次性阅读的背景，回答一次就够 ⇒ 只作为详情面板的悬停提示保留，正文不再占行。
    this.note.textContent = '';
    this.detail.title = row.facts
      ? '说明：位姿采样自实体增量流；本工程该层尚未逐位对齐，故区间未必完整。队伍与生命取自同一批采样里的 m_iTeamNum / m_iHealth / m_lifeState。'
      : '说明：本条录像未采到该玩家的位姿 —— `CCSPlayer` 没有类别基线，坐标只能靠增量下发，而该层尚未逐位对齐。';
  }

  /**
   * 把实体号对应的轨迹交给外部（`apps/viewer/src/app.ts` 的录像会话负责 `addTrack` +
   * 切第一人称视角 + 播放）。
   *
   * `.dem` 的位姿**只能从实体流里取**（玩家类没有类别基线），所以「跳到某玩家的视角」等价于
   * 「用该玩家的实体轨迹建一条轨道并跟随」。轨迹不存在时**如实报缺**，不假装跳过去了。
   * 花名册行的点击与（可选）外部脚本的内省都走这里。
   */
  pickEntity(entityIndex: number): void {
    this.jumpTo(entityIndex);
  }

  private jumpTo(entityIndex: number, picked?: RosterRow): void {
    const r = this.result;
    // **点一个人 = 从他「该看的那一段」进去**（一行会对应多段 / 多条实体轨迹）：
    // · 播放头**正落在**他某一段里 ⇒ 就那一段（不把播放头甩到他另一段的起点）；
    // · 否则 ⇒ 调用方给的那条（点花名册给的是**他最早那一段**的实体；时间轴自动跳过缺口时
    //   给的是**下一段**的实体 —— 两者都靠「不给覆盖项就原样用」这条统一处理）。
    // **优先用「用户点的那一行」**（T-718 剩余半环）：同一实体可能被多条身份行共用 ——
    // boreas2 实测西绪弗斯与 GenShinEnjoyer8267 都用过实体 #6，只按实体号回查身份会拿到**别人的**区间，
    // 于是点 GenShin 却跳到西绪弗斯的段首（实测时钟从 0:00 跳到 5:50，而 GenShin 的段首是 41:41）。
    // 身份解析「先认现在看的是谁」（见 `identityFor`）：自动换绑只换段、不偷偷换人
    const identity = picked ?? this.identityFor(entityIndex);
    let target = entityIndex;
    let seekTo: number | null = null;
    if (identity) {
      const nowTick = this.opts.currentTick ? this.opts.currentTick() : -1;
      const covering = identity.spans.find((s) => nowTick >= s.from && nowTick <= s.to) ?? null;
      if (covering) {
        // **段内 ⇒ 不动播放头**（owner 2026-10-16 规则）
        target = covering.entity;
      } else if (identity.spans.length > 0) {
        // **段外 ⇒ 跳到「播放头之后的第一段」开头；没有下一段就回第一段开头**（同一条规则）
        const next = identity.spans.find((s) => s.from > nowTick) ?? identity.spans[0];
        target = next.entity;
        seekTo = this.secAt(next.from);
      }
    }
    const track = r?.players.find((t) => t.entityIndex === target);
    if (!r || !track || track.samples.length < 2) {
      // 没采到位姿也照样把详情切到这个人：点了谁就该看到谁，只是读数里如实写「未采到位姿」
      this.detailSubject = this.subjectFor(entityIndex, identity, picked?.name);
      this.lastPickedEntity = entityIndex;
      this.renderDetail();
      (this.opts.onNotice ?? ((s: string) => { this.note.textContent = s; }))(
        `实体 #${entityIndex} 在本录像里没有可用位姿（该层解析尚未对齐），无法切到它的视角。`,
      );
      return;
    }
    // 从这里起的「这个人」一律指解析出来的目标实体（同一身份，或许落在另一个槽位）
    entityIndex = target;
    const rule = this.opts.rule?.();
    if (!rule) return;
    // **名字的级别顺序**（都取「拿得到才用」）：花名册那一行的名字 → `userinfo` 条目里的名字 →
    // 「#实体号 类别名」。花名册排第一是因为**它才是看板上正在显示的那个名字** ——
    // 走 `userinfo` 条目表（`buildRows` 按签名表建）时，中途加入的真人根本不在表里，
    // 于是看板行写着 `LuoXuan`、详情却退回 `#5 CCSPlayer`（两者当场互相打脸）。
    const rosterRow = this.rosterFor(entityIndex);
    const row = this.rows.find((x) => x.info.entityIndex === entityIndex);
    // 名字同样以「点的那一行」为准（同一实体被多行共用时，回查会拿到别人的名字）
    const rosterName = (picked?.name ?? rosterRow?.name ?? '').trim();
    const label =
      rosterName ||
      (row?.info.name && row.info.name.length > 0 ? row.info.name : `#${entityIndex} ${track.className}`);
    // **详情面板要跟着换人**：这条路径以前只同步 `selected`，而 `selected` 按实体号找的是
    // **第一条**同实体的条目 ⇒ 同一实体被多条身份行共用时点第三条仍显示第一条（T-719）。
    // **记住"当前跟随的是谁"**：详情名牌与信息条都以它为准（见 `refreshRosterState`）。
    this.lastPickedEntity = entityIndex;
    this.lastReportedName = label;
    const idx = this.rows.findIndex((x) => x.info.entityIndex === entityIndex);
    if (idx >= 0) {
      this.selected = idx;
    } else {
      // **`userinfo` 条目表里没有这个人**（实测这些录像该表只覆盖部分槽位，中途加入的真人不在其中）⇒
      // 补一条兜底行并按实体号回推槽位：槽号取 `实体号 − 1` 而不是 -1，这样详情名牌能继续按 tick 轮换
      // （`refreshRosterState` → `nameAtSlot(槽号, tick)`）；`userId` / `guid` 如实留空。
      // 不补的话 `selected` 指不到他，`refreshRosterState` 的改名通知会停在上一个人身上。
      const s = track.samples;
      this.rows.push({
        info: { slot: rosterRow ? entityIndex - 1 : -1, entityIndex, name: label, userId: 0, guid: '', isBot: false },
        track,
        span:
          s.length > 0
            ? { from: s[0].tick * this.tickInterval, to: s[s.length - 1].tick * this.tickInterval }
            : null,
        facts: trackFacts(track, this.tickInterval),
      });
      this.selected = this.rows.length - 1;
    }
    // **详情主体 = 这个人**（T-719）：同一实体被多条身份行共用时只有「点的那一行」能区分开；
    // 主体带着该身份自己的在场区间，队伍 / 生命 / 阵亡都按它裁切（详见 `subjectFor`）。
    this.detailSubject = this.subjectFor(entityIndex, identity, label);
    this.renderDetail();
    const clip = trackToClip(track, r, rule, () => label);
    this.opts.onClip?.(clip);
    // **最后再动播放头**：onClip 里 app 会建轨道 / 切视角，先 seek 会被它覆盖（T-715）
    if (seekTo !== null) this.opts.onSeek?.(seekTo);
  }

  private esc(s: string): string {
    return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  }
}
