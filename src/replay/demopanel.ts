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
import { buildAliasRegistry, normalizeName, type AliasRegistry } from './identity.js';
import { trackToClip } from './democlip.js';
import { TRACK_PALETTE } from './tracks.js';
import { FILE_KIND_LABEL, sniffFileKind } from './support/filekind.js';
import type { Clip, RuleConfig } from './types.js';
import {
  clamp,
  fmtSize,
  teamLabel,
  trackFacts,
  trackFactsAcross,
  type TrackFacts,
} from './demo/track-facts.js';
import {
  MAX_PLAYER_ENTITY,
  buildOccupancySessions,
  buildPresenceWindows,
  buildRosterRows,
  buildSlotNameIndex,
  buildUserinfoEvents,
  nameAndGuidAtSlotFromIndex,
  nameAtSlotFromIndex,
  type OccupancySession,
  type PresenceWindow,
  type RosterRow,
  type SlotNameIndex,
} from './demo/roster.js';

export type { RosterRow } from './demo/roster.js';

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

/** 面板与 3D 场景的挂钩：选中一条有轨迹的对象时把它变成可播放的轨道并切到对应视角。 */
export interface DemoPanelOptions {
  /** 取当前规则（与「录像」页同一套，保证变换/配色一致）。 */
  rule?: () => RuleConfig;
  /** 收到轨道：外部负责 `addTrack` / 替换并切视角。返回是否成功。 */
  onClip?: (clip: Clip) => void;
  /** 载入入口收到不是 `.dem` 的文件时把原文件转发出去（由 `src/replay/observer/app.ts` 的 `routeFile` 按内容改送到对应页面）。未提供该回调时只在面板写一条错误文案、不做解析。 */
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
  /** 解析完成 / 清空时把产物推给录像信息条（`src/replay/observer/ui/demometa.ts` 的 `DemoMetaStrip`）。解析失败或换文件时传 `null`，条上不留上一份录像的事实。 */
  onParsed?: (result: DemoParseResult | null, file: File, rosterCount: number) => void;
  /** 悬停花名册某一行时回调该行的活跃区间（秒，多段全给）；移开传 null。时间轴据此在条上临时画区间。 */
  onHoverSpan?: (spans: Array<[number, number]> | null) => void;
  /** 兼容保留的旧回调（面板当前不调用；灰色时间用于跳到消息本身，行尾按钮走 `onRecordSpan`）。参数口径同 `onRecordSpan`。 */
  onRecordJump?: (toSec: number, announceSec: number, player: string, level: string, durationSec: number) => void;
  /** 过关记录行尾按钮：把这一跑标进进度条并跳到它的起点（`toSec` = 播报时刻 − 用时 − 5 秒缓冲，会话内秒）。 */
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
  private readonly input: HTMLInputElement;
  private readonly meta: HTMLElement;
  private readonly track: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly note: HTMLElement;
  /** 对话区容器（录像内的文本消息）。 */
  private readonly chat: HTMLElement;
  /** 花名册与对话分区容器（未载入录像时隐藏，避免空壳占位）。 */
  private readonly rosterSec: HTMLElement;
  private readonly chatSec: HTMLElement;
  /** 消息过滤的四个勾选框（`renderChat` 里顺带刷新每类的实时条数）。 */
  private readonly chatFilter: HTMLElement;
  /** 「档案里连不到账号的名字」提示行；元素缺失时静默跳过。 */
  private aliasHint: HTMLElement | null = null;
  /** 详情面板当前读的身份（不是「当前跟随的实体」）。 */
  private detailSubject: DetailSubject | null = null;
  /** 过滤勾选：`true` = 只看这一类。全不勾或全勾 = 默认全显示；只有勾了一部分时才过滤（见 `chatAllow`）。 */
  /** 身份别名表（解析完成后建，见 `accountNames`）。 */
  private aliases: AliasRegistry = { namesByGuid: new Map(), guidByName: new Map(), unlinkedNames: new Set() };

  private chatOnly: Record<ChatKind, boolean> = { chat: false, join: false, announce: false, record: false };
  private rows: DemoPlayerRow[] = [];
  private result: DemoParseResult | null = null;
  private duration = 0;
  /** 全程总 tick 数（进度条的刻度基准；currentTick 也按同一 tick 口径）。 */
  private totalTicks = 1;
  private selected = -1;
  /** 最近一次解析耗时（毫秒）—— 面板上如实报出，供判断录像解析开销。 */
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
      <div class="sec sec-roster" hidden>
        <div class="sec-title">详情与花名册</div>
        <div class="sec-body">
          <div class="dmp-detail" id="demoDetail"></div>
          <div class="dmp-roster-list" id="demoRoster" hidden></div>
        </div>
      </div>
      <div class="sec sec-chat" hidden>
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
    this.rosterSec = root.querySelector<HTMLElement>('.sec-roster')!;
    this.chatSec = root.querySelector<HTMLElement>('.sec-chat')!;
    this.chatFilter = root.querySelector<HTMLElement>('#demoChatFilter')!;
    this.aliasHint = root.querySelector<HTMLElement>('#demoAliasHint');
    this.buildChatFilter();
    this.input.addEventListener('change', () => {
      const f = this.input.files?.[0];
      // 清空 value：再次选同一个文件也要触发 change；并且走 app 的 routeFile，和拖放同一条入口。
      this.input.value = '';
      if (!f) return;
      if (this.opts.onRequestLoad) this.opts.onRequestLoad(f);
      else void this.load(f);
    });
  }

  /** 清空本面板的载入态（换文件 / 关标签前调用）。 */
  reset(): void {
    this.result = null;
    this.rows = [];
    this.selected = -1;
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
    this.meta.innerHTML = '<div class="dmp-empty">尚未载入录像</div>';
    this.rosterSec.hidden = true;
    this.chatSec.hidden = true;
    this.detail.innerHTML = '';
    this.note.textContent = '';
    this.track.innerHTML = '';
    this.track.hidden = true;
    this.chat.innerHTML = '';
  }

  /** 载入并解析一份 `.dem`；非 `.dem` 交给 `onForeignFile` 或写错误提示。 */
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
    // 在 load 内部先做一次全量清空：拖放与文件框两条入口都走这里，避免上一份的解析结果与 DOM 残留。
    this.reset();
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
      // 采样口径取 `'playerPosed'`：玩家类 + 有世界坐标即可，朝向缺省记 0。
      result = parseSourceDemo(buf, { sampleMode: 'playerPosed' });
    } catch (e) {
      this.meta.textContent = `解析失败：${e instanceof Error ? e.message : String(e)}`;
      // 失败即清空信息条：留着上一份录像的服务器 / 事件数会被读成「这份文件就是这样」
      this.opts.onParsed?.(null, file, 0);
      return;
    }
    this.result = result;
    this.rosterSec.hidden = false;
    this.chatSec.hidden = false;
    // 名称时间线预解码一次（`nameAtSlot` 在帧循环里按玩家逐个调用，见 `SlotNameIndex` 注释）。
    this.nameIndex = this.buildNameIndex();
    console.info('[demo] loaded', file.name, result.header.mapName, result.header.playbackTicks, 'ticks');
    // 别名表必须先于 `renderTimeline` 建好：它读 `this.aliases` 生成行提示，
    // 晚建会让首次载入的行提示看不到手工并入的别名。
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
    // 载入成功即通知外部放出底部胶片进度条，不必等用户点玩家建出第一条轨道。
    this.refreshAliasHint();
    this.opts.onParsed?.(result, file, this.roster(0).length);
    this.opts.onLoaded?.();
  }

  /** 按当前 tick 取该槽位的显示名（名称轮换）。 */
  private nameAtSlot(slot: number, atTick?: number): string {
    const now = atTick ?? (this.opts.currentTick ? this.opts.currentTick() : Infinity);
    return nameAtSlotFromIndex(this.nameIndex, slot, now);
  }

  /** 按当前 tick 刷新「在服是谁」的抬头（名称轮换，帧循环调用）。 */
  refreshNames(): void {
    // 「在服」行在 demoMeta（`#demoMeta`）里，不在花名册。
    const head = this.meta.querySelector<HTMLElement>('.dmp-live');
    const count = this.meta.querySelector<HTMLElement>('.dmp-live-n');
    if (!head || this.rows.length === 0) return;
    const now = this.opts.currentTick ? this.opts.currentTick() : 0;
    // 只列此刻真的在区间里的人：按花名册行的 `connected` 区间过滤；
    // 名字仍按当前 tick 取（记录机器人会改名），查不到时退回行名。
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

  /** 把「玩家信息」与「玩家类轨迹」按实体号配成一行；轨迹缺失的行如实留空。 */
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
    // 人数取花名册里的实体数（不是签名表条目数）：签名表只给开局名单，
    // 中途加入的人不在其中，用签名表会少报人头、与花名册对不上。
    const people = new Set(this.roster(0).map((r2) => r2.entity)).size;
    // 摘要行只留文件大小、时长、人数与服务器名；完整元信息在下方 `dmp-facts` 与底部录像信息条（`src/replay/observer/ui/demometa.ts` 写 `#demoInfo`）展示。
    const summary =
      `${fmtSize(file.size)} · ${(h.playbackTime / 60).toFixed(1)} 分钟 · ${people} 位` +
      (h.serverName ? ` · ${h.serverName}` : '');
    const serverTip =
      `录像头 serverName${h.serverName ? ` = ${h.serverName}` : '（空）'}；客户端 ${h.clientName || '（空）'}；` +
      `游戏目录 ${h.gameDirectory || '（空）'}`;
    // 解析内部量：实体流对齐情况（`entityPayloadExact` / `entityUnknownClass` / `entityOverread`）
    // 与各类别实体数一并收进悬停提示。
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
    this.presenceCache = buildPresenceWindows(this.result, this.nameIndex, this.tickInterval);
    return this.presenceCache;
  }

  /** 时间线：横轴 = 录像时长；每位在场过的人一行。 */
  private renderTimeline(): void {
    // 花名册列在右侧面板：把所有活跃过的人（占用事件粒度，含中途加入的记录机器人）列成纵向列表，每行一根按整场时长换算的活跃条；时间轴条上只留「当前视角人物的活跃区间」与「悬停高亮」。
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
        // 按时间加权：采样事件驱动、间隔极不均，按条数算会失真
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
        // 区间条按 `spans` 逐段画：同一身份中途退出又进来时，断口在这里可见。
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
    // 「在服」名单（`.dmp-live`）由 `refreshNames` 每帧写入 `#demoMeta`；花名册这里不显示在线名单。
    this.track.innerHTML = '<div class="dmp-roster">' + rows + '</div>';
    this.track.hidden = false;
    for (const btn of Array.from(this.track.querySelectorAll<HTMLButtonElement>('.dmp-who'))) {
      const p = roster[Number(btn.dataset.who)];
      if (!p) continue;
      // 悬停高亮该行的全部区间（多段时一次全亮，断口也能看见）。
      const spans: Array<[number, number]> = p.spans.map((s) => [this.secAt(s.from), this.secAt(s.to)] as [number, number]);
      btn.addEventListener('mouseenter', () => this.opts.onHoverSpan?.(spans));
      btn.addEventListener('mouseleave', () => this.opts.onHoverSpan?.(null));
      btn.addEventListener('click', () => this.jumpTo(p.entity, p));
    }
    this.refreshRosterState();
  }

  /** 把 `userinfoTimeline` 一次性解成按槽位分桶的事件数组（`SlotNameIndex`）。 */
  private buildNameIndex(): SlotNameIndex {
    return buildSlotNameIndex();
  }

  /** 真账号的已知名字（guid → userinfo 里见到的名字）。别名表用它把聊天里完全同名的候选名连回账号。 */
  private accountNames(): Map<string, Set<string>> {
    return this.nameIndex ? this.nameIndex.accounts : new Map();
  }

  /** 重建别名表（userinfo 名字 + 连接行 + 聊天发送者槽位一起重算）。 */
  private rebuildAliases(): void {
    this.aliases = buildAliasRegistry(
      this.result?.chat ?? [],
      this.accountNames(),
      (slot, tick) => {
        const at = this.nameAndGuidAtSlot(slot, tick);
        return at ? at.guid : '';
      },
    );
  }

  /** 某槽位在 tick 时刻的 userinfo 名字与 guid（取最后一个 <= tick 的快照；没有则 null）。 */
  private nameAndGuidAtSlot(slot: number, tick: number): { name: string; guid: string } | null {
    return nameAndGuidAtSlotFromIndex(this.nameIndex, slot, tick);
  }

  /** 刷新「档案里连不到账号的名字」提示：这些名字在聊天里出现过，但没有任何字段能把它们连到账号（同一个显示名可能被两个账号先后用过 ⇒ 程序不硬猜，如实列出即可，不需要用户操作）。 */
  private refreshAliasHint(): void {
    if (!this.aliasHint) return;
    const names = [...this.aliases.unlinkedNames].filter((x) => x.length > 0);
    this.aliasHint.textContent =
      names.length > 0
        ? '另有 ' + names.length + ' 个名字在档案里连不到账号（可能被多个账号先后用过）：' + names.join('、')
        : '';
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

  /** 取某实体所属的花名册行（同一身份可占过多个实体，故 `entity` 与 `entities` 都要查）；没有则 `null`。 */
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
    // 「进场最早的那条」，会把当前段判给别的身份，导致逐帧换绑把视角与详情换成别人。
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

  /** 建消息过滤那一行：四个类别各一个复选框（勾上 = 只看这一类），后面跟该类共几条。 */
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
      // 勾上的高亮（.on），没勾的压暗（.off）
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
    // 与面板其余部分同一套语彙：等宽小字、行间发丝线、不铺色块。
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
      // 行首灰色时间与行尾 ⏱ 按钮各管一件事：
      // · 灰色时间：跳到该条消息自己的时刻（`onSeek`）
      // · ⏱ 按钮：把这一跑标进进度条并跳到起点（`onRecordSpan`）
      const to = rec ? recordJumpSeconds(sec, rec.durationSec) : 0;
      const dataAttrs = rec
        ? ' data-jump="' + to.toFixed(3) +
          '" data-at="' + sec.toFixed(3) +
          '" data-player="' + this.esc(rec.player) +
          '" data-level="' + this.esc(rec.level) +
          '" data-dur="' + rec.durationSec + '"'
        : '';
      // 标区间按钮：标签 = ⏱ + 记录开始时间（与行首灰色时间同口径）；
      // 点击 = 把这一跑标进进度条并跳到它的起点（`onRecordSpan`）。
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
          // 每一行的灰色时间都可点：跳到这条消息自己的时刻。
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
    // 暂停时前缀长度不变，直接早退、不做 DOM 写。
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

  /** 该实体的轨迹配色：按实体号取模复用 `TRACK_PALETTE`（与「录像」页轨迹点同一种分配口径），使面板色点与 3D 轨迹线取到同一个颜色值；实体号作稳定键，同一实体每次进来颜色不变。 */
  private colorOf(entity: number): number {
    // 与「录像」页轨迹点同源同算法（`TRACK_PALETTE` 按下标取模）
    return TRACK_PALETTE[(entity - 1) % TRACK_PALETTE.length];
  }

  /** 某个人物应有的轨迹配色（`app.ts` 据此写入轨道，保证 3D 与面板一致）。 */
  colorFor(entity: number): number {
    return this.colorOf(entity);
  }

  /** 某个人物的 tick 点是否显示（app 在切到该人物时据此落到轨道上）。 */
  tickVisibleFor(entity: number): boolean {
    return !this.tickOff.has(entity);
  }

  /** 供帧循环调用：刷新面板每行的在线/离线态。 */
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
      // 在线 = 任意一段覆盖当前 tick（用并集会忽略中途退出的缺口）。
      const on = p.spans.some((s) => tick >= s.from && tick <= s.to);
      btn.classList.toggle('on', on);
      btn.classList.toggle('off', !on);
      void tick;
    }
    // 详情里的「人物名牌」跟着 tick 走（`nameAtSlot`），不取建行时烘焙的 `row.info.name`；
    // 跟随中的人改名时通知外部刷新信息条。
    if (this.selected >= 0 && this.selected < this.rows.length) {
      const row = this.rows[this.selected];
      // 槽位复用风险：`row.info.slot` 来自签名表匹配，按槽位取名字可能取到复用该槽位的人；
      // 详情名牌优先用点选那一行的名字（见 `renderDetail` 的 `v.name`）。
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
    if (this.rosterCache) return this.rosterCache;
    this.rosterCache = buildRosterRows({
      result: this.result,
      nameIndex: this.nameIndex,
      aliases: this.aliases,
      presence: this.presenceWindows(),
      sessions: this.occupancySessions(),
      tracks: this.viewTracks(),
      tickInterval: this.tickInterval,
    });
    return this.rosterCache;
  }

  /** 「可用视角」的轨迹表（实体号 → 轨迹），过滤口径同 `presenceWindows` （采样够多、玩家类、实体号 1..64）。 */
  private viewTracks(): Map<number, PlayerTrack> {
    if (!this.viewTrackCache) {
      this.viewTrackCache = new Map(this.presenceWindows().map((p) => [p.slot + 1, p.track]));
    }
    return this.viewTrackCache;
  }

  /** 占用会话表：某槽位一次「进服 → 换人/退场」= 一条。 */
  private occupancySessions(): OccupancySession[] {
    if (this.sessionsCache) return this.sessionsCache;
    this.sessionsCache = buildOccupancySessions(this.result, this.totalTicks);
    return this.sessionsCache;
  }

  /** 供底部时间轴使用的占用标记：每个「进服 / 换人」点一条，带那一刻的在场名单（供滑杆上的圆簇按播放头查询）。 */
  occupancyMarks(): Array<{ ratio: number; items: Array<{ name: string; isBot: boolean; entity: number }> }> {
    const total = Math.max(1, this.totalTicks);
    const presence = this.presenceWindows();
    return buildUserinfoEvents().map((e) => ({
      ratio: clamp(e.tick / total, 0, 1),
      items: presence
        .filter((p) => e.tick >= p.from && e.tick <= p.to)
        .map((p) => ({ name: p.name, isBot: p.isBot, entity: p.slot + 1 })),
    }));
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
    // 取舍：面板上只留「看录像时要判断的几件事」——身份（真人还是脚本）、在场区间、队伍 / 生命、位姿有没有采到。
    const facts = row.facts;
    // 在场 = 这个身份自己的区间：`spans` 按起点升序且已并段，首段起点与末段终点就是这一行的时间范围。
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
    // 色点取该实体的轨迹配色（与录像页的 `.track-dot` 同源），使「面板上这个人 / 3D 里那条轨迹」一眼能对上。
    const color = '#' + (this.trackColor ?? this.colorOf(i.entityIndex)).toString(16).padStart(6, '0');
    const tag = i.isBot ? '脚本' : i.guid ? '真人' : '未知';
    this.detail.innerHTML = `
      <div class="dmp-who-head">
        <span class="dmp-who-dot" style="background:${color}" title="轨迹配色（与录像页的轨迹点同源）"></span>
        <span class="dmp-who-name">${this.esc(
          // 以用户点的那一行为准（跨实体号也认）：同一实体被多条身份行共用时，按签名表槽位
          // 取名字会把两个人对调。自动跟随 / 过关记录跳转没有「点的那一行」，改按实体号回查身份（见 `detailView`）。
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
    this.note.textContent = '';
    this.detail.title = row.facts
      ? '说明：位姿采样自实体增量流；本工程该层尚未逐位对齐，故区间未必完整。队伍与生命取自同一批采样里的 m_iTeamNum / m_iHealth / m_lifeState。'
      : '说明：本条录像未采到该玩家的位姿 —— `CCSPlayer` 没有类别基线，坐标只能靠增量下发，而该层尚未逐位对齐。';
  }

  /** 把实体号对应的轨迹交给外部（`src/replay/observer/app.ts` 的录像会话负责 `addTrack` + 切第一人称视角 + 播放）。 */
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
    // 详情面板要跟着换人：`selected` 按实体号只找到第一条同实体条目，故同时记录
    // `detailSubject` 与 `lastPickedEntity`（详情名牌与信息条以它为准，见 `refreshRosterState`）。
    this.lastPickedEntity = entityIndex;
    this.lastReportedName = label;
    const idx = this.rows.findIndex((x) => x.info.entityIndex === entityIndex);
    if (idx >= 0) {
      this.selected = idx;
    } else {
      // `userinfo` 条目表里没有这个人（该表可能只覆盖部分槽位，中途加入的真人不在其中）⇒ 补一条兜底行并按实体号回推槽位：槽号取 `实体号 − 1` 而不是 -1，这样详情名牌能继续按 tick 轮换（`refreshRosterState` → `nameAtSlot(槽号, tick)`）；`userId` / `guid` 如实留空。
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
