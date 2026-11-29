/**
 * 整页全屏请求（三端共用）。
 *
 * 浏览器只允许在**用户手势的同一个任务**里进入全屏；载图解析是异步的，等 BSP/GLB
 * 解析完再请求必然被拒。更硬的限制是：请求全屏会消耗本次手势的 transient activation，
 * 同一个 click 里再去 input.click() 打开文件选择器会被浏览器拦掉；反过来，原生文件
 * 选择器一打开就会退出全屏，选完文件也不恢复。所以「点加载地图 → 自动全屏 + 弹选择器」
 * 在 Chromium 上不可实现。
 *
 * 这里的策略：
 * - 拖放载图：drop 事件本身是可信手势，直接 requestAppFullscreen()（三端都走这条路）。
 * - 文件选择器载图：载入成功后 offerFullscreenAfterLoad() 给一个「进入全屏」按钮；
 *   用户点一下即可，不劫持画布点击（避免吃掉 pointer-lock 的激活）。
 *
 * 请求失败（无手势、iframe 未授权、浏览器策略）只保持窗口态，不抛错、不影响载图。
 */
export function isAppFullscreen(): boolean {
  return typeof document !== 'undefined' && document.fullscreenElement !== null;
}

/** 请求整页全屏；已在全屏或浏览器不支持时静默返回。 */
export function requestAppFullscreen(): void {
  if (typeof document === 'undefined') return;
  if (document.fullscreenElement) return;
  // fullscreenEnabled 在 iframe 未授予 allow="fullscreen" 时为 false；老浏览器可能没有该字段。
  if (document.fullscreenEnabled === false) return;
  const el = document.documentElement;
  if (!el || typeof el.requestFullscreen !== 'function') return;
  try {
    const pending = el.requestFullscreen();
    // 拒绝是正常路径（例如自动化/无手势），不要冒泡成 unhandled rejection。
    if (pending && typeof pending.catch === 'function') pending.catch(() => undefined);
  } catch {
    // 同步抛错同样视为“本次没进全屏”，不阻断载图。
  }
}

let offerEl: HTMLButtonElement | null = null;
let offerTimer: number | null = null;

function removeOffer(): void {
  if (offerTimer !== null) {
    window.clearTimeout(offerTimer);
    offerTimer = null;
  }
  if (offerEl) {
    offerEl.remove();
    offerEl = null;
  }
}

/**
 * 载图成功后给一个「进入全屏」按钮。
 *
 * 为什么不是自动：文件选择器的 change 事件没有 transient activation，调用
 * requestFullscreen() 必然被拒；原生 picker 打开时还会把已有全屏退掉。按钮的
 * click 是新的可信手势，能稳定进入全屏，也不会抢走画布 pointer-lock 的激活。
 */
export function offerFullscreenAfterLoad(): void {
  if (typeof document === 'undefined' || isAppFullscreen()) return;
  if (document.fullscreenEnabled === false) return;
  const el = document.documentElement;
  if (!el || typeof el.requestFullscreen !== 'function') return;
  if (!document.body) return;
  if (offerEl) {
    // 连续载图时刷新自动消失计时，不重复叠按钮。
    if (offerTimer !== null) window.clearTimeout(offerTimer);
    offerTimer = window.setTimeout(removeOffer, 12000);
    return;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '进入全屏';
  btn.title = '进入全屏（Esc 退出）';
  btn.setAttribute('aria-label', '进入全屏');
  btn.style.cssText = [
    'position:fixed',
    'right:18px',
    'bottom:18px',
    'z-index:2147483647',
    'padding:8px 14px',
    'border-radius:999px',
    'border:1px solid rgba(255,255,255,.22)',
    'background:rgba(20,22,26,.86)',
    'color:#fff',
    'font:13px/1.2 system-ui,-apple-system,Segoe UI,sans-serif',
    'cursor:pointer',
    'box-shadow:0 6px 20px rgba(0,0,0,.3)',
    'backdrop-filter:blur(6px)',
  ].join(';');
  btn.addEventListener('click', () => {
    removeOffer();
    requestAppFullscreen();
  });
  document.body.appendChild(btn);
  offerEl = btn;
  offerTimer = window.setTimeout(removeOffer, 12000);
  document.addEventListener(
    'fullscreenchange',
    () => {
      if (document.fullscreenElement) removeOffer();
    },
    { once: true },
  );
}

