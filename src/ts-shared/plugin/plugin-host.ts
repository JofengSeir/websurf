/** 无内置插件的中性宿主：显式组合、能力注入、事件隔离与异步卸载；生产端当前不实例化。 */
import type {
  Plugin,
  PluginCleanup,
  PluginContext,
  PluginEventMap,
  PluginFailure,
} from './contract.js';

export interface PluginHostOptions<Capabilities, Events extends PluginEventMap> {
  /** 整个宿主共用这一份对象引用；app 提供，插件不得改写。 */
  readonly capabilities: Capabilities;
  /** 显式组合清单，顺序就是 mount 顺序。 */
  readonly plugins: readonly Plugin<Capabilities, Events>[];
  /** app 的故障出口，必须由组合根提供；宿主自行捕获它的异常，避免破坏隔离。 */
  readonly reportError: (failure: PluginFailure) => void;
}

type Listener = (payload: unknown) => void;
type CleanupEntry = { run: PluginCleanup; settled: boolean };

interface PluginRecord {
  readonly id: string;
  readonly plugin: Plugin<unknown, PluginEventMap>;
  readonly controller: AbortController;
  readonly cleanups: CleanupEntry[];
  readonly listeners: Map<string, Set<Listener>>;
  active: boolean;
  disposed: boolean;
  mounted: boolean;
}

export class PluginHost<Capabilities, Events extends PluginEventMap> {
  readonly #capabilities: Capabilities;
  readonly #plugins: PluginRecord[] = [];
  readonly #reportError: (failure: PluginFailure) => void;
  #state: 'idle' | 'starting' | 'started' | 'disposed' = 'idle';
  #disposePromise: Promise<void> | null = null;

  #isDisposed(): boolean {
    return this.#state === 'disposed';
  }

  constructor(options: PluginHostOptions<Capabilities, Events>) {
    this.#capabilities = options.capabilities;
    this.#reportError = options.reportError;
    if (!Array.isArray(options.plugins)) throw new Error('PluginHost: plugins must be an array');
    const ids = new Set<string>();
    for (const plugin of options.plugins) {
      if (!plugin || typeof plugin !== 'object') throw new Error('PluginHost: plugin must be an object');
      if (typeof plugin.id !== 'string' || plugin.id.trim() === '') {
        throw new Error('PluginHost: plugin id must be a non-empty string');
      }
      if (ids.has(plugin.id)) throw new Error(`PluginHost: duplicate plugin id "${plugin.id}"`);
      if (typeof plugin.mount !== 'function') throw new Error(`PluginHost: plugin "${plugin.id}" has no mount()`);
      ids.add(plugin.id);
      this.#plugins.push({
        id: plugin.id,
        plugin: plugin as Plugin<unknown, PluginEventMap>,
        controller: new AbortController(),
        cleanups: [],
        listeners: new Map(),
        active: false,
        disposed: false,
        mounted: false,
      });
    }
  }

  #report(pluginId: string, phase: PluginFailure['phase'], error: unknown): void {
    try {
      this.#reportError({ pluginId, phase, error });
    } catch {
      // 故障出口自身抛错时不得阻断其它插件或清理。
    }
  }

  #runCleanup(record: PluginRecord, cleanup: PluginCleanup): void {
    try {
      const result = cleanup();
      if (result && typeof (result as PromiseLike<void>).then === 'function') {
        void Promise.resolve(result).catch((error) => this.#report(record.id, 'dispose', error));
      }
    } catch (error) {
      this.#report(record.id, 'dispose', error);
    }
  }

  #runAllCleanups(record: PluginRecord): Promise<void> {
    // 逐条 await 异步清理，某条失败只报告，继续下一条。
    let chain: Promise<void> = Promise.resolve();
    for (let i = record.cleanups.length - 1; i >= 0; i -= 1) {
      // 先取出函数再清空数组：调用方在链开始执行前就释放了登记表。
      const cleanup = record.cleanups[i].run;
      chain = chain.then(async () => {
        try {
          await cleanup();
        } catch (error) {
          this.#report(record.id, 'dispose', error);
        }
      });
    }
    record.cleanups.length = 0;
    return chain;
  }

  #makeContext(record: PluginRecord): PluginContext<Capabilities, PluginEventMap> {
    const signal = record.controller.signal;
    const context: PluginContext<Capabilities, PluginEventMap> = {
      capabilities: this.#capabilities,
      signal,
      on: (type, listener) => {
        // dispose 开始后到达的订阅不生效；未激活（mount 尚未完成）期间允许先订阅，激活后才分发。
        if (record.disposed || signal.aborted) return () => {};
        let listeners = record.listeners.get(type);
        if (!listeners) {
          listeners = new Set();
          record.listeners.set(type, listeners);
        }
        listeners.add(listener as Listener);
        return () => {
          listeners?.delete(listener as Listener);
        };
      },
      onDispose: (cleanup) => {
        if (typeof cleanup !== 'function') throw new TypeError('PluginHost: onDispose expects a function');
        if (record.disposed) {
          // 卸载后才注册的清理立即执行；宿主无法保证已返回的 dispose() 还把它计入等待。
          this.#runCleanup(record, cleanup);
          return;
        }
        record.cleanups.push({ run: cleanup, settled: false });
      },
    };
    return context;
  }

  /** 一次性；依次 await 每个 mount。插件 mount 失败不会使本方法 reject。 */
  async start(): Promise<void> {
    if (this.#state === 'started' || this.#state === 'starting') throw new Error('PluginHost: start() already called');
    if (this.#state === 'disposed') throw new Error('PluginHost: cannot start a disposed host');
    this.#state = 'starting';
    for (const record of this.#plugins) {
      if (this.#isDisposed()) return;
      let result: void | Promise<void>;
      try {
        result = record.plugin.mount(this.#makeContext(record));
      } catch (error) {
        this.#report(record.id, 'mount', error);
        record.controller.abort();
        record.disposed = true;
        await this.#runAllCleanups(record);
        continue;
      }
      try {
        await result;
      } catch (error) {
        this.#report(record.id, 'mount', error);
        record.controller.abort();
        record.disposed = true;
        record.active = false;
        await this.#runAllCleanups(record);
        continue;
      }
      if (this.#isDisposed() || record.disposed) {
        // mount 在 dispose 之后才 resolve：不激活，也不丢干净已注册的清理。
        record.active = false;
        continue;
      }
      record.mounted = true;
      record.active = true;
    }
    if (this.#state === 'starting') this.#state = 'started';
  }

  /** 只做同步通知；未 start、尚未 mounted 或已 dispose 的插件收不到，不排队重放。 */
  emit<K extends keyof Events & string>(type: K, payload: Events[K]): void {
    if (this.#state === 'disposed' || this.#state === 'idle') return;
    for (const record of this.#plugins) {
      if (!record.active || record.disposed) continue;
      const listeners = record.listeners.get(type);
      if (!listeners) continue;
      for (const listener of [...listeners]) {
        try {
          listener(payload);
        } catch (error) {
          this.#report(record.id, 'event', error);
        }
      }
    }
  }

  /** 幂等；停止分发、abort、按插件反序异步清理。 */
  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#state = 'disposed';
    this.#disposePromise = (async () => {
      for (const record of this.#plugins) {
        record.active = false;
        record.controller.abort();
      }
      for (let i = this.#plugins.length - 1; i >= 0; i -= 1) {
        const record = this.#plugins[i];
        record.disposed = true;
        await this.#runAllCleanups(record);
        record.listeners.clear();
      }
    })();
    return this.#disposePromise;
  }
}
