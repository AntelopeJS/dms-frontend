/** The heap the Nuxt servers, builds and type checks get unless the caller sets its own. */
export const HEAP_OPTION = "--max-old-space-size=4096";

/**
 * The `NODE_OPTIONS` a dev server or a build runs with: the caller's own options, so a caller's `--require` preload
 * reaches the server, and the default heap unless they set a heap size.
 */
export function serverNodeOptions(inherited: string | undefined): string {
  const own = inherited?.trim();
  if (!own) return HEAP_OPTION;
  return workspaceNodeOptions(own) ? own : `${HEAP_OPTION} ${own}`;
}

const HEAP_SIZE_OPTION =
  /^--max[-_](?:old[-_]space[-_]size(?:[-_]percentage)?|heap[-_]size)=\d+$/;

/**
 * The `NODE_OPTIONS` a source runner's workspace tools run with: the caller's heap size options alone, so `vue-tsc`
 * and the builds get the heap the caller asked for and none of the caller's preloads or loaders.
 */
export function workspaceNodeOptions(
  inherited: string | undefined,
): string | undefined {
  const kept = (inherited ?? "")
    .split(/\s+/)
    .filter((option) => HEAP_SIZE_OPTION.test(option));
  return kept.length > 0 ? kept.join(" ") : undefined;
}
