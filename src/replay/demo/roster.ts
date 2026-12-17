/** Source 录像花名册与身份时间线数据模型：userinfo 名称索引、在场窗口、占用会话与身份聚合（纯数据，无 DOM 依赖）。 */

import { decodePlayerInfoRecords, isPlayerClass, type DemoParseResult, type PlayerSample, type PlayerTrack } from './demo.js';
import { userinfoTimeline } from './net.js';
import { buildSessions } from './sessions.js';
import type { AliasRegistry } from '../identity.js';
import { factsFromSegments, mergeSpans, teamLabel, trackFactsAcross } from './track-facts.js';

/** Source 把实体号 1..64 留给玩家槽位；更大的实体号是地图物件 / NPC，不是「人物视角」。 */
export const MAX_PLAYER_ENTITY = 64;

/** 名称时间线里的一条「某槽位在某 tick 的名字」事件（预解码后的结果，不再保留原始字节）。 */
export interface SlotNameEvent {
  tick: number;
  slot: number;
  name: string;
  guid: string;
  userId: number;
  isBot: boolean;
}

/** userinfo 名称时间线的预解码索引（载入后不变）。 */
export interface SlotNameIndex {
  /** 槽位 → 该槽位的全部名称事件（按快照顺序，tick 单调不减）。 */
  bySlot: Map<number, SlotNameEvent[]>;
  /** 同 `bySlot`，但只收「条目键号 == 记录槽号」的事件；`nameAndGuidAtSlotFromIndex` 按它查名字与 guid。 */
  byKeyedSlot: Map<number, SlotNameEvent[]>;
  /** guid → userinfo 里见过的名字（别名表用）。 */
  accounts: Map<string, Set<string>>;
}

/** 花名册行：一次在场（占用会话）或一条可用轨迹，二者合并后的呈现单位。 */
export interface RosterRow {
  key: number;
  name: string;
  aliases: string[];
  guid: string;
  observeFrames: number;
  sampledFrames: number;
  seconds: number;
  observeSeconds: number;
  deadSeconds: number;
  isBot: boolean;
  human: boolean;
  entity: number;
  entities: number[];
  spans: Array<{ from: number; to: number; entity: number }>;
  connected: Array<{ from: number; to: number }>;
  from: number;
  to: number;
  moving: number;
  hasTrack: boolean;
  team: string;
  deaths: number;
  kicks: number;
}

/** 「在场窗口」：一条实体轨迹的 tick 覆盖范围 + 它的生命体征汇总（花名册的候选行）。 */
export interface PresenceWindow {
  slot: number;
  name: string;
  isBot: boolean;
  from: number;
  to: number;
  moving: number;
  track: PlayerTrack;
  team: number | null;
  deaths: number;
  observeFrames: number;
  sampledFrames: number;
  seconds: number;
  observeSeconds: number;
  deadSeconds: number;
}

/** 「占用会话」：一个槽位一次「进服 → 换人/退场」。 */
export interface OccupancySession {
  slot: number;
  name: string;
  guid: string;
  isBot: boolean;
  from: number;
  to: number;
  endReason?: string;
  fromDisconnect?: boolean;
}

export interface OccupancyIdentity {
  entities: number[];
  guid: string;
  isBot: boolean;
  human: boolean;
  from: number;
  to: number;
  sessions: Array<{ entity: number; from: number; to: number; reason?: string }>;
}

/** 二分：`list` 中最后一个 `tick <= atTick` 的下标；没有则 -1。 */
export function lastAtOrBefore(list: SlotNameEvent[], atTick: number): number {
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

/** 把 `userinfoTimeline` 一次性解成按槽位分桶的事件数组（`SlotNameIndex`）。 */
export function buildSlotNameIndex(): SlotNameIndex {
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

/** 按指定 tick 取槽位的非空显示名（名称轮换）。 */
export function nameAtSlotFromIndex(index: SlotNameIndex | null, slot: number, atTick: number): string {
  const list = index?.bySlot.get(slot);
  if (!list || list.length === 0) return '';
  for (let i = lastAtOrBefore(list, atTick); i >= 0; i--) {
    if (list[i].name.length > 0) return list[i].name;
  }
  return '';
}

/** 某槽位在 tick 时刻的 userinfo 名字与 guid（取最后一个 <= tick 的快照；没有则 null）。 */
export function nameAndGuidAtSlotFromIndex(
  index: SlotNameIndex | null,
  slot: number,
  tick: number,
): { name: string; guid: string } | null {
  const list = index?.byKeyedSlot.get(slot);
  if (!list || list.length === 0) return null;
  const i = lastAtOrBefore(list, tick);
  return i >= 0 ? { name: list[i].name, guid: list[i].guid } : null;
}

/** 名字三级兜底：userinfo 时间线 → 签名表 → 实体类名/#实体号。 */
export function resolveNameFor(
  result: DemoParseResult | null,
  index: SlotNameIndex | null,
  slot: number,
  entity: number,
  atTick: number,
): string {
  const live = nameAtSlotFromIndex(index, slot, atTick);
  if (live.length > 0) return live;
  const signed = result?.playerInfos.find((p) => p.slot === slot)?.name;
  if (signed !== undefined && signed.length > 0) return signed;
  const cls = result?.players.find((t) => t.entityIndex === entity)?.className;
  return cls ? `${cls} #${entity}` : `#${entity}`;
}

/** 占用事件：从 `userinfoTimeline` 里按槽位 `userId` 变化抽出进服/换人点。 */
export function buildUserinfoEvents(): SlotNameEvent[] {
  const out: SlotNameEvent[] = [];
  const lastUid = new Map<number, number>();
  for (const snap of userinfoTimeline) {
    for (const ent of snap.entries) {
      for (const rec of decodePlayerInfoRecords(ent.value, ent.idx)) {
        if (lastUid.get(rec.slot) === rec.userId) continue;
        lastUid.set(rec.slot, rec.userId);
        out.push({
          tick: snap.tick,
          slot: rec.slot,
          name: rec.name,
          userId: rec.userId,
          guid: rec.guid,
          isBot: rec.isBot,
        });
      }
    }
  }
  return out;
}

/** 在场区间：每条玩家实体轨迹的 tick 覆盖范围拆成在场窗口列表。 */
export function buildPresenceWindows(
  result: DemoParseResult | null,
  nameIndex: SlotNameIndex | null,
  tickInterval: number,
): PresenceWindow[] {
  if (!result) return [];
  const out: PresenceWindow[] = [];
  for (const t of result.players) {
    if (t.samples.length < 50) continue;
    if (t.entityIndex < 1 || t.entityIndex > MAX_PLAYER_ENTITY) continue;
    if (!isPlayerClass(t.className)) continue;
    const slot = t.entityIndex - 1;
    const gapTicks = Math.max(60, Math.round(4 / Math.max(1e-6, tickInterval)));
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
      const name = resolveNameFor(result, nameIndex, slot, t.entityIndex, w.to);
      const guidIsBot = (nameAndGuidAtSlotFromIndex(nameIndex, slot, w.to)?.guid ?? 'BOT') === 'BOT';
      const facts = factsFromSegments([w.seg], tickInterval);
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
  return out;
}

/** 占用会话表：某槽位一次「进服 → 换人/退场」= 一条。 */
export function buildOccupancySessions(result: DemoParseResult | null, totalTicks: number): OccupancySession[] {
  if (!result) return [];
  return buildSessions(result, totalTicks).map((s) => ({
    slot: s.slot,
    name: s.name,
    guid: s.guid,
    isBot: s.isBot,
    from: s.from,
    to: s.to,
    endReason: s.endReason,
    fromDisconnect: s.end === 'disconnect',
  }));
}

/** 占用身份表：把占用会话按身份（guid 或槽位）合并。 */
export function groupOccupancyIdentities(sessions: ReadonlyArray<OccupancySession>): OccupancyIdentity[] {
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
  for (const s of sessions) {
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

/** 花名册 = 占用身份 ∪ 可用轨迹（一个人一行）。 */
export function buildRosterRows(params: {
  result: DemoParseResult;
  nameIndex: SlotNameIndex | null;
  aliases: AliasRegistry;
  presence: ReadonlyArray<PresenceWindow>;
  sessions: ReadonlyArray<OccupancySession>;
  tracks: ReadonlyMap<number, PlayerTrack>;
  tickInterval: number;
}): RosterRow[] {
  const { result, nameIndex, aliases, presence, sessions, tracks, tickInterval } = params;
  const aliasesFor = (guid: string, ownName: string): string[] => {
    const set = new Set<string>();
    if (ownName) set.add(ownName);
    for (const n2 of aliases.namesByGuid.get(guid) ?? []) set.add(n2);
    return [...set];
  };

  const rows: RosterRow[] = [];
  const wins = new Map<number, PresenceWindow[]>();
  for (const p of presence) {
    const list = wins.get(p.slot + 1);
    if (list) list.push(p);
    else wins.set(p.slot + 1, [p]);
  }
  const covered = new Set<number>();

  for (const g of groupOccupancyIdentities(sessions)) {
    for (const e of g.entities) covered.add(e);
    const spans = mergeSpans(
      g.sessions.flatMap((s) => {
        const ws = wins.get(s.entity) ?? [];
        if (ws.length === 0) return [{ from: s.from, to: s.to, entity: s.entity }];
        return ws
          .map((w) => ({ from: Math.max(w.from, s.from), to: Math.min(w.to, s.to), entity: s.entity }))
          .filter((x) => x.to > x.from);
      }),
    );
    const entity = spans.length > 0 ? spans[0].entity : g.entities[0];
    const slot = entity - 1;
    const facts = trackFactsAcross(tracks, spans, tickInterval);
    const hasTrack = g.entities.some((e) => (wins.get(e)?.length ?? 0) > 0);
    const from = spans.length > 0 ? spans[0].from : g.from;
    const to = spans.length > 0 ? spans[spans.length - 1].to : g.to;
    const ownNames = g.guid ? [...(aliases.namesByGuid.get(g.guid) ?? [])] : [];
    const rowName =
      ownNames[0] || resolveNameFor(result, nameIndex, slot, entity, to) || `未知名 · 实体 #${entity}（存档 userinfo 为空）`;
    rows.push({
      key: rows.length,
      name: rowName,
      aliases: aliasesFor(g.guid, rowName),
      guid: g.guid,
      observeFrames: facts ? facts.observeFrames : 0,
      sampledFrames: facts ? facts.frames : 0,
      seconds: facts ? facts.seconds : 0,
      observeSeconds: facts ? facts.observeSeconds : 0,
      deadSeconds: facts ? facts.deadSeconds : 0,
      isBot: g.isBot,
      human: g.human,
      entity,
      entities: g.entities,
      spans,
      connected: mergeSpans(g.sessions.map((s) => ({ from: s.from, to: s.to, entity: s.entity }))).map((s) => ({
        from: s.from,
        to: s.to,
      })),
      from,
      to,
      moving: facts ? facts.extent : 0,
      hasTrack,
      team: facts && facts.teams.length > 0 ? teamLabel(facts.teams[0]) : '—',
      kicks: g.sessions.filter((s) => /踢|kick/i.test(s.reason ?? '')).length,
      deaths: facts ? facts.deaths.length : 0,
    });
  }

  const winByEntity = new Map<number, PresenceWindow[]>();
  for (const p of presence) {
    const entity = p.slot + 1;
    const list = winByEntity.get(entity);
    if (list) list.push(p);
    else winByEntity.set(entity, [p]);
  }
  for (const [entity, ws] of winByEntity) {
    if (covered.has(entity)) continue;
    const spans = ws.map((w) => ({ from: w.from, to: w.to, entity }));
    const facts = trackFactsAcross(tracks, spans, tickInterval);
    const head = ws[0];
    rows.push({
      key: rows.length,
      name: resolveNameFor(result, nameIndex, head.slot, entity, head.to) || `未知名 · 实体 #${entity}（存档 userinfo 为空）`,
      aliases: [],
      guid: '',
      observeFrames: facts ? facts.observeFrames : 0,
      sampledFrames: facts ? facts.frames : 0,
      seconds: facts ? facts.seconds : 0,
      observeSeconds: facts ? facts.observeSeconds : 0,
      deadSeconds: facts ? facts.deadSeconds : 0,
      isBot: head.isBot,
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

  return rows.sort((a, b) => a.from - b.from);
}
