/** Source 录像（`.dem`）专用面板。 */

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
import { FILE_KIND_LABEL, sniffFileKind } from './support/filekind.js';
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

/** userinfo 名称时间线的预解码索引（载入后不变）。 */
interface SlotNameIndex {
  /** 槽位 → 该槽位的全部名称事件（按快照顺序，tick 单调不减）。 */
  bySlot: Map<number, SlotNameEvent[]>;
  /** 同 `bySlot`，但只收「条目键号 == 记录槽号」的事件（`nameAndGuidAtSlot` 的旧口径）。 */
  byKeyedSlot: Map<number, SlotNameEvent[]>;
  /** guid → userinfo 里见过的名字（别名表用；与旧 `accountNames` 同口径）。 */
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

/** 把同一身份的多次在场并成互不重叠的区间列表（按起始升序）。 */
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

/** 一条采样是不是观察/未分配状态（team 0 = 未选阵营、1 = 观察者）。 */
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

/** 一条轨迹的运动 + 生命体征汇总：全部取自采样里已有的字段，不做推算。 */
interface TrackFacts {
  frames: number;
  distance: number;
  yawRange: number;
  /** 本人走位跨度（世界包围盒对角线，HU）：只取非观察采样的包围盒。 */
  extent: number;
  teams: number[];
  hp: { min: number; max: number } | null;
  deaths: number[];
  deadFrames: number;
  /** 死亡后的自由视角时长（秒，时间加权，口径同 `observeSeconds`）。 */
  deadSeconds: number;
  /** 观察/未分配的采样条数（`team === 0` 未选阵营 / `1` 观察者）。 */
  observeFrames: number;
  /** 这些采样点覆盖的总时长（秒）与其中观察/未分配的时长 —— 占比一律用这两个数算。 */
  seconds: number;
  observeSeconds: number;
}

/** 从一条轨迹的采样里切出落在 `ranges`（升序、互不重叠）内的采样段，追加到 `out`。 */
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

/** 一份采样集合的运动 + 生命体征汇总 —— 全仓唯一实现（花名册行与详情都走这里）。 */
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
      // 观察时段的位姿是镜头跟着别人：既不算他的走位（包围盒 / 朝向 / 位移），
      // 也不算「本人操作」的采样条数 —— 实测一位 98% 时间在观察的人，排除后跨度 46638 → 237 HU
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
      // 每条采样代表它到下一条之间的时长（段内最后一条沿用本段前一段的间隔）——占比按时间加权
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

/** 一整条轨迹的汇总（= 把这个实体的全部采样当一段）—— 用于「身份没有切出在场段」或「按实体而非身份看」的场合（`buildRows` / `jumpTo` 的整条口径）。 */
function trackFacts(track: PlayerTrack, tickInterval: number): TrackFacts | null {
  if (track.samples.length === 0) return null;
  return factsFromSegments([track.samples], tickInterval);
}

/** 一个身份自己的读数 —— 按它自己的在场区间逐段裁切，并跨轨迹合并。 */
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
  /** 载入入口收到不是 `.dem` 的文件时把原文件转发出去（由 `apps/viewer/src/app.ts` 的 `routeFile` 按内容改送到对应页面）。未提供该回调时只在看板上写一条错误文案、不做解析。 */
  onForeignFile?: (file: File) => void;
  /** 无法提供位姿时的提示出口。 */
  onNotice?: (text: string) => void;
  /** 面板自己的文件框选中文件后，交给 app 的 `routeFile`（与拖放走同一条入口，才能先清 tab 状态）。 */
  onRequestLoad?: (file: File) => void;
  /** 载入后把秒/tick 交给时间轴（逐 tick 微调按钮用它）。 */
  onTickRate?: (secPerTick: number) => void;
  /** 取当前播放位置的 tick（秒 × tick 率）。用于名称轮换：记录机器人共用同一人物、改名显示当前记录的关卡 ⇒ 名字是时变属性，必须按当前 tick 取，而不是取最后一张快照。 */
  currentTick?: () => number;
  /** .dem 载入成功后调用：外部据此放出胶片进度条（不必等建出轨道）。 */
  onLoaded?: () => void;
  /** 解析完成 / 清空时把产物推给录像信息条（`apps/viewer/src/ui/demometa.ts` 的 `DemoMetaStrip`）。解析失败或换文件时传 `null`，条上不留上一份录像的旧事实。 */
  onParsed?: (result: DemoParseResult | null, file: File, rosterCount: number) => void;
  /** 悬停花名册某一行时回调该行的活跃区间（秒，多段全给）；移开传 null。时间轴据此在条上临时画区间。 */
  onHoverSpan?: (spans: Array<[number, number]> | null) => void;
  /** 点了一个「过关记录」行 ⇒ 跳到那一跑（`toSec` = 会话内秒，已算好「播报时刻 − 用时 − 5 秒缓冲」）。 */
  /** 跳到这一跑的起点（旧入口，保留兼容；新 UI 的灰色时间改为跳消息本身）。 */
  onRecordJump?: (toSec: number, announceSec: number, player: string, level: string, durationSec: number) => void;
  /** 行尾按钮：把这一跑标进进度条并跳到它的起点（不再叫「扣减」）。 */
  onRecordSpan?: (toSec: number, announceSec: number, player: string, level: string, durationSec: number) => void;
  /** 让面板能动播放头：点花名册一行时，若播放头不在该身份的任何区间内，要跳到「下一段开头」（没有下一段则回第一段开头）。面板不持有播放器，故开这个通道。 */
  onSeek?: (sec: number) => void;
  /** 消息过滤（四个类别勾选框）变了 ⇒ 通知外部按新的可见集合重推一次消息。 */
  onChatFilter?: () => void;
  /** 按人物切换 tick 点（`entity` = 实体号，`on` = 是否显示）。 */
  onTickToggle?: (entity: number, on: boolean) => void;
  /** 「与视角绑定的那个人」的显示名变了时回调。`.dem` 的记录机器人会随关卡改名，而信息条显示的是跟随轨道的名字（建轨道那一刻定死）⇒ 外部据此改名并刷新信息条，否则名字会冻住。 */
  onWhoName?: (entity: number, name: string) => void;
}

/** Source 把实体号 1..64 留给玩家槽位；更大的实体号是地图物件 / NPC，不是「人物视角」。 */
const MAX_PLAYER_ENTITY = 64;

/** 花名册「算得上一条可用视角」的最小采样帧数。低于它的轨迹切过去看不出动作，不该当作可选视角。口径与 `presenceWindows` / `fastestAt` 一致（后者用 2，此处用 50）。 */
const ROSTER_MIN_SAMPLES = 50;

/** 文件大小的可读写法（看板右上角那一格）：小于 1 MB 用 KB，否则 MB（一位小数）。只服务于展示，不参与任何解析判断。 */
function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** 花名册行：一次在场（占用会话）或一条可用轨迹，二者合并后的呈现单位。 */export interface RosterRow {
  key: number;
  name: string;
  /** 这个人在录像里出现过的全部写法（本行当前显示名 + 聊天/连接行里同账号的其它名字）。 */
  aliases: string[];
  /** 真账号的 guid（bot / 无 userinfo 的行为空串）；用户手工并入名字时用它当键。 */
  guid: string;
  /** 观察/未分配的采样条数与该行统计用的总采样条数（比例见 `sampledFrames`；0 表示没统计到）。 */
  observeFrames: number;
  sampledFrames: number;
  /** 时长口径（秒）：观察占比用它算，避免采样密度带偏（见 `TrackFacts.seconds`）。 */
  seconds: number;
  observeSeconds: number;
  /** 死亡后自由视角时长（秒），与 `observeSeconds` 分开标注。 */
  deadSeconds: number;
  isBot: boolean;
  /** 该行是不是真账号（依据：`userinfo` 更新流里出现过 非空且不是 `BOT` 的 guid）。 */
  human: boolean;
  /** 该行的主实体号：点选跳转与轨迹配色取它 —— 主实体 = 他最早那一段的实体，于是「点这个人」= 从头看他，不会被他采样最长的那一段拽到中途（owner 实测过那版的问题）。 */
  entity: number;
  /** 该身份占过的全部实体号（升序，`entity` 必在其中）。 */
  entities: number[];
  /** 该身份逐次在场的区间（tick，升序，相邻/重叠已并段）—— `entities` 是「占过哪些实体」，这里是「什么时候在、什么时候不在」。 */
  spans: Array<{ from: number; to: number; entity: number }>;
  /** 连接区间（会话口径，与位姿无关）：被踢的人在重连窗口里"连着但没出生"，`spans` 里没有段，这里仍算在场。`spans` 回答"能不能看他的位姿"，`connected` 回答"他在不在服务器上"。 */
  connected: Array<{ from: number; to: number }>;
  from: number;
  to: number;
  moving: number;
  /** 该行是否有可用位姿轨迹。 */
  hasTrack: boolean;
  /** 队伍标签（`PlayerSample.team` → `teamLabel`）；没轨迹 / 没下发过队伍时为 `'—'`。 */
  team: string;
  /** 该行区间内的阵亡次数（无轨迹时为 0）。 */
  deaths: number;
  /** 该身份在场期间被管理员踢出的次数（出自断开公告）。 */
  kicks: number;
}

/** 「在场窗口」：一条实体轨迹的 tick 覆盖范围 + 它的生命体征汇总（花名册的候选行）。由 `presenceWindows` 计算并缓存在 `presenceCache` 里（载入后不变）。 */
interface PresenceWindow {
  slot: number;
  name: string;
  isBot: boolean;
  from: number;
  to: number;
  /** 本人走位跨度（非观察采样的世界包围盒对角线，HU）= 该轨迹 `trackFacts.extent`。 */
  moving: number;
  /** 该窗口对应的轨迹本身。 */
  track: PlayerTrack;
  team: number | null;
  deaths: number;
  /** 观察/未分配的采样条数与总采样条数（条数口径，仅留档；占比请用下面的秒数）。 */
  observeFrames: number;
  sampledFrames: number;
  /** 该窗口覆盖的时长（秒）与其中观察/未分配时长 —— 占比一律按这两个数算（见 `TrackFacts.seconds`）。 */
  seconds: number;
  observeSeconds: number;
  /** 其中死亡后自由视角的时长（秒）；与 `observeSeconds` 分开标注。 */
  deadSeconds: number;
}

/** 「占用会话」：一个槽位一次「进服 → 换人/退场」（由 `occupancySessions` 计算并缓存）。 */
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

/** 详情面板的取值主体：一个身份，以及只属于它的那些读数。 */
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
  /** 主体来自哪条花名册行（回查得到时）。 */
  identity: RosterRow | null;
}
export class DemoPanel {
  private readonly opts: DemoPanelOptions;
  /** 当前录像轨道的真实配色（由 `app.ts` 在建/换轨道后写入）。 */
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

  /** 按人物记住「tick 点已关闭」的实体号（默认全部显示 ⇒ 只记关闭的那些）。 */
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
  /** 「档案里连不到账号的名字」提示行；元素缺失时静默跳过。 */
  private aliasHint: HTMLElement | null = null;
  /** 详情面板当前读的身份（不是「当前跟随的实体」）。 */
  private detailSubject: DetailSubject | null = null;
  /** 四个类别里被勾选要过滤掉的那些（缺省全不勾 = 一条都不滤）。语义按 owner 的说法：「过滤掉…相关的」——勾上 = 不显示这一类。 */
  /** 过滤勾选：`true` = 只看这一类（定）。全不勾 = 全勾 = 默认全显示；只有勾了一部分时才真的过滤（见 `chatAllow`）。 */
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
  /** 载入后不变的中间结果缓存（`load` 起始处清空）。 */
  private presenceCache: PresenceWindow[] | null = null;
  /** 占用会话缓存（同上；`occupancySessions` 的结果载入后不再变）。 */
  private sessionsCache: OccupancySession[] | null = null;
  /** 载入序号：连续放入两份 .dem 时，只有最后一次载入允许写 UI（防止先发后至的解析覆盖新文件）。 */
  private loadSeq = 0;
  /** 花名册缓存（载入后不变）。 */
  private rosterCache: RosterRow[] | null = null;
  /** 「可用视角」轨迹表缓存（`viewTracks`；口径同 `presenceWindows`）。 */
  private viewTrackCache: Map<number, PlayerTrack> | null = null;
  /** 秒/tick（头部 `playbackTime / playbackTicks`）；`tickRate` 是它的倒数。 */
  private tickInterval = 1 / 66;

  /** 名称时间线预解码索引（`load` 解析完立即建；`reset` 清空）。 */
  private nameIndex: SlotNameIndex | null = null;
  /** 对话区渲染行的会话秒（升序；`refreshChatState` 的二分基础）。 */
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
          <div class="dmp-roster-list" id="demoRoster" hidden></div>
        </div>
      </div>
      <div class="sec sec-chat">
        <div class="sec-title">对话</div>
        <div class="sec-body">
          <div class="dmp-chat-filter" id="demoChatFilter"></div>
          <div class="dmp-alias-hint" id="demoAliasHint"></div>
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
    // 注：「运动优先（实验展平顺序）」开关已撤除（owner：用不上了）。
    this.input.addEventListener('change', () => {
      const f = this.input.files?.[0];
      // 清空 value：再次选同一个文件也要触发 change；并且走 app 的 routeFile，和拖放同一条入口。
      this.input.value = '';
      if (!f) return;
      if (this.opts.onRequestLoad) this.opts.onRequestLoad(f);
      else void this.load(f);
    });
  }

  /** 载入并解析一份 `.dem`。 */
  /** 清空本面板的载入态（换文件 / 关标签前调用）。 */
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
    // 在 load 内部先做一次全量清空：文件框（`#demoFile`）这条入口不经过 app 的 `routeFile`，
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
      // 口径 = `'playerPosed'`（玩家类 + 有世界坐标即可，朝向缺省记 0），不是 `'posed'`。
      result = parseSourceDemo(buf, { sampleMode: 'playerPosed' });
    } catch (e) {
      this.meta.textContent = `解析失败：${e instanceof Error ? e.message : String(e)}`;
      // 失败即清空信息条：留着上一份录像的服务器 / 事件数会被读成「这份文件就是这样」
      this.opts.onParsed?.(null, file, 0);
      return;
    }
    this.result = result;
    // 名称时间线预解码一次（`nameAtSlot` 在帧循环里按玩家逐个调用，见 `SlotNameIndex` 注释）。
    this.nameIndex = this.buildNameIndex();
    console.info('[demo] loaded', file.name, result.header.mapName, result.header.playbackTicks, 'ticks');
    // 别名表必须在渲染之前建好：`renderTimeline` 在下面第 601 行就画了，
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
    // 载入成功即通知外部：底部那条胶片进度条要立刻放出来，而不是等用户点了某个玩家、建出第一条轨道之后才出现 —— 那时进度条才冒出来会显得"没加载成功"。
    this.refreshAliasHint();
    this.opts.onParsed?.(result, file, this.roster(0).length);
    this.opts.onLoaded?.();
  }

  /** 把「玩家信息」与「玩家类轨迹」按实体号配成一行；轨迹缺失的行如实留空。 */
  /** 按当前 tick 取该槽位的显示名（名称轮换）。 */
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

  /** 按当前 tick 刷新「在服是谁」的抬头（名称轮换，帧循环调用）。 */
  refreshNames(): void {
    // 「在服」行已挪进 demoMeta（owner：花名册不显示在线状态）⇒ 到 meta 里找它。
    const head = this.meta.querySelector<HTMLElement>('.dmp-live');
    const count = this.meta.querySelector<HTMLElement>('.dmp-live-n');
    if (!head || this.rows.length === 0) return;
    const now = this.opts.currentTick ? this.opts.currentTick() : 0;
    // 只列此刻真的在区间里的人：原先遍历 `this.rows`（签名表快照）逐个取 `nameAtSlot`，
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
    // 人数取花名册里的实体数（不是签名表条目数）：签名表只给开局名单，中途加入的人
    // （实测真人 `LuoXuan` 就是中途加入）不在里面 ⇒ 用签名表会少报人头，与下面花名册对不上。
    const people = new Set(this.roster(0).map((r2) => r2.entity)).size;
    // 取舍（owner：把地方让给对话区）：地图 / 服务器 / 时长 / 玩家数这些事实现在由底部那条录像信息条（`apps/viewer/src/ui/demometa.ts` 写 `#demoInfo`）常驻展示，看板上再摆一遍就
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

  /** 在场区间：每条实体轨迹的 tick 覆盖范围 = 这个占用者「在场」的时间窗。 */
  private presenceWindows(): PresenceWindow[] {
    if (this.presenceCache) return this.presenceCache;
    const r = this.result;
    if (!r) return [];
    const out: PresenceWindow[] = [];
    for (const t of r.players) {
      // 只收录有有效视角的轨迹：采样点太少的实体切过去也看不出动作，不该占一个圆。
      if (t.samples.length < 50) continue;
      // 只收录玩家实体：`r.players` 里混着地图物件与 NPC（实测有 `CWorld #0`、`CBaseEntity #145`、 `CDynamicProp #148`、`CFuncRotating #149` 等），它们不是"人物视角"，列进花名册会让圆的数量与人对不上（owner 实测到的"数量对不上"）。
      if (t.entityIndex < 1 || t.entityIndex > MAX_PLAYER_ENTITY) continue;
      if (!isPlayerClass(t.className)) continue;
      const slot = t.entityIndex - 1;
      // 不再要求该槽在 `userinfo` 里有名字：原先这里有一条 `nameAtSlot(...) === '' ⇒ continue`，而实测这些录像的 `userinfo` 只有槽 0（录制机器人）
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
      // 运动量（本人走位跨度＝非观察采样的世界包围盒对角线）：给自动跟随当判据用。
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

  /** 时间线：横轴 = 录像时长；每位在场过的人一行。 */
  private renderTimeline(): void {
    // 花名册回到右侧看板（owner 定稿）：条上只留「当前视角人物的活跃区间」与「悬停高亮」，这里把所有活跃过的人（占用事件粒度，含中途加入的记录机器人）列成纵向列表。每行一根按整场时长换算的活跃条；
    const roster = this.roster(0);
    if (roster.length === 0) {
      this.track.innerHTML = '<div class="dmp-empty">这条录像里没有可解出的人物。</div>';
      this.track.hidden = false;
      return;
    }
    const total = Math.max(1, this.totalTicks);
    const rows = roster
      .map((p, i) => {
        // 观察占比：观察期间实体位姿是镜头跟着别人，必须让用户看得见，否则会以为轨迹是他走的
        // 按时间加权：采样事件驱动、间隔极不均，按条数算会失真（实测同一实体 47% → 7%）
        const obsPct = p.seconds > 0 ? Math.round((p.observeSeconds / p.seconds) * 100) : 0;
        // 死亡后的自由视角：死后 `m_iTeamNum` 仍是 2/3、
        // 不计入观察占比，但那段位姿同样不是本人走位（是死后镜头的自由观察）⇒ 单独给一条读数与一枚标记。
        const deadPct = p.seconds > 0 ? Math.round((p.deadSeconds / p.seconds) * 100) : 0;
        // 无位姿的行：区间条改弱色（内联，避免为这一个状态新增 CSS 规则）、时间读数后带「· 无位姿」。
        // 别用 `opacity` 内联压暗整行——`refreshRosterState` 每帧用它切换 `.off`（在线/离线），内联会盖掉它。
        const barFill = p.hasTrack ? '' : ';background:var(--muted)';
        // 连接段先画一层浅色：被踢/重连但没出生的时间在 `connected` 里有、在 `spans` 里没有，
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
        // 区间条按 `spans` 逐段画（此前一行只画一根条）：同一身份中途退出又进来时，断口在这里可见。
        const bars = p.spans
          .map((s) => {
            const left = clamp((s.from / total) * 100, 0, 100);
            const right = clamp((s.to / total) * 100, 0, 100);
            const w = Math.max(0.4, right - left);
            return '<i style="left:' + left.toFixed(3) + '%;width:' + w.toFixed(3) + '%' + barFill + '"></i>';
          })
          .join('');
        // 队伍与阵亡来自 `PlayerSample.team` / `health` / `lifeState`（`trackFacts` 汇总）：队伍做成一枚小标签贴在名字后，阵亡数接在时间读数后 —— 都不占新格子，长名仍然省略号收尾。
        const observeTag = obsPct >= 50 ? '<i class="dmp-who-observe" title="过半时间在观察（这段位姿是镜头跟着别人）">观</i>' : '';
        // 过半时间已死 ⇒ 一枚「亡」标记（与「观」并列；死后自由视角同样不是本人走位）
        const deadTag = deadPct >= 50 ? '<i class="dmp-who-dead" title="过半时间已死（死亡期间镜头自由观察，不是本人走位）">亡</i>' : '';
        const deaths = p.deaths > 0 ? ' · 阵亡 ' + p.deaths : '';
        // 被管理员踢出：断开公告里带原因，踢几次就在读数后标几次（时间轴上的断口与这句互为佐证）。
        const kicks = p.kicks > 0 ? ' · 被踢 ' + p.kicks : '';
        // 时间读数：多段时先报段数（读数格窄，逐段列全会被省略号吃掉），逐段时刻进悬停提示。
        const seg = p.spans.length > 1 ? p.spans.length + ' 段 ' : '';
        const spanList = p.spans.map((s) => this.fmtClock(this.secAt(s.from)) + '–' + this.fmtClock(this.secAt(s.to))).join('、');
        const alts = [...new Set(p.aliases.filter((a) => a && a !== p.name))];
        // 悬停只列解析出来的数据（别名 / 区间 / 被踢次数 / 有无位姿），不写解释性长句。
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
    // 抬头（`.dmp-live`）保留：`refreshNames` 每帧往这里写在服名单 + 轮换后的名字。
    // 「在服」抬头已撤（owner：不该显示在这里）——在线状态挪到 demoMeta 的 `#dmp-live` 显示。
    this.track.innerHTML = '<div class="dmp-roster">' + rows + '</div>';
    this.track.hidden = false;
    for (const btn of Array.from(this.track.querySelectorAll<HTMLButtonElement>('.dmp-who'))) {
      const p = roster[Number(btn.dataset.who)];
      if (!p) continue;
      // 悬停高亮该行的全部区间（多段时一次全亮，断口也能看见），不再只给一段。
      const spans: Array<[number, number]> = p.spans.map((s) => [this.secAt(s.from), this.secAt(s.to)] as [number, number]);
      btn.addEventListener('mouseenter', () => this.opts.onHoverSpan?.(spans));
      btn.addEventListener('mouseleave', () => this.opts.onHoverSpan?.(null));
      btn.addEventListener('click', () => this.jumpTo(p.entity, p));
    }
    this.refreshRosterState();
  }

  /** 取某实体所属的花名册行（同一身份可占过多个实体，故 `entity` 与 `entities` 都要查）；没有则 `null`。 */
  /** 把 `userinfoTimeline` 一次性解成按槽位分桶的事件数组（`SlotNameIndex`）。 */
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

  /** 真账号的已知名字（guid → userinfo 里见到的名字）。别名表用它把聊天里的候选名按完全同名连回账号（实测 boreas2 的 `KKKsc01` 没有连接行，只能这样连）。 */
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

  /** 刷新「档案里连不到账号的名字」提示：这些名字在聊天里出现过，但没有任何字段 能把它们连到账号（同一个显示名可能被两个账号先后用过 ⇒ 程序不硬猜，如实列出即可，不需要用户操作）。 */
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

  /** 按名字找人（供「点过关记录跳转」切视角）：先原样比，再按归一化名（剥服务器前缀）比，最后查别名表 —— 服务器改过名的人也能被认出来。 */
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

  /** 此刻这个实体属于哪个身份（同一实体被先后占用时按各自的 spans 判断）。 */
  identityAtTick(entity: number, tick: number): RosterRow | null {
    const rows = this.roster(0).filter((r) => r.entity === entity || r.entities.includes(entity));
    if (rows.length === 0) return null;
    return rows.find((r) => r.spans.some((s) => tick >= s.from && tick <= s.to)) ?? rows[0];
  }

  /** tick → 秒（整场口径，与 `secAt` 同一换算）；供外部换算花名册区间。 */
  secondsAt(tick: number): number {
    return this.secAt(tick);
  }

  /** 该身份此刻在不在场，在场返回此刻那一段（含该段对应的实体号），不在场返回 `null`。 */
  spanAt(entity: number, tick: number): { from: number; to: number; entity: number } | null {
    // 身份解析走 `identityFor`：同一实体被多条身份行共用时，`rosterFor` 只会给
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
  /** 按「当前时刻谁真的在动」挑一个人，给自动跟随用。返回实体号，无人可选时 null。 */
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
      // 速度要跨「上一次位置真正变化」的采样算，不能只看相邻一条。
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

  /** 建消息过滤那一行：四个类别各一个复选框（勾上 = 这一类过滤掉），后面跟该类共几条。 */
  private buildChatFilter(): void {
    this.chatFilter.innerHTML =
      '<span class="dmp-cf-title" title="勾上 = 这一类不显示">过滤</span>' +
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

  /** 当前生效的白名单：一个都没勾或全勾都返回 `null`（= 不过滤，默认全显示）；只有勾了一部分时，才只留勾上的那几类。 */
  private chatAllow(): Set<ChatKind> | null {
    const on = CHAT_KINDS.filter((k) => this.chatOnly[k]);
    return on.length === 0 || on.length === CHAT_KINDS.length ? null : new Set(on);
  }

  /** 过滤后的消息（浮层与「当前这一刻说了什么」都用这一份）；`tick` 原样保留，口径不变。 */
  filteredChat(): ReadonlyArray<{ tick: number; text: string }> {
    return filterChat(this.result?.chat ?? [], this.chatAllow());
  }

  /** 渲染对话区：录像内的文本消息，来源两条——`svc_Print` / `svc_StringCmd` / `svc_Disconnect`，以及 `svc_UserMessage` 的 SayText2（CS:S 用户消息号 4，玩家聊天与 SourceMod 的连接/掉线/计时播报走它）。 */
  private renderChat(): void {
    const r = this.result;
    const msgs = r?.chat ?? [];
    // 每类的条数（读数与删除线）：即使一条都没渲染也要刷新，否则过滤行会一直显示上一份录像的数
    const counts = countByKind(msgs);
    for (const k of CHAT_KINDS) {
      const n = this.chatFilter.querySelector<HTMLElement>('[data-n="' + k + '"]');
      if (n) n.textContent = counts[k] > 0 ? '×' + counts[k] : '';
      // 勾上的高亮（.on），没勾的压暗（.off）—— 不再用删除线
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
    // `data-at` 是会话内秒数（与时间轴同一口径）；正文原样转义，不解析颜色码。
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
      // 把两个相近但需求不同的功能拆开 ——
      // · 跳转挂在行首那个灰色时间上（点它 = 切到那人 + 跳到这一跑起点）
      // · 观看扣减留在行尾按钮上（把 落点→播报 这一段标进进度条、从观看时长里扣）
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
      // 标区间按钮（定稿）：标签 = 符号 + 记录开始时间（与行首灰色时间同口径）；
      // 点击 = 把这一跑标进进度条 并跳到它的起点。名字里不再出现「扣减」（那只是 owner 解释需求用的词），
      // 早先 tooltip 还写着「从观看时长里扣掉」—— 那是一句没有实现的承诺（全仓没有观看时长记账）。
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
          // 每一行的灰色时间都可点：跳到这条消息自己的时刻（不是"记录才可点"）。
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

  /** 按播放头刷新对话区（帧循环每帧调用，与花名册的在线态同一处）：已发生的行正常亮度（`.dmp-chat-on`）、未发生的压暗。 */
  private refreshChatState(): void {
    const now = this.secAt(this.opts.currentTick ? this.opts.currentTick() : 0);
    const box = this.chat;
    if (!box.firstElementChild) return;
    // 对话行按 tick 升序渲染 ⇒ 「已发生」的行是前缀：二分出前缀长度，只改跨越边界的行。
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

  /** 该实体的轨迹配色：与「录像」页的轨迹点同一种分配口径（按序号取模），这样看板上的色点与 3D 视口里那条轨迹颜色一致，不用读文字就能对上号。用实体号做稳定键 —— 同一实体每次进来颜色不变。 */
  private colorOf(entity: number): number {
    // 复用「录像」页那张色板（`TRACK_PALETTE`），并同样按下标取模 —— 两边同源同算法，
    // 于是看板上的色点与 3D 里的轨迹线是同一个颜色值，不是"看着差不多"。
    return TRACK_PALETTE[(entity - 1) % TRACK_PALETTE.length];
  }

  /** 某个人物应有的轨迹配色（`app.ts` 据此写入轨道，保证 3D 与看板一致）。 */
  colorFor(entity: number): number {
    return this.colorOf(entity);
  }

  /** 某个人物的 tick 点是否显示（app 在切到该人物时据此落到轨道上）。 */
  tickVisibleFor(entity: number): boolean {
    return !this.tickOff.has(entity);
  }

  refreshRoster(): void {
    this.refreshRosterState();
  }

  /** 逐帧更新每行：在线态（当前 tick 落在该行区间内 ⇒ 不透明，否则半透明）与显示名。 */
  private refreshRosterState(): void {
    const tick = this.opts.currentTick ? this.opts.currentTick() : 0;
    this.refreshChatState();
    const roster = this.roster(0);
    for (const btn of Array.from(this.track.querySelectorAll<HTMLButtonElement>('.dmp-who'))) {
      const p = roster[Number(btn.dataset.who)];
      if (!p) continue;
      // 在线 = 任意一段覆盖当前 tick（此前用并集 `from..to`，会把「中途退出的缺口」也算成在线）。
      const on = p.spans.some((s) => tick >= s.from && tick <= s.to);
      btn.classList.toggle('on', on);
      btn.classList.toggle('off', !on);
      // 名字按当前 tick 取（`roster` 里给的是窗口末端那一刻的名字，只作初值）。
      void tick;
    }
    // 详情里的「人物名牌」也要跟着 tick 走：它此前取建行时烘焙的 `row.info.name`，
    // 于是花名册在换名、详情却停在上一个名字（owner 实测「滚动名称没起效、被锁死」）。
    if (this.selected >= 0 && this.selected < this.rows.length) {
      const row = this.rows[this.selected];
      // 详情名牌也不再按 tick 改名：它取的 `row.info.slot` 来自签名表匹配，
      // 槽位复用后会显示成别人的名字（owner 实测：点 GenShinEnjoyer8267 显示「？！刚刚？！」）。
      const nm = this.nameAtSlot(row.info.slot, tick) || row.info.name;
      // 跟随中那个人改了名 ⇒ 通知外部（信息条据此改跟随轨道名；去重，避免每帧刷新）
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

  /** 供底部时间轴使用的占用标记：每个「进服 / 换人」点一条，带那一刻的在场名单。 */
  /** 此刻在场的人（供滑杆上的圆簇按播放头查询）。 */
  /** 录像总时长（秒），供播放器在还没有轨道时也能播放/暂停。 */
  totalSeconds(): number {
    return this.duration;
  }

  /** 录像的真实 tick 率（总 tick / 总秒数）。 */
  tickRate(): number {
    return this.duration > 0 ? Math.max(1, this.totalTicks) / this.duration : 1;
  }

  /** 全程总 tick，供时间轴把花名册的 tick 区间换算成时间标注。 */
  totalTickCount(): number {
    return Math.max(1, this.totalTicks);
  }

  /** 花名册 = 占用身份 ∪ 可用轨迹（一个人一行，不是「一次占用一行」、也不是「实体轨迹表」）。 */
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
    // ① 占用身份（已按身份合并）
    for (const g of this.occupancyIdentities()) {
      for (const e of g.entities) covered.add(e);
      // 逐次在场的区间列表（合并身份会抹掉「退出又进来」这件事）：每次占用一条，有位姿就用该实体的采样窗口（与点击跳转同口径），没有就用占用事件本身的 tick 区间；相邻/重叠的再并成一段，免得同一段被画成两条。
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
      // 主实体 = 他最早那一段的实体：点花名册就是「从头看他」，`jumpTo` 也以它为跳转基准
      // （早先取「采样最长的那段」，于是 0 s 点 `LuoXuan` 会越过第一段、直接跳到第二段开头 —— owner 实测）。
      const entity = spans.length > 0 ? spans[0].entity : g.entities[0];
      const slot = entity - 1;
      // 读数 = 该身份自己的那几段在场区间的汇总：逐段取「该段那条轨迹」再合并。
      const facts = trackFactsAcross(tracks, spans, this.tickInterval);
      // 该身份有没有「可用视角」（任一实体有采样窗口）—— 无位姿的行照常列出，只是点它切不过去。
      const hasTrack = g.entities.some((e) => (wins.get(e)?.length ?? 0) > 0);
      // 行的区间取自 `spans`（与进度条上画的区间、点击跳转同口径，见上面那段 `mergeSpans` 的说明）：
      // `spans` 已按 from 升序 ⇒ 首段起点、末段终点就是这一行的时间范围。没有任何位姿时才退回
      // 占用事件本身的并集（那时只有更新流能作证）。早先用实体窗口 ⇒ 同一槽位多身份的行读数一模一样。
      const from = spans.length > 0 ? spans[0].from : g.from;
      const to = spans.length > 0 ? spans[spans.length - 1].to : g.to;
      // 名字可能整场都取不到（实测：存档里该槽位的 userinfo 值长度为 0，见 boreas dem 的键 2/3）⇒ 与其留空，不如把「存档没给名字」这件事写在名字位上。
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
        // 死后自由视角：与观察时长分开标注，不参与观察占比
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
    // ② 有轨迹但更新流里没有的实体（录制机器人：只在签名表里、从不更新 userinfo）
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
        // 这一支来自「可用轨迹」而没有 `userinfo` 会话 ⇒ 无 guid 可判，不当作真账号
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

  /** 「可用视角」的轨迹表（实体号 → 轨迹），过滤口径同 `presenceWindows` （采样够多、玩家类、实体号 1..64）。 */
  private viewTracks(): Map<number, PlayerTrack> {
    if (!this.viewTrackCache) {
      this.viewTrackCache = new Map(this.presenceWindows().map((p) => [p.slot + 1, p.track]));
    }
    return this.viewTrackCache;
  }

  /** 占用身份表：把「占用会话」按身份合并 —— 花名册要回答的是「这段录像里有谁」。 */
  private occupancyIdentities(): Array<{
    entities: number[];
    /** 真账号的 guid（bot 为空串）；别名表按它取该人的其它写法。 */
    guid: string;
    isBot: boolean;
    /** 该身份是不是真账号（`userinfo` 里 guid 非空且不是 `BOT`）。见 `RosterRow.human`。 */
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

  /** 占用会话表：某槽位一次「进服 → 换人/退场」= 一条。 */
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

  /** 名字三级兜底（顺序固定，判据都是「拿得到才用」）： */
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

  /** 占用事件：从 `userinfoTimeline` 里按「槽位的 `userId` 发生变化」抽出进服 / 换人点。 */
  private buildEvents(): Array<{ tick: number; slot: number; name: string; userId: number; guid: string; isBot: boolean }> {
    const out: Array<{ tick: number; slot: number; name: string; userId: number; guid: string; isBot: boolean }> = [];
    // 去重键是记录自己的槽号（一个条目可能含多条 `player_info_s`，槽号 ≠ 条目键）；
    // 名字/guid 的可打印性与 userID 合理性统一在解码器里判。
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

  /** 按「一个身份 + 实际要看的那个实体」拼出详情主体。 */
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
      // 区间裁切 + 跨轨迹合并：该身份自己的在场区间 —— 同一实体被多位占用者共用时，不裁切就会把别人的队伍 / 生命 / 阵亡算进这一行；一个身份占过多个实体时，只取其中一条轨迹又会漏掉别的段。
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

  /** 按实体号回查身份 —— 但优先沿用「现在正在看的那个人」。 */
  private identityFor(entity: number): RosterRow | null {
    const cur = this.detailSubject?.identity ?? null;
    if (cur && cur.entities.includes(entity)) return cur;
    return this.rosterFor(entity);
  }

  /** 详情面板当前该显示的那个身份。 */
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
    // 取舍：看板上只留「看录像时要判断的几件事」——身份（真人还是脚本）、在场区间、队伍 / 生命、位姿有没有采到。
    const facts = row.facts;
    // 在场 = 这个身份自己的区间：`spans` 按起点升序且已并段，首段起点与末段终点就是这一行的时间范围。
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
    // 死亡后的自由视角：死后 `m_iTeamNum` 仍是 2/3，
    // 但那段位姿同样不是本人走位。没有这一段时这一格整对不渲染，不占地方。
    const deadText =
      facts && facts.deadSeconds > 0
        ? `${Math.round(facts.deadSeconds)} 秒` +
          (facts.seconds > 0 ? `（${Math.round((facts.deadSeconds / facts.seconds) * 100)}%）` : '')
        : '';
    // 同一身份占过多个实体时如实列出（花名册按身份合并成一行，位姿却是按实体存的）：
    // 跳转只能落到当前这一段的主实体，其余实体在这里点名，避免读者以为「这个人只有这一条轨迹」。
    // 身份信息来自 `detailView`（`rows` 是「按 userinfo 条目」的另一张表，同一实体的多行无法区分）。
    const others = v.entities.filter((e) => e !== i.entityIndex);
    const alsoAt = others.length > 0 ? `；同一身份另有实体 ${others.map((e) => `#${e}`).join('、')}` : '';
    // 读数口径如实写出来：是切到这个身份自己的区间，还是只能退回整条轨迹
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
    // 人物名牌（与「录像」页同一套语彙）：轨迹色点 + 名字 + 角色标签。
    // 色点取该实体的轨迹配色（`rows` 里按序号分配，与录像页的 `.track-dot` 同源），
    // 这样「看板上这个人 / 3D 里那条轨迹」一眼能对上，不必读文字。
    const color = '#' + (this.trackColor ?? this.colorOf(i.entityIndex)).toString(16).padStart(6, '0');
    const tag = i.isBot ? '脚本' : i.guid ? '真人' : '未知';
    this.detail.innerHTML = `
      <div class="dmp-who-head">
        <span class="dmp-who-dot" style="background:${color}" title="轨迹配色（与录像页的轨迹点同源）"></span>
        <span class="dmp-who-name">${this.esc(
          // 以用户点的那一行为准（跨实体号也认）：同一实体被多条身份行共用时，按签名表槽位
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
          // 死亡后的自由视角：与观察时段分开一格；没有这一段时整对不渲染
          deadText ? `\n        <span>死后视角</span><b>${this.esc(deadText)}</b>` : ''
        }
      </div>
      </div>`;
    // 这里原先还有一个「tick 采样点」复选框（逐实体的 `.dmp-opts`）—— owner 实测：它与时间轴 `.tl-opts` 里的同名开关功能重叠且互相打架（两处写同一件事，面板那处点不动/状态对不上），已按 owner 要求移除。
    this.note.textContent = '';
    this.detail.title = row.facts
      ? '说明：位姿采样自实体增量流；本工程该层尚未逐位对齐，故区间未必完整。队伍与生命取自同一批采样里的 m_iTeamNum / m_iHealth / m_lifeState。'
      : '说明：本条录像未采到该玩家的位姿 —— `CCSPlayer` 没有类别基线，坐标只能靠增量下发，而该层尚未逐位对齐。';
  }

  /** 把实体号对应的轨迹交给外部（`apps/viewer/src/app.ts` 的录像会话负责 `addTrack` + 切第一人称视角 + 播放）。 */
  pickEntity(entityIndex: number): void {
    this.jumpTo(entityIndex);
  }

  private jumpTo(entityIndex: number, picked?: RosterRow): void {
    const r = this.result;
    // 点一个人 = 从他「该看的那一段」进去（一行会对应多段 / 多条实体轨迹）：· 播放头正落在他某一段里 ⇒ 就那一段（不把播放头甩到他另一段的起点）。
    const identity = picked ?? this.identityFor(entityIndex);
    let target = entityIndex;
    let seekTo: number | null = null;
    if (identity) {
      const nowTick = this.opts.currentTick ? this.opts.currentTick() : -1;
      const covering = identity.spans.find((s) => nowTick >= s.from && nowTick <= s.to) ?? null;
      if (covering) {
        // 段内 ⇒ 不动播放头（规则）
        target = covering.entity;
      } else if (identity.spans.length > 0) {
        // 段外 ⇒ 跳到「播放头之后的第一段」开头；没有下一段就回第一段开头（同一条规则）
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
    // 名字的级别顺序（都取「拿得到才用」）：花名册那一行的名字 → `userinfo` 条目里的名字 →「#实体号 类别名」。
    const rosterRow = this.rosterFor(entityIndex);
    const row = this.rows.find((x) => x.info.entityIndex === entityIndex);
    // 名字同样以「点的那一行」为准（同一实体被多行共用时，回查会拿到别人的名字）
    const rosterName = (picked?.name ?? rosterRow?.name ?? '').trim();
    const label =
      rosterName ||
      (row?.info.name && row.info.name.length > 0 ? row.info.name : `#${entityIndex} ${track.className}`);
    // 详情面板要跟着换人：这条路径以前只同步 `selected`，而 `selected` 按实体号找的是
    // 第一条同实体的条目 ⇒ 同一实体被多条身份行共用时点第三条仍显示第一条。
    // 记住"当前跟随的是谁"：详情名牌与信息条都以它为准（见 `refreshRosterState`）。
    this.lastPickedEntity = entityIndex;
    this.lastReportedName = label;
    const idx = this.rows.findIndex((x) => x.info.entityIndex === entityIndex);
    if (idx >= 0) {
      this.selected = idx;
    } else {
      // `userinfo` 条目表里没有这个人（实测这些录像该表只覆盖部分槽位，中途加入的真人不在其中）⇒补一条兜底行并按实体号回推槽位：槽号取 `实体号 − 1` 而不是 -1，这样详情名牌能继续按 tick 轮换（`refreshRosterState` → `nameAtSlot(槽号, tick)`）；`userId` / `guid` 如实留空。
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
    // 详情主体 = 这个人：同一实体被多条身份行共用时只有「点的那一行」能区分开；
    // 主体带着该身份自己的在场区间，队伍 / 生命 / 阵亡都按它裁切（详见 `subjectFor`）。
    this.detailSubject = this.subjectFor(entityIndex, identity, label);
    this.renderDetail();
    const clip = trackToClip(track, r, rule, () => label);
    this.opts.onClip?.(clip);
    // 最后再动播放头：onClip 里 app 会建轨道 / 切视角，先 seek 会被它覆盖
    if (seekTo !== null) this.opts.onSeek?.(seekTo);
  }

  private esc(s: string): string {
    return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  }
}
