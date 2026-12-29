import { Box3, Box3Helper, Group, Vector3, type Object3D } from 'three';
import type { EntitySystem } from '../../ts-shared/entity/entity-system.js';
import { parseCollection, type Point, type Scene, type Collection } from '../../ts-shared/scenario/scene.js';
import { practiceRoutes, k3Fingerprint } from './presets.js';
import { fingerprint, pack } from './pack.js';
import { buildSelection, extent, Recording, type Box } from './selection.js';

interface Host {
  getFullState(): { x: number; y: number; z: number; yaw: number; pitch: number };
  getSceneRoot(): unknown;
  lastChainRoot: number | null;
  scenarioSystem: EntitySystem | null;
  beforeEntityLoad?: (system: EntitySystem) => void;
}
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
async function resource(url: string) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error('找不到 ' + url + '，请运行 npm run build:scenario');
  return response;
}

export function mountEditor(root: HTMLElement, host: Host, file: File, source: string,
  preview: (scene: Scene) => void, wasm: Parameters<typeof pack>[3]) {
  root.innerHTML = `<details><summary>练习场景 · 录制与导出</summary>
    <div class="sc-row"><button data-k3>载入 K3 五关</button><button data-import>导入配置</button><input type="file" accept=".json" hidden></div>
    <div class="sc-row"><select data-saved></select><button data-new>新建</button><button data-remove>移除</button></div>
    <input data-title placeholder="入口标题"><input data-hint placeholder="练习提示">
    <div class="sc-row"><button data-spawn>用当前位置</button><button data-box>定第一角</button><button data-clear>清选区</button></div>
    <div class="sc-row"><button data-record>录制轨迹和事件</button><button data-analyze>分析选区 / G</button></div>
    <select data-options><option>可先按 G 关联实体或录制路线</option></select>
    <div class="sc-row"><button data-add>追加入口</button><button data-report>下载分析</button></div>
    <label>提前推进（秒）<input data-lead type="number" min="0" max="300" step="0.5" value="0"></label>
    <textarea rows="4" spellcheck="false" aria-label="入口动作 JSON"></textarea>
    <div class="sc-row"><button data-save>保存入口</button><button data-preview>预览 / 重练</button></div>
    <div class="sc-row"><button data-json>下载配置</button><button data-html>导出离线 HTML</button></div>
    <p>预览重开当前地图。导出所有已保存入口，共用完整地图，移除音频。换图前请下载配置。</p>
    <output></output></details>`;
  const el = <T extends HTMLElement = HTMLElement>(key: string) => root.querySelector<T>('[data-' + key + ']')!;
  const title = el<HTMLInputElement>('title'), hint = el<HTMLInputElement>('hint');
  const saved = el<HTMLSelectElement>('saved'), options = el<HTMLSelectElement>('options');
  const note = root.querySelector('output')!, steps = root.querySelector('textarea')!;
  const importer = root.querySelector<HTMLInputElement>('input[type=file]')!;
  const overlay = new Group();
  let index: ReturnType<typeof buildSelection> | undefined;
  let report: ReturnType<ReturnType<typeof buildSelection>['select']> | undefined;
  let scenes: Scene[] = [], boxes: Box[] = [], selected = '', corner: Point | undefined;
  let capture = new Recording(), timer = 0, disposed = false;
  let hash: Promise<string> | undefined;
  const digest = () => hash ??= file.arrayBuffer().then(fingerprint);
  const position = () => {
    const { x, y, z, yaw, pitch } = host.getFullState();
    return { spawn: [x, y, z] as Point, yaw, pitch };
  };
  let pose = position();
  function draw() {
    for (const child of [...overlay.children]) {
      child.removeFromParent();
      (child as Box3Helper).dispose();
    }
    overlay.removeFromParent();
    if (disposed || !root.querySelector('details')?.open) return;
    for (const [lo, hi] of boxes) overlay.add(new Box3Helper(new Box3(new Vector3(...lo), new Vector3(...hi)), 0x51e6bb));
    (host.getSceneRoot() as Object3D | null)?.add(overlay);
  }
  root.querySelector('details')!.ontoggle = draw;
  const status = (s: string) => { note.textContent = s; };
  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = 0;
    host.beforeEntityLoad = undefined;
    capture.detach();
    el('record').textContent = '录制轨迹和事件';
    draw();
  }
  function resetArea() {
    corner = undefined;
    el('box').textContent = '定第一角';
    report = undefined;
    options.replaceChildren(new Option('分析后选择入口动作'));
    draw();
  }
  function edit(scene?: Scene) {
    stop();
    selected = scene?.id ?? '';
    saved.replaceChildren(new Option('未保存的新入口', ''), ...scenes.map(s => new Option(s.title, s.id)));
    saved.value = selected;
    title.value = scene?.title ?? '';
    hint.value = scene?.hint ?? '';
    pose = scene ? { spawn: scene.spawn, yaw: scene.yaw, pitch: scene.pitch } : position();
    el<HTMLInputElement>('lead').value = String(scene?.leadIn ?? 0);
    steps.value = JSON.stringify(scene?.steps ?? [], null, 2);
    boxes = [...(scene?.boxes ?? [])];
    capture = new Recording();
    resetArea();
    status('落点 ' + pose.spawn.map(Math.round).join(' / ') + '　选区 ' + boxes.length);
  }
  function collection(items: Scene[], fingerprint: string): Collection {
    return parseCollection(JSON.stringify({ version: 1, map: file.name, fingerprint, scenes: items }));
  }
  function draft() {
    const scene = { ...pose, id: selected || crypto.randomUUID(), title: title.value.trim() || '练习 ' + (scenes.length + 1),
      waits: scenes.find(s => s.id === selected)?.waits,
      leadIn: el<HTMLInputElement>('lead').valueAsNumber, hint: hint.value, boxes, steps: JSON.parse(steps.value) };
    return collection([scene], '0'.repeat(64)).scenes[0];
  }
  function save() {
    stop();
    const s = draft();
    if (selected) scenes = scenes.map(item => item.id === selected ? s : item);
    else scenes.push(s);
    selected = s.id;
    title.value = s.title;
    saved.replaceChildren(new Option('未保存的新入口', ''), ...scenes.map(item => new Option(item.title, item.id)));
    saved.value = selected;
    status('已保存 ' + scenes.length + ' 个入口');
  }
  function analyze() {
    stop();
    const picked = host.lastChainRoot;
    const focus = picked == null ? undefined : host.scenarioSystem?.getEntity(picked)?.templateSource ?? picked;
    if (!boxes.length && focus === undefined) boxes.push(extent(pose.spawn, pose.spawn, 128));
    index ??= buildSelection(source);
    report = index.select(boxes, capture.events, focus);
    options.replaceChildren(...report.candidates.map(c => new Option(c.evidence + ' · ' + c.label)));
    status('选中 ' + report.seeds.length + '　关联 ' + report.dependencies.length + '　动态或未解 ' + report.unresolved.length +
      '　候选 ' + report.candidates.length + '　事件 ' + capture.events.length + (capture.dropped ? '　超限未录 ' + capture.dropped : ''));
    draw();
    return report;
  }
  function record() {
    if (timer) return analyze();
    if (!host.scenarioSystem) throw new Error('当前地图没有实体系统');
    capture = new Recording();
    capture.attach(host.scenarioSystem);
    host.beforeEntityLoad = sys => capture.attach(sys);
    pose = position();
    let last = pose.spawn;
    boxes.push(extent(last, last, 96));
    timer = window.setInterval(() => {
      const next = position().spawn;
      const dist = Math.hypot(...next.map((v, i) => v - last[i]));
      if (dist < 96) return;
      boxes.push(extent(dist > 768 ? next : last, next, 96));
      last = next;
    }, 160);
    el('record').textContent = '停止并分析';
    status('已取起点。现在可走路线、按机关或预览入口，停止后选择启动动作。');
  }
  async function load(json: string) {
    const data = parseCollection(json, await digest());
    if (disposed) return;
    scenes = data.scenes;
    edit(scenes[0]);
  }
  async function preset() {
    if (await digest() !== k3Fingerprint) throw new Error('当前 BSP 与五关预设版本不符');
    if (disposed) return;
    scenes = practiceRoutes();
    edit(scenes[0]);
  }
  const config = async () => collection(scenes, await digest());
  async function html() {
    const data = await config();
    status('正在压缩地图和播放器…');
    const [template, vmts, mtz] = await Promise.all([
      resource('./scenario-player.html').then(r => r.text()), resource('./vmts.json').then(r => r.text()),
      resource('./textures.mtz').then(r => r.arrayBuffer()),
    ]);
    return pack(template, file, data, wasm, vmts, new Uint8Array(mtz));
  }
  function run(fn: () => unknown) {
    return async () => {
      try { await fn(); } catch (err) { status(String(err)); }
    };
  }
  const actions: Record<string, () => unknown> = {
    k3: preset, import: () => importer.click(), new: () => edit(),
    remove: () => { scenes = scenes.filter(s => s.id !== selected); edit(scenes[0]); },
    spawn: () => { pose = position(); status('落点 ' + pose.spawn.map(Math.round).join(' / ')); },
    box: () => {
      if (!corner) { corner = position().spawn; el('box').textContent = '定第二角'; status('移到另一角后再点一次'); }
      else { boxes.push(extent(corner, position().spawn)); resetArea(); status('选区 ' + boxes.length); }
    },
    clear: () => { stop(); boxes = []; resetArea(); status('选区已清除'); },
    record, analyze, save,
    add: () => {
      const step = report?.candidates[options.selectedIndex]?.step;
      if (!step) throw new Error('请先选择有证据的候选入口');
      steps.value = JSON.stringify([...JSON.parse(steps.value), step], null, 2);
    },
    report: () => download(new Blob([JSON.stringify({ ...analyze(), events: capture.events, dropped: capture.dropped, boxes })]), 'events.json'),
    preview: () => { preview(draft()); status('已从原图重开预览'); },
    json: async () => download(new Blob([JSON.stringify(await config(), null, 2)]), 'practice.json'),
    html: async () => {
      const btn = el<HTMLButtonElement>('html');
      btn.disabled = true;
      try {
        const blob = await html();
        if (!disposed) { download(blob, file.name.replace(/\.bsp$/i, '') + '-practice.html'); status('已导出 ' + (blob.size / 1e6).toFixed(1) + ' MB'); }
      } finally { btn.disabled = false; }
    },
  };
  for (const [key, action] of Object.entries(actions)) el(key).onclick = run(action);
  saved.onchange = () => edit(scenes.find(s => s.id === saved.value));
  importer.onchange = run(async () => {
    const input = importer.files?.[0];
    importer.value = '';
    if (input) await load(await input.text());
  });
  edit();
  const api = { config, load, preset, html, analyze, record, stop, save, preview: actions.preview, events: () => capture.events };
  Object.assign(globalThis, { __wsScenes: api });
  return () => {
    disposed = true;
    stop();
    draw();
    root.replaceChildren();
    Reflect.deleteProperty(globalThis, '__wsScenes');
  };
}
