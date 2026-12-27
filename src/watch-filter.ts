import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isBlocklistedCopyPath } from "./fs-sync";

/**
 * Whether `path`, in the layer at `src`, is a link that leads to `workspace`
 * or back to one of the folders it lies in. One that cannot be read is not.
 */
function isLinkCycle(src: string, workspace: string, path: string): boolean {
  try {
    if (path === src || !lstatSync(path).isSymbolicLink()) return false;
    const real = realpathSync.native(path);
    if (real === workspace) return true;
    let folder = path;
    do {
      folder = dirname(folder);
      if (realpathSync.native(folder) === real) return true;
    } while (folder !== src && folder !== dirname(folder));
    return false;
  } catch {
    return false;
  }
}

/**
 * Tells the paths of `layerPath` its watcher skips, the ones
 * `materializeLayers` leaves out of the copy: a blocklisted path, the
 * workspace itself, and a link cycle, which would be watched without end.
 */
export function createWatchFilter(
  layerPath: string,
  workspaceDir: string,
): (path: string) => boolean {
  const src = resolve(layerPath);
  const real = realpathSync.native(src);
  const workspace = realpathSync.native(workspaceDir);
  return (path) => {
    const watched = resolve(path);
    return (
      isBlocklistedCopyPath(src, watched) ||
      join(real, relative(src, watched)) === workspace ||
      isLinkCycle(src, workspace, watched)
    );
  };
}
