/** 可选 DOM 取用：页面结构与代码不一致时不再静默降级。 */

/** 取可选控件；缺失时打一条 `console.warn`（点名 id）并返回 `null`。 */
export function optDom<T extends HTMLElement>(id: string): T | null {
	const el = document.getElementById(id) as T | null;
	if (!el) console.warn(`[app] 页面缺少可选控件 #${id}（对应入口不可用）`);
	return el;
}
