import { handleReplayImport } from '../../../../src/replay/worker-handler.js';

self.onmessage = (event: MessageEvent) => {
  if (event.data?.type === 'import') void handleReplayImport(event.data);
};
