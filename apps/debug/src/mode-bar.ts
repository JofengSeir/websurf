import { mode, observing, simulating } from '../../../src/ts-shared/app/profile.js';

/** 切换宿主重新启动页面。临时展开诊断只切换可见范围，保留当前会话。 */
export function installModeBar(): void {
  const bar = document.createElement('div');
  bar.className = 'mode-bar';
  const select = document.createElement('select');
  select.setAttribute('aria-label', '运行模式');
  for (const [id, label] of Object.entries({ debug: '完整调试', game: '模拟 game', viewer: '模拟 viewer' })) {
    select.add(new Option(label, id));
  }
  select.value = mode;
  select.onchange = () => {
    const next = new URL(location.href);
    next.searchParams.set('mode', select.value);
    next.searchParams.delete('prefs');
    select.value = mode;
    location.assign(next.href);
  };
  bar.append(select);
  if (observing) {
    document.body.classList.add('debug-observer');
    document.body.append(bar);
  } else {
    document.querySelector('#topbar .title')!.after(bar);
  }
  if (!simulating) return;
  const tools = document.createElement('button');
  const status = document.createElement('span');
  status.textContent = '临时设置';
  status.title = '设置与存点只在本次模拟期间生效';
  function expand(open: boolean) {
    document.body.classList.toggle('product-view', !open);
    tools.textContent = open ? '收起调试工具' : '展开调试工具';
    tools.setAttribute('aria-expanded', String(open));
    if (open && observing) {
      if (document.getElementById('sidebar')?.classList.contains('hidden')) document.getElementById('sidebarToggle')?.click();
      document.querySelector<HTMLButtonElement>('[data-tab="display"]')?.click();
    }
  }
  expand(false);
  tools.onclick = () => expand(document.body.classList.contains('product-view'));
  const reset = document.createElement('button');
  reset.textContent = '重开模拟';
  reset.title = '重新启动，恢复默认值并清空临时存点';
  reset.onclick = () => location.reload();
  const mark = (e: Event) => {
    if (e.target instanceof Element && e.target.closest('.diagnostic-only')) {
      status.textContent = '已调整调试项';
      status.classList.add('dirty');
    }
  };
  document.addEventListener('input', mark);
  document.addEventListener('change', mark);
  bar.append(tools, reset, status);
}
