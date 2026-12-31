import { type Backend, BackendError } from './types.js';

/** A platform that is not connected. The catalogue hides it; if something still asks, the answer is "later", never a made-up success. */
export function createOffBackend(name: string): Backend {
  const no = async (): Promise<never> => { throw new BackendError(503, 'not_connected', `${name} is not connected`); };
  return {
    name, mode: 'off', put: no, get: no, suspend: no, resume: no, delete: no, usageNow: no, export: no, exportStatus: no, usage: no, restart: no, patchEnv: no, logs: no,
    builds: no, rebuild: no, setAutoUpdate: no, setSshKey: no, buildLog: no, games: no, images: no, capacity: no,
  };
}
