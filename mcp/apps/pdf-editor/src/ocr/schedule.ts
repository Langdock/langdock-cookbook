/**
 * Runs pages through `run` with bounded concurrency until a deadline. When the deadline passes, no new page is
 * started, pages still in flight are abandoned (their signal is aborted so a real engine can kill its worker) and
 * every page without a result is reported in `notProcessed`, so the caller can return what is finished.
 */
export type ScheduleResult<T> = {
  done: Map<number, T>;
  /** Pages whose `run` rejected for a reason other than the deadline. */
  failed: Map<number, Error>;
  /** Pages that were not finished when the deadline passed, in ascending order. */
  notProcessed: number[];
};

export async function runPages<T>(
  pages: number[],
  opts: {
    concurrency: number;
    deadlineAt: number;
    run: (page: number, ctx: { signal: AbortSignal }) => Promise<T>;
    now?: () => number;
  },
): Promise<ScheduleResult<T>> {
  const now = opts.now ?? Date.now;
  const done = new Map<number, T>();
  const failed = new Map<number, Error>();
  const abort = new AbortController();
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    const wait = Math.max(0, opts.deadlineAt - now());
    timer = setTimeout(() => {
      expired = true;
      abort.abort();
      resolve("deadline");
    }, wait);
  });

  const queue = pages.slice();
  const lane = async () => {
    for (;;) {
      if (expired || now() >= opts.deadlineAt) return;
      const page = queue.shift();
      if (page === undefined) return;
      const attempt = opts.run(page, { signal: abort.signal });
      attempt.catch(() => {}); // an abandoned attempt must not become an unhandled rejection
      try {
        const outcome = await Promise.race([attempt, deadline]);
        if (outcome === "deadline") {
          queue.unshift(page);
          return;
        }
        done.set(page, outcome);
      } catch (err) {
        if (expired) {
          queue.unshift(page);
          return;
        }
        failed.set(page, err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, pages.length)) }, lane));
  } finally {
    if (timer) clearTimeout(timer);
  }
  const notProcessed = pages.filter((p) => !done.has(p) && !failed.has(p)).sort((a, b) => a - b);
  return { done, failed, notProcessed };
}
