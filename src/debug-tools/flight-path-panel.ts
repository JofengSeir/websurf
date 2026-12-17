/** debug 端飞行轨迹与物理路径录制面板控件绑定（不进入 game / viewer 产物）。 */

export interface FlightPathPanelDom {
  flightRecBtn: HTMLButtonElement | null;
  flightPlayBtn: HTMLButtonElement | null;
  flightStopBtn: HTMLButtonElement | null;
  flightClearBtn: HTMLButtonElement | null;
  flightExportBtn: HTMLButtonElement | null;
  flightImportBtn: HTMLButtonElement | null;
  flightImportInput: HTMLInputElement | null;
  flightSpeedSel: HTMLSelectElement | null;
  flightLoopChk: HTMLInputElement | null;
  flightVisualVisibleChk: HTMLInputElement | null;
  flightPreviewScrub: HTMLInputElement | null;
  pathToggleBtn: HTMLButtonElement | null;
  pathClearBtn: HTMLButtonElement | null;
  pathRenderVisibleChk: HTMLInputElement | null;
  pathTickVisibleChk: HTMLInputElement | null;
  pathDeviVisibleChk: HTMLInputElement | null;
  pathDotsVisibleChk: HTMLInputElement | null;
  pathGhostVisibleChk: HTMLInputElement | null;
  pathGhostStartBtn: HTMLButtonElement | null;
  pathGhostEndBtn: HTMLButtonElement | null;
  pathGhostPrevTickBtn: HTMLButtonElement | null;
  pathGhostNextTickBtn: HTMLButtonElement | null;
  pathGhostPrevFrameBtn: HTMLButtonElement | null;
  pathGhostNextFrameBtn: HTMLButtonElement | null;
  pathGhostPlayBtn: HTMLButtonElement | null;
  pathGhostScrub: HTMLInputElement | null;
  pathGhostSpeedSel: HTMLSelectElement | null;
  pathGhostLoopChk: HTMLInputElement | null;
  pathGhostSetABtn: HTMLButtonElement | null;
  pathGhostSetBBtn: HTMLButtonElement | null;
  pathGhostClearRangeBtn: HTMLButtonElement | null;
  pathExportJsonBtn: HTMLButtonElement | null;
  pathExportCsvBtn: HTMLButtonElement | null;
}

export interface FlightPathRendererLike {
  isFlightRecording(): boolean;
  startFlightRecording(): void;
  stopFlightRecording(): void;
  getFlightPlayback(): { paused: boolean } | null;
  pauseFlight(): void;
  resumeFlight(): void;
  playFlight(opts: { speed: number; loop: boolean }): void;
  stopFlightPlayback(): void;
  clearFlightPath(): void;
  getFlightStatus(): { count: number };
  exportFlightJson(meta: Record<string, unknown>): string;
  loadFlightJson(text: string): unknown;
  setFlightSpeed(speed: number): void;
  setFlightLoop(loop: boolean): void;
  setFlightVisualVisible(visible: boolean): void;
  setFlightPreviewRatio(ratio: number): void;
  isPathRecording(): boolean;
  startPathRecording(): void;
  stopPathRecording(): void;
  clearPath(): void;
  setPathRenderVisible(visible: boolean): void;
  setPathTickVisible(visible: boolean): void;
  setPathDeviVisible(visible: boolean): void;
  setPathDotsVisible(visible: boolean): void;
  setPathGhostVisible(visible: boolean): void;
  seekPathGhostEdge(edge: 'start' | 'end'): void;
  stepPathGhost(kind: 'tick' | 'render', dir: -1 | 1): void;
  togglePathGhostPlay(): void;
  setPathGhostElapsedMs(ms: number): void;
  setPathGhostSpeed(speed: number): void;
  setPathGhostLoop(loop: boolean): void;
  setPathGhostRangeA(): void;
  setPathGhostRangeB(): void;
  clearPathGhostRange(): void;
  exportPathJson(meta: Record<string, unknown>): string;
  exportPathCsv(): string;
}

export interface FlightPathPanelDeps {
  getRenderer: () => FlightPathRendererLike | null;
  getMapName: () => string;
  setError: (msg: string) => void;
  updateFlightStatus: () => void;
  updatePathCounts: () => void;
  updatePathGhostTimeline: () => void;
}

/** 以隐藏 anchor + Blob URL 触发浏览器下载。 */
export function downloadText(filename: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 文件名时间戳：YYYYMMDD-HHMMSS。 */
export function pathStamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/** 绑定飞行轨迹与物理路径录制/回放/导出控件。 */
export function bindFlightAndPathPanel(dom: FlightPathPanelDom, deps: FlightPathPanelDeps): void {
  dom.flightRecBtn?.addEventListener('click', () => {
    const renderer = deps.getRenderer();
    if (!renderer) return;
    if (renderer.isFlightRecording()) renderer.stopFlightRecording();
    else renderer.startFlightRecording();
    deps.updateFlightStatus();
  });

  dom.flightPlayBtn?.addEventListener('click', () => {
    const renderer = deps.getRenderer();
    if (!renderer) return;
    const pb = renderer.getFlightPlayback();
    if (pb && !pb.paused) renderer.pauseFlight();
    else if (pb) renderer.resumeFlight();
    else {
      renderer.playFlight({
        speed: Number(dom.flightSpeedSel?.value ?? '1'),
        loop: dom.flightLoopChk?.checked ?? false,
      });
    }
    deps.updateFlightStatus();
  });

  dom.flightStopBtn?.addEventListener('click', () => {
    deps.getRenderer()?.stopFlightPlayback();
    deps.updateFlightStatus();
  });

  dom.flightClearBtn?.addEventListener('click', () => {
    deps.getRenderer()?.clearFlightPath();
    deps.updateFlightStatus();
  });

  dom.flightExportBtn?.addEventListener('click', () => {
    const renderer = deps.getRenderer();
    if (!renderer) return;
    if (renderer.getFlightStatus().count === 0) return;
    downloadText(`flight-path-${pathStamp()}.json`, renderer.exportFlightJson({ map: deps.getMapName() }), 'application/json');
  });

  dom.flightImportBtn?.addEventListener('click', () => dom.flightImportInput?.click());

  dom.flightImportInput?.addEventListener('change', async () => {
    const file = dom.flightImportInput?.files?.[0];
    const renderer = deps.getRenderer();
    if (!file || !renderer) return;
    try {
      const res = renderer.loadFlightJson(await file.text());
      console.info('[flight] 已载入轨迹', res);
      deps.setError('');
    } catch (err) {
      deps.setError(`飞行轨迹载入失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (dom.flightImportInput) dom.flightImportInput.value = '';
    deps.updateFlightStatus();
  });

  dom.flightSpeedSel?.addEventListener('change', () => {
    deps.getRenderer()?.setFlightSpeed(Number(dom.flightSpeedSel?.value ?? '1'));
    deps.updateFlightStatus();
  });

  dom.flightLoopChk?.addEventListener('change', () => {
    deps.getRenderer()?.setFlightLoop(dom.flightLoopChk?.checked ?? false);
    deps.updateFlightStatus();
  });

  dom.flightVisualVisibleChk?.addEventListener('change', () => {
    deps.getRenderer()?.setFlightVisualVisible(dom.flightVisualVisibleChk?.checked ?? true);
  });

  dom.flightPreviewScrub?.addEventListener('input', () => {
    const v = Number(dom.flightPreviewScrub?.value ?? '1000');
    deps.getRenderer()?.setFlightPreviewRatio(v / 1000);
    deps.updateFlightStatus();
  });

  dom.pathToggleBtn?.addEventListener('click', () => {
    const renderer = deps.getRenderer();
    if (!renderer) return;
    if (renderer.isPathRecording()) {
      renderer.stopPathRecording();
      if (dom.pathToggleBtn) dom.pathToggleBtn.textContent = '开始记录';
    } else {
      renderer.startPathRecording();
      if (dom.pathToggleBtn) dom.pathToggleBtn.textContent = '停止记录';
    }
    deps.updatePathCounts();
  });

  dom.pathClearBtn?.addEventListener('click', () => {
    deps.getRenderer()?.clearPath();
    deps.updatePathCounts();
  });

  dom.pathRenderVisibleChk?.addEventListener('change', () => {
    deps.getRenderer()?.setPathRenderVisible(dom.pathRenderVisibleChk?.checked ?? true);
  });

  dom.pathTickVisibleChk?.addEventListener('change', () => {
    deps.getRenderer()?.setPathTickVisible(dom.pathTickVisibleChk?.checked ?? true);
  });

  dom.pathDeviVisibleChk?.addEventListener('change', () => {
    deps.getRenderer()?.setPathDeviVisible(dom.pathDeviVisibleChk?.checked ?? false);
  });

  dom.pathDotsVisibleChk?.addEventListener('change', () => {
    deps.getRenderer()?.setPathDotsVisible(dom.pathDotsVisibleChk?.checked ?? true);
  });

  dom.pathGhostVisibleChk?.addEventListener('change', () => {
    deps.getRenderer()?.setPathGhostVisible(dom.pathGhostVisibleChk?.checked ?? true);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostStartBtn?.addEventListener('click', () => {
    deps.getRenderer()?.seekPathGhostEdge('start');
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostEndBtn?.addEventListener('click', () => {
    deps.getRenderer()?.seekPathGhostEdge('end');
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostPrevTickBtn?.addEventListener('click', () => {
    deps.getRenderer()?.stepPathGhost('tick', -1);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostNextTickBtn?.addEventListener('click', () => {
    deps.getRenderer()?.stepPathGhost('tick', 1);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostPrevFrameBtn?.addEventListener('click', () => {
    deps.getRenderer()?.stepPathGhost('render', -1);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostNextFrameBtn?.addEventListener('click', () => {
    deps.getRenderer()?.stepPathGhost('render', 1);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostPlayBtn?.addEventListener('click', () => {
    deps.getRenderer()?.togglePathGhostPlay();
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostScrub?.addEventListener('input', () => {
    const v = Number(dom.pathGhostScrub?.value ?? '0');
    deps.getRenderer()?.setPathGhostElapsedMs(v);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostScrub?.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      deps.getRenderer()?.stepPathGhost(e.shiftKey ? 'render' : 'tick', e.deltaY > 0 ? 1 : -1);
      deps.updatePathGhostTimeline();
    },
    { passive: false },
  );

  dom.pathGhostSpeedSel?.addEventListener('change', () => {
    deps.getRenderer()?.setPathGhostSpeed(Number(dom.pathGhostSpeedSel?.value ?? '1'));
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostLoopChk?.addEventListener('change', () => {
    deps.getRenderer()?.setPathGhostLoop(dom.pathGhostLoopChk?.checked ?? true);
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostSetABtn?.addEventListener('click', () => {
    deps.getRenderer()?.setPathGhostRangeA();
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostSetBBtn?.addEventListener('click', () => {
    deps.getRenderer()?.setPathGhostRangeB();
    deps.updatePathGhostTimeline();
  });

  dom.pathGhostClearRangeBtn?.addEventListener('click', () => {
    deps.getRenderer()?.clearPathGhostRange();
    deps.updatePathGhostTimeline();
  });

  dom.pathExportJsonBtn?.addEventListener('click', () => {
    const renderer = deps.getRenderer();
    if (!renderer) return;
    const meta = { source: 'websurf-debug', href: location.href, recordedAt: new Date().toISOString() };
    downloadText(`phys-path-${pathStamp()}.json`, renderer.exportPathJson(meta), 'application/json');
  });

  dom.pathExportCsvBtn?.addEventListener('click', () => {
    const renderer = deps.getRenderer();
    if (!renderer) return;
    downloadText(`phys-path-${pathStamp()}.csv`, renderer.exportPathCsv(), 'text/csv');
  });
}
