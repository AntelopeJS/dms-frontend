/**
 * Quiet time after the last watcher event, of any layer, before the pass that
 * applies them all.
 */
const WATCH_DEBOUNCE_MS = 80;

/**
 * How late the end of a quiet period may come before the event loop counts as
 * blocked during it (see `createPassScheduler`).
 */
const STALL_TOLERANCE_MS = 20;

/** The longest a pass waits for quiet: a file written without a pause must not hold back every edit. */
const MAX_QUIET_WAIT_MS = 1_000;

/**
 * Least time between a pass that regenerated a derived output and the next
 * pass. It must stay above the 50 ms during which Vite's file watcher
 * (chokidar, without FSEvents, so on Linux) drops a second change to the same
 * file: two regenerations closer than that would leave the dev server on the
 * first one.
 */
const DERIVED_REFRESH_GAP_MS = 100;

/**
 * Runs `pass` once the watchers have been quiet for `WATCH_DEBOUNCE_MS`, or
 * `MAX_QUIET_WAIT_MS` after the first event they did not leave quiet, and
 * never within `DERIVED_REFRESH_GAP_MS` of a pass that regenerated a derived
 * output. One pass for every layer, rather than one per layer, is what makes
 * the changes of several layers saved together one regeneration.
 *
 * A wait that ends more than `STALL_TOLERANCE_MS` late was not quiet: the
 * event loop was blocked, and the events of the same save can still be queued
 * behind the timer, such as a file in a new directory, which the watcher
 * reports only after reading that directory. The pass then waits one more
 * quiet period, so they join it.
 */
export function createPassScheduler(pass: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRegeneration = Number.NEGATIVE_INFINITY;
  let firstEvent: number | undefined;

  const flush = (): void => {
    timer = null;
    firstEvent = undefined;
    if (pass()) lastRegeneration = Date.now();
  };

  const wait = (delayMs: number, isRetry: boolean): void => {
    const due = Date.now() + delayMs;
    timer = setTimeout(() => {
      if (isRetry || Date.now() - due <= STALL_TOLERANCE_MS) flush();
      else wait(WATCH_DEBOUNCE_MS, true);
    }, delayMs);
  };

  return {
    arm: (): void => {
      if (timer) clearTimeout(timer);
      const now = Date.now();
      firstEvent ??= now;
      const gap = lastRegeneration + DERIVED_REFRESH_GAP_MS - now;
      const left = firstEvent + MAX_QUIET_WAIT_MS - now;
      wait(Math.max(0, gap, Math.min(WATCH_DEBOUNCE_MS, left)), false);
    },
    flushNow: (): void => {
      if (!timer) return;
      clearTimeout(timer);
      flush();
    },
  };
}
