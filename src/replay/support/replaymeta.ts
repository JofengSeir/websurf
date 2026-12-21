/** 记录信息条（底部 dock 上层）：`.replay` 头部元信息的常驻展示位。 */

import { el } from '../../ts-shared/app/dom-helpers.js';
import type { ReplayHeaderMeta, Track } from '../types.js';

export class ReplayMetaPanel {
  constructor(private readonly root: HTMLElement) {}

  /** 轨道增删 / 跟随切换后调用（由 `src/replay/session.ts` 的 `sync` 统一同步）。 */
  setTracks(follow: Track | null): void {
    // 跟随轨道的解析只在 `TrackSet.follow` 一处（避免两处口径漂移）。
    const meta = follow?.clip.meta ?? null;
    if (!follow || !meta) {
      this.root.classList.add('hidden');
      this.root.replaceChildren();
      return;
    }
    this.root.classList.remove('hidden');
    this.root.replaceChildren(this.buildName(follow), ...this.buildItems(meta));
  }

  /** 色点 + 轨道名：标明这份元信息属于哪条轨道（色值与轨迹列表同一来源）。 */
  private buildName(track: Track): HTMLElement {
    const wrap = el('span', 'meta-name');
    const dot = el('span', 'meta-dot');
    dot.style.background = '#' + track.color.toString(16).padStart(6, '0');
    dot.title = '轨迹配色（与轨迹列表一致）';
    const name = el('span', undefined, track.name);
    name.title = '记录信息条展示跟随轨道的头部元信息（轨迹列表「◎」可切换）';
    wrap.append(dot, name);
    return wrap;
  }

  /** 头部字段 → 标签值对；`meta` 里没有的字段（玩家名、V2 无成绩等）不造值，直接不出该项。 */
  private buildItems(meta: ReplayHeaderMeta): HTMLElement[] {
    const items: HTMLElement[] = [];
    const add = (k: string, v: string, title?: string, headline = false): void => {
      const item = el('span', 'mi' + (headline ? ' headline' : ''));
      item.append(el('span', 'mk', k), el('span', 'mv', v));
      if (title) item.title = title;
      items.push(item);
    };

    const gokz = meta.format === 'gokz2' || meta.format === 'gokz3';
    if (meta.time !== null) {
      // zoneOffset（<v8 没有该字段 → [0,0]）是亚 tick 份额、不是秒：非零时并入 title，不上条面
      const [zo0, zo1] = meta.zoneOffset;
      const zoneDetail =
        zo0 !== 0 || zo1 !== 0
          ? `；zone 亚 tick 份额：起 ${zo0.toFixed(3)} / 终 ${zo1.toFixed(3)}（fTime ≈ (frameCount + 起 − (1 − 终)) × 帧间隔）`
          : '';
      add(
        '成绩',
        `${meta.time.toFixed(2)} s`,
        gokz
          ? `由 .rec 书签起止事件推导：（终点帧 − 起跑帧）÷ tickrate（文件不存秒表成绩）`
          : `头部 fTime：官方计时成绩（含 zone 口径）${zoneDetail}`,
        true,
      );
    }
    if (meta.steamIdDisplay) {
      add('玩家', meta.steamIdDisplay, `文件只记录账号 ID（steamID3 = ${meta.steamId ?? '—'}），不含玩家名`);
    }
    if (meta.map) {
      const where = meta.track > 0 ? `${meta.map} · Bonus ${meta.track}` : meta.map;
      add(
        '地图',
        where,
        meta.track > 0
          ? '文件名 _N 后缀是 bonus 轨道号，不是地图名的一部分'
          : '头部地图名（基础名，不含 _N 后缀）',
      );
    }
    // gokz `.rec`（KSF）头部只有帧数与估算 tickrate；成绩可由书签起止事件推导，风格 / 玩家 / 地图不适用
    if (!gokz) add('风格', String(meta.style), 'Shavit style id（0 = 默认风格）');
    add('tick', meta.tickrate.toFixed(2), 'tick/s——帧率基准，帧间隔 = 1/tick');
    add(
      '帧',
      `${meta.preFrames}+${meta.frameCount}+${meta.postFrames}`,
      // stage>0 属跑段细节：只进悬停 title，不占条面
      gokz
        ? `起跑前 + 正式跑 + 结束后（帧数，合计 ${meta.totalFrames}）；由 .rec 书签起止事件切分，终点后的帧已丢弃；主时钟 0 = 起跑帧，prerun 帧计入区间（读数可为负）；文件不含 tickrate，按 ${meta.tickrate.toFixed(2)} 估算（见导入警告）`
        : `起跑前 + 正式跑 + 结束后（帧数，合计 ${meta.totalFrames}）；主时钟 0 = 起跑帧，prerun 帧计入区间（读数可为负）` +
          (meta.stage > 0 ? `；stage 跑段 ${meta.stage}` : ''),
    );
    if (meta.timestamp !== null) {
      add('日期', fmtDate(meta.timestamp), '创纪录时间（头部 Unix 时间戳；旧版本用文件时间兜底）');
    }
    add(
      '格式',
      `v${meta.version}`,
      // offsetsLength>0 属格式内部细节：只进悬停 title，不占条面
      (gokz
        ? `KSF/gokz .rec 格式（帧含按钮 / 位置 / 朝向 / 原生速度）`
        : meta.format === 'v2'
          ? 'V2 旧格式（带 tickrate 估算，见导入警告）'
          : `Shavit FINAL 格式版本 0x${meta.version.toString(16).toUpperCase().padStart(2, '0')}`) +
        (!gokz && meta.offsetsLength > 0
          ? `；fail-replay offsets 记录 ${meta.offsetsLength - 1} 条（解析时已跳过该区）`
          : ''),
    );
    return items;
  }
}

/** Unix 秒 → 本地时区的 YYYY-MM-DD（用 `Date` 的本地年 / 月 / 日取值）。 */
function fmtDate(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
