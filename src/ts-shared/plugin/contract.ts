/** 中性扩展入口契约：只定义显式组合、能力注入和生命周期，不包含任何领域能力。 */

/** 事件名到载荷的显式映射，由使用插件的 app 在自己的组合根定义。 */
export type PluginEventMap = Record<string, unknown>;
export type PluginCleanup = () => void | Promise<void>;

export interface PluginContext<Capabilities, Events extends PluginEventMap> {
  /** app 显式注入的领域能力；不是宿主内置服务，也不是沙箱。 */
  readonly capabilities: Capabilities;
  /** 宿主开始 dispose 或该插件的 mount 失败时 abort，用于请求取消。 */
  readonly signal: AbortSignal;
  /** 订阅 app 通过 PluginHost.emit 发出的通知；返回幂等的退订函数。 */
  on<K extends keyof Events & string>(
    type: K,
    listener: (payload: Events[K]) => void,
  ): () => void;
  /** 注册清理；反序执行，失败由宿主报告，插件不能靠其成功与否接管生命周期。 */
  onDispose(cleanup: PluginCleanup): void;
}

export interface Plugin<Capabilities, Events extends PluginEventMap> {
  readonly id: string;
  /** 每个宿主至多调用一次；可以返回 Promise。 */
  mount(context: PluginContext<Capabilities, Events>): void | Promise<void>;
}

export type PluginFailurePhase = 'mount' | 'event' | 'dispose';

export interface PluginFailure {
  readonly pluginId: string;
  readonly phase: PluginFailurePhase;
  readonly error: unknown;
}
