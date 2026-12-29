export const EXIT = { ok: 0, changed: 1, tool: 2 };
const RUNS = { ci: 200, full: 2000 };

/** A visit failed for a reason outside the rules: a timeout or a closed socket. */
export class HarnessError extends Error {}

/**
 * @param {string[]} args
 * @param {number} defaultSeed
 */
export function parseArgs(args, defaultSeed) {
  let seed = defaultSeed;
  let runs = RUNS.ci;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1] ?? "";
    if (arg === "--full") runs = RUNS.full;
    else if (arg === "--seed" && /^\d+$/.test(next)) {
      seed = Number(next);
      index += 1;
    } else return undefined;
  }
  return { seed, runs };
}
