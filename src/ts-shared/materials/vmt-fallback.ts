/** 回退 VMT 文本表的装载（三端共用一处；装配不得各端各写一份）。 */
export interface VmtFallbackInstaller {
  setVmtFallback?: (json: string) => void;
}

const VMT_CACHE = new Map<string, { text: string; count: number }>();

/** 拉取并装入回退 VMT 表；返回装入条数（0 = 未装入/不可用）。 */
export async function installVmtFallback(
  proc: unknown,
  url = 'vmts.json',
): Promise<number> {
  try {
    const setter = (proc as VmtFallbackInstaller | null)?.setVmtFallback;
    if (typeof setter !== 'function') {
      console.warn('[vmt-fallback] 本构建未导出 setVmtFallback ⇒ 回退表未生效');
      return 0;
    }
    const cached = VMT_CACHE.get(url);
    if (cached) {
      setter.call(proc, cached.text);
      console.info(`[vmt-fallback] 已装入 ${cached.count} 条（${url}，会话缓存）`);
      return cached.count;
    }
    const embedded = (globalThis as { __practiceVmt?: string }).__practiceVmt;
    const res = embedded ? new Response(embedded) : await fetch(url);
    if (!res.ok) {
      console.warn(`[vmt-fallback] ${url} 不可用（HTTP ${res.status}）⇒ 缺 VMT 的材质按数据缺失处理`);
      return 0;
    }
    const text = await res.text();
    // 先校验、再送 WASM：畸形 JSON / 非对象（数组、null、标量）在 Rust 侧要么解析失败，
    // 要么写进一张形状不对的回退表；这类载荷按「数据缺失」处理，不调用 setVmtFallback。
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      console.warn(`[vmt-fallback] ${url} 的 JSON 顶层不是 VMT 表对象 ⇒ 缺 VMT 的材质按数据缺失处理`);
      return 0;
    }
    const count = Object.keys(parsed).length;
    VMT_CACHE.set(url, { text, count });
    setter.call(proc, text);
    console.info(`[vmt-fallback] 已装入 ${count} 条（${url}）`);
    return count;
  } catch (e) {
    console.warn('[vmt-fallback] 读取/解析失败 ⇒ 缺 VMT 的材质按数据缺失处理:', e);
    return 0;
  }
}
