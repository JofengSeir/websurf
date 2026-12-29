import { dispatchReplayImport } from '../../../../src/replay/worker-handler.js';

self.onmessage = (event: MessageEvent<unknown>) => {
  dispatchReplayImport(event.data);
};
