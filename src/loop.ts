/** Runs `work` again and again with a pause in between, never twice at once. Errors are reported and do not end the loop. */
export function startLoop(work: () => Promise<unknown>, pauseMs: number, onError: (e: unknown) => void): { stop(): Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const pass = async () => {
    try { await work(); } catch (e) { onError(e); }
    if (!stopped) timer = setTimeout(() => { running = pass(); }, pauseMs);
  };
  running = pass();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
