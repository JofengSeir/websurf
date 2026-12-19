import { preferences } from '../ts-shared/app/profile.js';
/** debug 端的「增强插件宿主」：可选能力的总开关 + 生命周期管理。 */
import {
  ENHANCE_FLAGS,
  parseEnhanceQuery,
  readEnabledEnhanceIds,
  writeEnabledEnhanceIds,
} from './flags.js';
import type { EntityEvent } from '../ts-shared/entity/types.js';
import type {
  EnhanceAttackResult,
  EnhanceFrameOverlay,
  EnhancePlugin,
  EnhancePluginFactory,
  EnhanceRuntime,
  EnhanceSceneContext,
  EnhanceThree,
  EnhanceViewHit,
  EnhanceViewRay,
} from '../ts-shared/enhance/plugin.js';

/** 插件装载表：键 = `ENHANCE_FLAGS` 的 id，值 = 动态 import 工厂。关闭状态下这里的函数体一次都不会执行（不产生模块加载）。 */
const PLUGIN_FACTORIES: Readonly<Record<string, EnhancePluginFactory>> = {
  'runtime-teleport': async (runtime) => {
    const mod = await import('./plugins/runtime-teleport.js');
    return mod.createRuntimeTeleportPlugin(runtime);
  },
  'prop-appearance': async (runtime) => {
    const mod = await import('./plugins/prop-appearance.js');
    return mod.createPropAppearancePlugin(runtime);
  },
  'damage-health': async (runtime) => {
    const mod = await import('./plugins/damage-health.js');
    return mod.createDamageHealthPlugin(runtime);
  },
  'fade-screen': async (runtime) => {
    const mod = await import('./plugins/fade-screen.js');
    return mod.createFadeScreenPlugin(runtime);
  },
  weapons: async (runtime) => {
    const mod = await import('./plugins/weapons.js');
    return mod.createWeaponsPlugin(runtime);
  },
};

/** 宿主从 app 层拿到的能力（传送必须双端同步，因此由 app 注入而不是宿主自己找 renderer）。 */
export interface EnhanceHostDeps {
  /** 主线程预测物理 + 权威 Worker 同时传送（脚底原点，Y-up，`yawDeg` 单位度）。 */
  teleport(pos: readonly number[], yawDeg?: number): void;
  /** 当前预测物理状态；未就绪返回 null。 */
  getPlayerState(): { posX: number; posY: number; posZ: number; yaw?: number } | null;
  /** 统一日志出口（宿主内部已加 `[enhance]` 前缀）。 */
  log(message: string): void;
  /** 沿 debug 第一人称相机的视线造成一次伤害；未就绪或玩家死亡时 fired=false。 */
  attackFromView(damage: number, reach?: number): EnhanceAttackResult;
  /** 在 debug 主场景渲染之后追加第一人称叠加层（例如枪模）；传 null 注销。 */
  setFrameOverlay?(callback: EnhanceFrameOverlay | null): void;
  /** debug 宿主复用的 Three 值集；避免动态加载的插件再静态引入 Three。 */
  getThree?(): EnhanceThree;
  /** 当前第一人称视图基（Y-up 世界坐标）。 */
  getViewRay?(): EnhanceViewRay | null;
  /** 沿相机视线查询静态世界表面，用于 3D 弹道/命中反馈。 */
  raycastView?(maxDistance?: number): EnhanceViewHit | null;
}

/** 宿主对 app 的挂接需求。 */
export interface EnhanceHostHooks {
  /** 事件订阅开关：有插件装载时传 handler，没有时传 null。传 null 是「默认零成本」的关键——调用方（renderer）侧的可选回调直接短路。 */
  setEventSink(handler: ((event: EntityEvent) => void) | null): void;
  /** 状态可能变化时通知调用方刷新面板行（启停/装载完成/换图/事件派发后）。可选：没接就只是少一次 UI 刷新，不影响插件语义。 */
  onStatusChanged?(): void;
}

/** 状态行（面板/控制台诊断）。 */
export interface EnhanceStatus {
  id: string;
  label: string;
  enabled: boolean;
  loaded: boolean;
  status: string;
}

/** 控制台 API（`globalThis.__vbspEnhance`，调试/自动化测试用）。 */
export interface EnhanceConsoleApi {
  list(): EnhanceStatus[];
  enable(id: string): boolean;
  disable(id: string): void;
  status(): string;
}

/** 安全取 localStorage：隐私模式 / 沙箱环境下可能抛错，按「无存储」处理。 */
function safeStorage(): ReturnType<typeof preferences> | null {
  try {
    return preferences();
  } catch {
    return null;
  }
}

export class EnhanceHost {
  private readonly deps: EnhanceHostDeps;
  private readonly hooks: EnhanceHostHooks;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** 用户选择启用的 id（含尚未装载完成的）。 */
  private readonly enabled = new Set<string>();
  /** 已装载的插件实例。 */
  private readonly plugins = new Map<string, EnhancePlugin>();
  /** 正在动态 import 的插件（防并发重复装载）。 */
  private readonly pending = new Map<string, Promise<EnhancePlugin | null>>();
  /** 仅由 URL `?enhance=` 临时启用的 id：不落盘，除非用户显式在面板/控制台切换。 */
  private readonly urlOnly = new Set<string>();
  /** 场景序号：换图 +1；用来给每个插件去重「本场景只 onMapLoad 一次」。 */
  private sceneSeq = 0;
  /** 每个插件最后一次 onMapLoad 的场景序号（换图后强制重放）。 */
  private readonly appliedSceneSeq = new Map<string, number>();
  /** 合并状态行刷新（高频实体事件不能每来一条就写 DOM）。 */
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** 当前地图上下文（换图时更新；插件装载晚于换图时用它补 onMapLoad）。 */
  private scene: EnhanceSceneContext | null = null;
  private disposed = false;
  private readonly runtime: EnhanceRuntime;

  constructor(deps: EnhanceHostDeps, hooks: EnhanceHostHooks) {
    this.deps = deps;
    this.hooks = hooks;
    this.storage = safeStorage();
    const stored = new Set(readEnabledEnhanceIds(this.storage, ''));
    const fromUrl = parseEnhanceQuery(globalThis.location?.search ?? '');
    for (const id of fromUrl) {
      if (!stored.has(id)) this.urlOnly.add(id);
    }
    for (const id of stored) this.enabled.add(id);
    for (const id of fromUrl) this.enabled.add(id);
    this.runtime = {
      teleport: (pos, yawDeg) => this.deps.teleport(pos, yawDeg),
      getPlayerState: () => this.deps.getPlayerState(),
      log: (message) => this.deps.log(message),
      attackFromView: (damage, reach) => this.deps.attackFromView(damage, reach),
      setFrameOverlay: this.deps.setFrameOverlay
        ? (callback) => this.deps.setFrameOverlay?.(callback)
        : undefined,
      getThree: this.deps.getThree ? () => this.deps.getThree!() : undefined,
      getViewRay: this.deps.getViewRay ? () => this.deps.getViewRay?.() ?? null : undefined,
      raycastView: this.deps.raycastView
        ? (maxDistance) => this.deps.raycastView?.(maxDistance) ?? null
        : undefined,
      refreshStatus: () => this.notifyStatusChanged(),
    };
  }

  /** 已启用的 id 列表（含装载中的）。 */
  get enabledIds(): string[] {
    return [...this.enabled];
  }

  isEnabled(id: string): boolean {
    return this.enabled.has(id);
  }

  /** 是否有插件当前确实接管主攻击（未装备/装载中返回 false，debug 应走默认徒手攻击）。 */
  canUsePrimaryAttack(): boolean {
    for (const plugin of this.plugins.values()) {
      try {
        if (plugin.canUsePrimaryAttack?.()) return true;
      } catch (err) {
        this.deps.log(`插件主攻击查询异常：${String(err)}`);
      }
    }
    return false;
  }

  /** 面板/控制台状态：静态定义 + 启用/装载 + 插件自报状态。 */
  status(): EnhanceStatus[] {
    return ENHANCE_FLAGS.map((flag) => {
      const plugin = this.plugins.get(flag.id);
      return {
        id: flag.id,
        label: flag.label,
        enabled: this.enabled.has(flag.id),
        loaded: plugin !== undefined,
        status: plugin?.statusText?.() ?? '',
      };
    });
  }

  /** 面板/诊断用的一行文本。 */
  describe(): string {
    const enabled = this.status().filter((item) => item.enabled);
    if (enabled.length === 0) return '全部关闭（零成本）';
    return enabled.map((item) => `${item.label}:${item.loaded ? '已装载' : '装载中'}`).join('；');
  }

  /** 单个插件的自报状态（未装载返回空串；面板专属状态行用）。 */
  statusOf(id: string): string {
    return this.plugins.get(id)?.statusText?.() ?? '';
  }

  /** 通知 app 刷新面板状态行；回调抛错不能影响插件主链。 */
  private notifyStatusChanged(): void {
    try {
      this.hooks.onStatusChanged?.();
    } catch (err) {
      this.deps.log(`状态行刷新异常：${String(err)}`);
    }
  }

  /** 合并 150ms 内的状态刷新请求：`trigger_push`/`trigger_hurt` 这类实体每个 tick 都可能出事件，逐条刷新会把 DOM/状态文本开销堆到每帧。 */
  private scheduleStatusChanged(): void {
    if (this.disposed || this.notifyTimer !== null) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.notifyStatusChanged();
    }, 150);
  }

  /** 把当前启用集合落盘；URL 临时开关不落盘（除非用户显式切换过它）。 */
  private persistEnabled(): void {
    if (!this.storage) return;
    writeEnabledEnhanceIds(
      this.storage,
      [...this.enabled].filter((id) => !this.urlOnly.has(id)),
    );
  }

  /** 让某个已启用插件拿到当前场景（装载晚于换图 / 换图后重放；每个场景只 onMapLoad 一次）。 */
  private async applyScene(id: string): Promise<void> {
    if (this.disposed) return;
    const seq = this.sceneSeq;
    const plugin = await this.ensureLoaded(id);
    if (!plugin || this.disposed) return;
    // 还没有场景（如载图前就打开开关）：插件先装载好，等 onSceneLoaded 再回调 onMapLoad。
    const scene = this.scene;
    if (!scene) return;
    // import 期间可能换了图 / 被关掉：以 await 之后的状态为准。
    if (this.sceneSeq !== seq || !this.enabled.has(id)) return;
    if (this.appliedSceneSeq.get(id) === seq) return;
    this.appliedSceneSeq.set(id, seq);
    try {
      plugin.onMapLoad?.(scene);
    } catch (err) {
      this.deps.log(`插件 ${id} 载图回调异常：${String(err)}`);
    }
    // 只有地图已交给插件后才接事件，避免 onMapLoad 之前的瞬间事件被插件当作“本图事件”丢弃。
    if (this.plugins.size > 0) this.hooks.setEventSink(this.onEntityEvent);
    this.notifyStatusChanged();
  }

  /** 换图完成：保存上下文，并让「已启用但还没装载」的插件补装载、已装载的插件重置地图状态。必须在实体系统装配之后调用（`rendererMain.loadScene` 返回后）。 */
  onSceneLoaded(context: EnhanceSceneContext): void {
    if (this.disposed) return;
    this.scene = context;
    this.sceneSeq += 1;
    this.notifyStatusChanged();
    for (const id of [...this.enabled]) {
      void this.applyScene(id).catch((err: unknown) => {
        this.deps.log(`插件 ${id} 载图失败：${String(err)}`);
      });
    }
  }

  /** 面板/控制台开关：立即生效并落盘（URL 临时开关不落盘，用户显式切换后才转正）。 */
  setEnabled(id: string, enabled: boolean): boolean {
    if (this.disposed || !PLUGIN_FACTORIES[id]) return false;
    const changed = this.enabled.has(id) !== enabled;
    this.urlOnly.delete(id);
    if (enabled) this.enabled.add(id);
    else this.enabled.delete(id);
    if (changed) this.persistEnabled();
    if (enabled) {
      void this.applyScene(id).catch((err: unknown) => {
        this.deps.log(`插件 ${id} 装载失败：${String(err)}`);
      });
    } else {
      this.unload(id);
      this.notifyStatusChanged();
    }
    return true;
  }

  /** 安装控制台 API（幂等；自动化测试/临时排查用）。 */
  installConsoleApi(): void {
    const api: EnhanceConsoleApi = {
      list: () => this.status(),
      enable: (id) => this.setEnabled(id, true),
      disable: (id) => this.setEnabled(id, false),
      status: () => this.describe(),
    };
    (globalThis as unknown as { __vbspEnhance?: EnhanceConsoleApi }).__vbspEnhance = api;
  }

  /** 卸载全部插件并摘掉事件订阅。 */
  dispose(): void {
    this.disposed = true;
    if (this.notifyTimer !== null) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    for (const id of [...this.plugins.keys()]) this.unload(id);
    this.pending.clear();
    this.scene = null;
    this.hooks.setEventSink(null);
    const globalHost = globalThis as unknown as { __vbspEnhance?: unknown };
    if (globalHost.__vbspEnhance) delete globalHost.__vbspEnhance;
  }

  /** 单个事件的派发入口（只有装载了插件时才会被 renderer 调用）。 */
  private readonly onEntityEvent = (event: EntityEvent): void => {
    // `input` 是最高频的一类（每次 AcceptInput 一条），插件不需要，提前挡掉。
    if (event.kind === 'input') return;
    // 单个插件抛错不能打断其它插件（按插件隔离，异常写日志即可）。
    for (const [id, plugin] of this.plugins) {
      try {
        plugin.onEvent?.(event);
      } catch (err) {
        this.deps.log(`插件 ${id} 事件处理异常：${String(err)}`);
      }
    }
    // 已装载插件消费的事件可能改变其状态行；合并到 150ms 一次，避免实体高频事件堆 DOM 开销。
    this.scheduleStatusChanged();
  };

  /** 按需装载插件；失败时自动关掉该开关（避免每次启动都重试并刷错误）。 */
  private async ensureLoaded(id: string): Promise<EnhancePlugin | null> {
    if (this.disposed) return null;
    const existing = this.plugins.get(id);
    if (existing) return existing;
    const inflight = this.pending.get(id);
    if (inflight) return inflight;
    const factory = PLUGIN_FACTORIES[id];
    if (!factory) return null;
    const task = (async (): Promise<EnhancePlugin | null> => {
      try {
        const plugin = await factory(this.runtime);
        // import 期间可能被关掉 / 宿主已销毁：不要装载已完成但已不该存在的实例。
        if (this.disposed || !this.enabled.has(id)) {
          plugin.dispose?.();
          return null;
        }
        this.plugins.set(id, plugin);
        this.deps.log(`插件已启用：${id}`);
        this.notifyStatusChanged();
        return plugin;
      } catch (err) {
        this.deps.log(`插件装载失败：${id}（${String(err)}），已自动关闭`);
        this.enabled.delete(id);
        this.persistEnabled();
        return null;
      } finally {
        this.pending.delete(id);
      }
    })();
    this.pending.set(id, task);
    return task;
  }

  /** 卸载并释放插件；最后一个卸载时把事件 sink 置空（回到零成本）。 */
  private unload(id: string): void {
    this.appliedSceneSeq.delete(id);
    const plugin = this.plugins.get(id);
    if (!plugin) return;
    this.plugins.delete(id);
    try {
      plugin.dispose?.();
    } catch (err) {
      this.deps.log(`插件卸载异常：${id}（${String(err)}）`);
    }
    if (this.plugins.size === 0) this.hooks.setEventSink(null);
    this.deps.log(`插件已停用：${id}`);
  }
}
