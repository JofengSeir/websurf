import type { EntitySystem } from '../entity/entity-system.js';
import { parseCollection, type Scene } from './scene.js';

export interface EmbeddedPractice { config: string; bytes: ArrayBuffer }
export function bindScenarioPlayer(start: (scene: Scene) => void) {
  let current: Scene | undefined;
  let list: Scene[] = [];
  let menu: HTMLDivElement | undefined;
  const launch = (scene: Scene) => {
    start(scene);
    current = scene;
    if (menu) menu.hidden = true;
  };
  function mount(config: string, host: {
    scenarioSystem: EntitySystem | null;
    getFullState(): { x: number; y: number; z: number; onGround: boolean };
    advanceScenario(seconds: number): void;
    onPlayerDeath?: () => void; start(): void; stop(): void; clearPendingInput(): void;
  }): void {
    const data = parseCollection(config);
    list = data.scenes;
    menu = document.createElement('div');
    menu.id = 'practicePicker';
    menu.dataset.uiBlockLock = '';
    menu.innerHTML = `<style>
      #practicePicker{position:fixed;inset:0;z-index:99999;overflow:auto;background:radial-gradient(ellipse at 82% 0%,#104441d9,transparent 61%),#061011f5;color:#e2f5f4;font:15px system-ui;text-align:left}
      #practicePicker main{width:min(1080px,89%);margin:clamp(40px,16vh,190px) auto}
      #practicePicker small,#practicePicker b{color:#66f6d3;font:600 12px monospace;letter-spacing:2px}
      #practicePicker h1{font:650 clamp(26px,4vw,58px) system-ui;letter-spacing:-.03em;margin:12px 0 34px;overflow-wrap:anywhere}
      #practicePicker section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(176px,100%),1fr));gap:12px}
      #practicePicker button{display:flex;flex-direction:column;align-items:start;text-align:left;gap:15px;padding:22px 18px;min-height:210px;background:#112426;border:1px solid #325052;border-radius:8px;cursor:pointer;color:#efffff;white-space:normal;overflow-wrap:anywhere}
      #practicePicker button:is(:hover,:focus-visible){border-color:#67fbd6;background:#123b3a;transform:translateY(-3px)}
      #practicePicker strong{font:600 36px system-ui}
      #practicePicker span,#practicePicker footer{font:14px/1.7 system-ui;color:#acc7c7}
      #practicePicker footer{margin-top:28px}
      #practiceFailure{position:fixed;inset:0;z-index:100001;place-items:center;background:radial-gradient(ellipse at center,#120d11aa,#310b13ed);color:white;font:16px system-ui;text-align:center;animation:damagePulse .42s ease-out}
      #practiceFailure:not([hidden]){display:grid}
      @keyframes damagePulse{from{box-shadow:inset 0 0 22vh #fa3434}}
      #practiceFailure small{font:600 13px monospace;color:#ffa599;letter-spacing:2px}
      #practiceFailure h2{font:650 clamp(26px,4vw,48px) system-ui;margin:8px 0 28px}
      #practiceFailure button{color:white;background:#26171c;border:1px solid #ffffff55;border-radius:6px;font:15px system-ui;padding:12px 22px;margin:5px;cursor:pointer}
      #practiceFailure button:first-child{background:#f3f6f8;color:#17141b}
      #practiceFailure button:hover{border-color:#fff;transform:translateY(-2px)}
      #practiceHelp{position:fixed;bottom:18px;right:20px;z-index:80;color:#d1efeb;pointer-events:none;text-shadow:0 1px 3px black;font:12px system-ui}
    </style><main><small>WEBSURF　/　练习场</small><h1></h1><section></section>
      <footer><label><input type="checkbox" id="shortWait" checked> 空等缩短至约 5 秒</label>　 ·　B 蹲下　 ·　退格键重练　 ·　F2 选关　 ·　Esc 设置<br>使用 Ctrl 蹲之前，请先在 Ctrl Blocker 中允许本页游戏模式，避免 Ctrl + W 关闭页面。</footer><output></output></main>`;
    menu.querySelector('h1')!.textContent = data.map.replace(/\.bsp$/i, '');
    const shortWait = menu.querySelector<HTMLInputElement>('#shortWait')!;
    shortWait.parentElement!.hidden = !list.some(s => s.leadIn);
    const help = document.createElement('div');
    help.id = 'practiceHelp';
    help.textContent = 'Backspace 重练　 F2 选关';
    const failure = document.createElement('div');
    failure.id = 'practiceFailure';
    failure.hidden = true;
    failure.dataset.uiBlockLock = '';
    failure.setAttribute('role', 'alertdialog');
    failure.setAttribute('aria-label', '已阵亡，是否重新挑战？');
    failure.innerHTML = '<div><small></small><h2>已阵亡，再来一次？</h2><div><button>重新挑战</button><button>返回选关</button></div></div>';
    let timer = 0;
    function watchWaits(scene: Scene) {
      clearInterval(timer);
      const waits = [...(scene.waits ?? [])];
      const sys = host.scenarioSystem;
      if (!shortWait.checked || !sys || !waits.length) return;
      timer = window.setInterval(() => {
        if (host.scenarioSystem !== sys || !waits.length) return clearInterval(timer);
        const wait = waits[0];
        const { x, y, z, onGround } = host.getFullState();
        const area = wait.area;
        if (!onGround || (area && ![x, y, z].every((v, i) => v >= area[0][i] && v <= area[1][i]))) return;
        if (wait.disabledTimer && !sys.entList.findFirstByName(wait.disabledTimer)?.getNumber('disabled', 0)) return;
        const next = sys.eventQueue.snapshot().find(e => e.targetName === wait.target && e.targetInput === wait.input);
        if (!next) return;
        waits.shift();
        host.advanceScenario(next.fireTime - sys.time - 5);
      }, 150);
    }
    function pause() {
      clearInterval(timer);
      host.stop();
      host.clearPendingInput();
      if (document.pointerLockElement) document.exitPointerLock();
    }
    function choose() {
      pause();
      failure.hidden = true;
      menu!.hidden = false;
    }
    host.onPlayerDeath = () => {
      if (!current || !menu!.hidden || !failure.hidden) return;
      failure.hidden = false;
      failure.querySelector('small')!.textContent = current.title + '　/　练习结束';
      pause();
    };
    const select = (s: Scene) => {
      try {
        menu!.querySelector('output')!.textContent = '';
        launch(shortWait.checked ? s : { ...s, leadIn: 0 });
        failure.hidden = true;
        current = s;
        watchWaits(s);
        host.start();
        if (!document.pointerLockElement) document.querySelector('canvas')?.click();
      } catch (e) {
        choose();
        menu!.querySelector('output')!.textContent = String(e);
      }
    };
    list.forEach((s, i) => {
      const btn = document.createElement('button');
      btn.innerHTML = '<b></b><strong></strong><span></span>';
      btn.querySelector('b')!.textContent = String(i + 1).padStart(2, '0') + '  →';
      btn.querySelector('strong')!.textContent = s.title;
      btn.querySelector('span')!.textContent = s.hint;
      btn.onclick = () => select(s);
      menu!.querySelector('section')!.append(btn);
    });
    const [retry, back] = failure.querySelectorAll('button');
    retry.onclick = () => { if (current) select(current); };
    back.onclick = choose;
    document.body.append(help, menu, failure);
    document.getElementById('loadMapBtn')?.remove();
    choose();
    window.addEventListener('keydown', e => {
      if (e.repeat || e.altKey || e.metaKey || e.ctrlKey || (e.target as Element)?.closest?.('input,textarea,[contenteditable]')) return;
      if (e.code === 'F2') {
        choose();
      } else if (e.code === 'Backspace' && current && menu!.hidden) select(current);
      else if (failure.hidden && menu!.hidden) return;
      else if (e.code === 'Tab' || e.code === 'Enter' || e.code === 'Space' || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  }
  return { launch, mount };
}
