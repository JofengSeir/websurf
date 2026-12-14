/** 存点（SavePoint）：按地图持久化的点位存档。 */
import { preferences } from '../app/profile.js';

/** 存点数据（渲染物理 `state` 的字段 + 时间戳；读点时按它 `set_state` 完整恢复）。 */
export interface SavePoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  vx: number;
  vy: number;
  vz: number;
  onGround: boolean;
  /** 存点时间戳（performance.now）。 */
  t: number;
}

/** 存点列表上限（`add` 超出时遗弃最早一条）。 */
export const SAVEPOINT_MAX = 50;

/** localStorage 键前缀（后接地图名）。 */
const STORAGE_PREFIX = 'websurf-game.savepoints.';

/** 存点存储：按地图读写列表，容量上限见 `SAVEPOINT_MAX`。 */
export class SavePointStore {
  private list: SavePoint[] = [];
  private map = ''; private writeQueued = false;
  /** 换图代际（`load` 自增）：已排队的微任务发现代际变了就作废，避免拿新图的列表写旧图的键。 */
  private mapGen = 0;

  /** 切换地图：清空内存列表并从 localStorage 载入该地图存点，返回列表的浅拷贝。 */
  load(mapName: string): SavePoint[] {
    // 换图前先把上一张图还没落盘的合并写同步补上：那个 queueMicrotask 是在旧图的 map/list 上
    // 排队的，若先切图它会用新地图的键和列表写盘，旧图刚加的存点就丢了（换图丢存点）。
    if (this.writeQueued) {
      this.writeQueued = false;
      this.persist();
    }
    this.mapGen++; // 换图：此前排队的微任务作废
    this.map = mapName || '';
    this.list = [];
    if (!this.map) return this.list;
    try {
      const raw = preferences().getItem(STORAGE_PREFIX + this.map);
      if (raw) {
        const parsed = JSON.parse(raw) as SavePoint[];
        if (Array.isArray(parsed)) {
          this.list = parsed.slice(-SAVEPOINT_MAX);
        } else { console.error('[savepoint] 存档不是数组（已忽略，表现为该地图没有存点）:', typeof parsed); }
      }
    } catch (err) {
      console.error('[savepoint] 读取失败:', err);
      this.list = [];
    }
    return [...this.list];
  }

  /** 当前地图名（持久化键的后半段）。 */
  getMap(): string {
    return this.map;
  }

  /** 全部存点（浅拷贝）。 */
  all(): SavePoint[] {
    return [...this.list];
  }

  /** 追加一个存点；超出 `SAVEPOINT_MAX` 时遗弃最早一条，随后写存储，返回列表浅拷贝。 */
  add(p: SavePoint): SavePoint[] {
    this.list.push(p);
    if (this.list.length > SAVEPOINT_MAX) {
      this.list.shift(); // 遗弃最早
    }
    this.persistSoon(); // 合并写
    return [...this.list];
  }

  /** 删除指定索引的存点（无二次确认：裁决，点「×」即删，不弹窗打断游玩）；索引越界时不改列表、不写存储，并打告警。 */
  delete(index: number): SavePoint[] {
    if (index >= 0 && index < this.list.length) {
      this.list.splice(index, 1);
      this.persistSoon(); // 合并写
    } else { console.warn(`[savepoint] 删除越界索引 ${index}（当前 ${this.list.length} 条）：已忽略`); }
    return [...this.list];
  }

  /** 清空当前地图的存点并写存储（空列表同样落盘）。 */
  clear(): void {
    this.list = [];
    this.persistSoon(); // 合并写
  }

  /** 最近一个存点（C 键读点的目标）；列表为空时返回 null。 */
  latest(): SavePoint | null {
    return this.list.length > 0 ? this.list[this.list.length - 1] : null;
  }

  /** 整表序列化写回 localStorage（键由当前地图名决定）；地图名为空时不写。只由 `persistSoon` 的合并写路径与 `load` 换图前的补写调用。 */
  private persist(): void {
    try {
      if (!this.map) return;
      preferences().setItem(STORAGE_PREFIX + this.map, JSON.stringify(this.list));
    } catch (err) {
      console.error('[savepoint] 写入失败:', err);
    }
  }

  /** 合并写：同一同步批次内的多次改动只落盘一次（`add` / `delete` / `clear` 都走它，）。 */
  private persistSoon(): void {
    if (!this.map) return;
    if (this.writeQueued) return;
    this.writeQueued = true;
    const gen = this.mapGen;
    queueMicrotask(() => {
      // 期间换过图：这个微任务属于旧图（数据已被 load 同步补写或本就该丢弃），直接作废
      if (gen !== this.mapGen) return;
      this.writeQueued = false;
      this.persist();
    });
  }
}
