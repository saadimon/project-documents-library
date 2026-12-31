/**
 * A loop that runs one step of background work at a time: straight on while there is a
 * backlog, every few seconds when idle, and backing off up to five minutes while a step
 * throws (a model server that is down or misconfigured). Semantic indexing, text
 * extraction and summaries each run one.
 */
export interface Worker {
  /** The latest error, until a step succeeds again: shown in Admin → System. */
  lastError: { message: string; at: string } | null;
  stop(): void;
}

/** `step` returns whether it did any work; throwing pauses the loop and logs once as `label`. */
export function startWorker(label: string, step: () => Promise<boolean>, idleMs = 3_000): Worker {
  let delay = idleMs;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const worker: Worker = {
    lastError: null,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
  const tick = async () => {
    try {
      const worked = await step();
      if (worker.lastError) console.log(`${label} resumed`);
      worker.lastError = null;
      delay = worked ? 0 : idleMs;
    } catch (err) {
      const message = (err as Error).message;
      if (!worker.lastError) console.warn(`${label} paused: ${message}`);
      worker.lastError = { message, at: new Date().toISOString() };
      delay = Math.min(Math.max(delay * 2, 15_000), 5 * 60_000);
    }
    if (!stopped) timer = setTimeout(tick, delay).unref();
  };
  timer = setTimeout(tick, 1_000).unref();
  return worker;
}

/** fetch only says "fetch failed"; the useful code (ECONNREFUSED, ENOTFOUND…) is nested in its cause. */
export function networkReason(err: unknown): string {
  let e = err as { name?: string; code?: string; cause?: unknown; errors?: unknown[] } | undefined;
  while (e) {
    if (e.code) return e.code;
    if (e.name === "TimeoutError") return "timed out";
    e = (e.errors?.[0] ?? e.cause) as typeof e;
  }
  return (err as Error).message;
}

/** A failure worth retrying later (a server is down or busy), as opposed to a bad file. */
export class TransientError extends Error {}

/** The person stopped the job this work belonged to: not a failure, and nothing to record as one. */
export class StoppedError extends Error {
  constructor() {
    super("Stopped");
  }
}
