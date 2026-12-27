import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError } from "@antelopejs/core/cli";
import ignore from "ignore";
import {
  layerCopyIgnore,
  PNPM_LIFECYCLE_SCRIPTS,
  TYPES_MARKER,
  TYPES_RUN_DIRECTORY,
} from "./config";
import { isText } from "./internal/guards";
import { isPlainObject } from "./internal/plain-object";

/**
 * Strip the Windows extended-length path prefix (`\\?\`). Node's `cpSync`
 * hands the filter callback the source of top-level entries in this device
 * form (e.g. `\\?\C:\...\tsconfig.json`). Since `src` carries no such
 * prefix, `relative()` cannot relativize the two and returns the full
 * absolute path instead of a layer-relative one — so the blocklist match
 * silently misses the module's root `tsconfig.json` and copies it. POSIX never
 * sees this prefix.
 */
export function stripExtendedLengthPrefix(p: string): string {
  return p.replace(/^\\\\\?\\/, "");
}

/**
 * Rewrite a native path onto POSIX separators.
 *
 * For the places where a path stops being something Node opens and becomes
 * text instead: a module specifier, a glob pattern, a CSS `@source` directive.
 * All three read a backslash as an escape character rather than a separator,
 * so a native Windows path inlined into them is silently mangled.
 *
 * A backslash is a legal character in a POSIX filename, so the rewrite is
 * conditioned on the platform separator rather than applied blindly — the same
 * rule as Vite's `normalizePath`, which the generated Vite configs use and
 * which the CLI cannot import (`vite` is a development dependency here, not a
 * runtime one).
 *
 * @param path The path to rewrite
 * @param separator The platform separator, overridable so the Windows
 * behaviour stays testable from a POSIX host
 * @returns The path with POSIX separators
 */
export function toPosixPath(path: string, separator: string = sep): string {
  return separator === "/" ? path : path.split(separator).join("/");
}

/**
 * True when `srcPath` (an absolute path under `src`) matches any
 * gitignore-style pattern in `LAYER_COPY_BLOCKLIST`, is a directory
 * `prepare-types` wrote, which a run can replace at any time, or lies in one a
 * run is filling or removing. Used by both
 * `copyLayerSource` and the dev watcher (via chokidar's `ignored`) to
 * guarantee a single source of truth. A path outside `src` is never
 * blocklisted; one inside it under a folder named like `..b` is checked.
 *
 * `ignore` expects POSIX separators, while `relative()` yields `\` on Windows.
 */
export function isBlocklistedCopyPath(src: string, srcPath: string): boolean {
  const rel = relative(
    resolve(stripExtendedLengthPrefix(src)),
    resolve(stripExtendedLengthPrefix(srcPath)),
  );
  if (!rel || rel.split(sep)[0] === ".." || isAbsolute(rel)) return false;
  const path = toPosixPath(rel);
  return (
    layerCopyIgnore.ignores(path) ||
    TYPES_RUN_DIRECTORY.test(path) ||
    existsSync(join(srcPath, TYPES_MARKER))
  );
}

/** The fields of a module's `package.json` whose packages pnpm installs. */
export const INSTALLED_DEPENDENCY_FIELDS = [
  "dependencies",
  "optionalDependencies",
] as const;

/**
 * A module's `package.json` as its copy in the workspace holds it: without
 * its development dependencies and the lifecycle scripts pnpm would run, and
 * with each `workspace:` dependency turned into a `link:` to the package the
 * module's source folder resolves, which the generated workspace does not
 * hold.
 *
 * @param raw The module's `package.json`
 * @param sourceRoot The module's source folder
 * @throws CliError naming a `workspace:` dependency the source folder does
 * not resolve
 */
export function sanitizedPackageContent(
  raw: string,
  sourceRoot: string,
): string {
  const pkg: unknown = JSON.parse(raw);
  if (isPlainObject(pkg)) {
    delete pkg.devDependencies;
    if (isPlainObject(pkg.scripts)) {
      for (const name of PNPM_LIFECYCLE_SCRIPTS) {
        delete pkg.scripts[name];
      }
    }
    for (const field of INSTALLED_DEPENDENCY_FIELDS) {
      const dependencies = pkg[field];
      if (!isPlainObject(dependencies)) continue;
      for (const [name, spec] of Object.entries(dependencies)) {
        if (!isText(spec) || !spec.startsWith("workspace:")) continue;
        const folder = resolveSourcePackage(name, spec, sourceRoot);
        dependencies[name] = `link:${toPosixPath(folder)}`;
      }
    }
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/**
 * The real folder of the package `name` in the first of the `node_modules`
 * folders Node looks it up in from the module's source folder. The source
 * folder is read through its real path: an installed module is a link into
 * pnpm's store, where its dependencies sit beside it. The folders are read
 * on each call, so a package that moved since an earlier call in this process
 * is found where it is now, and a package whose `exports` leave out
 * `./package.json` is found too.
 */
function resolveSourcePackage(
  name: string,
  spec: string,
  sourceRoot: string,
): string {
  const source = realpathSync.native(sourceRoot);
  const lookup =
    createRequire(join(source, "package.json")).resolve.paths(name) ?? [];
  const folder = lookup
    .map((dir) => join(dir, name))
    .find((dir) => existsSync(join(dir, "package.json")));
  if (folder) return realpathSync.native(folder);
  throw new CliError({
    title: `The module at ${source} depends on ${name}@${spec}, which its folder does not resolve`,
    reason: `The generated workspace holds no package ${name}, so the module's copy links the ${name} found in the node_modules folders Node looks it up in from the module's folder, and none holds it.`,
    fixes: [`Install the dependencies of ${source}, ${name} included`],
  });
}

/**
 * The public specifier a module's `dms.frontend.build.ts` imports its helper
 * from, and the module root's path to the file that answers it.
 */
const BUILD_HELPER_IMPORT = /(["'])#dms\/frontend-build\1/g;
const BUILD_HELPER_FROM_MODULE_ROOT = "../../frontend-build.ts";

/**
 * A module's `dms.frontend.build.ts` as the workspace holds it. The file runs
 * while Vite loads `vite.config.ts`, which Vite 8 bundles without reading the
 * workspace's tsconfig `paths` (Vite 7 did), so the `#dms/frontend-build`
 * alias the file imports would stay unresolved. The copy imports the
 * workspace's file by its path instead, from the module root
 * (`frontend-modules/<module>/`); the source keeps the public specifier.
 */
export function sanitizedBuildDeclaration(raw: string): string {
  return raw.replace(
    BUILD_HELPER_IMPORT,
    (_, quote: string) => `${quote}${BUILD_HELPER_FROM_MODULE_ROOT}${quote}`,
  );
}

/**
 * True when `srcPath` and `destPath` both exist as files holding
 * byte-identical content. Lets callers skip rewrites that would only
 * churn the destination's mtime: a no-op rewrite of a module entry, an email
 * template, or any watched module file otherwise forces a full Vite rebuild.
 */
export function filesIdentical(srcPath: string, destPath: string): boolean {
  if (!existsSync(destPath)) return false;
  try {
    const a = statSync(srcPath);
    const b = statSync(destPath);
    if (!a.isFile() || !b.isFile()) return false;
    if (a.size !== b.size) return false;
    return readFileSync(srcPath).equals(readFileSync(destPath));
  } catch {
    return false;
  }
}

/**
 * In-memory analogue of `applyFile`: write `content` to `destPath` atomically
 * and only when it differs from what is already there. Used when the
 * destination is a *transformed* copy of the source (e.g. a stripped
 * package.json) — `applyFile` would always copy in that case because the
 * on-disk dest is never byte-identical to the untransformed source, defeating
 * the content-gate for that file.
 *
 * An unreadable destination falls through to an overwrite.
 *
 * @returns Whether it wrote the file
 */
export function applyContent(content: string, destPath: string): boolean {
  const buf = Buffer.from(content);
  if (existsSync(destPath)) {
    try {
      if (readFileSync(destPath).equals(buf)) return false;
    } catch {}
  }
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.ajs-dms-tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, destPath);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
  return true;
}

/**
 * Copy `srcPath` -> `destPath` atomically and only when the bytes differ.
 * Writes to a temp sibling then `rename`s into place, so a reader (e.g.
 * unimport's export scanner during `regenerateImports`) never observes a
 * half-written file — the root of the `ENOENT ... scanExports` crashes.
 *
 * @returns Whether it copied the file
 */
export function applyFile(srcPath: string, destPath: string): boolean {
  if (filesIdentical(srcPath, destPath)) return false;
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.ajs-dms-tmp-${process.pid}-${Date.now()}`;
  try {
    cpSync(srcPath, tmp, { force: true, dereference: true });
    renameSync(tmp, destPath);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
  return true;
}

/**
 * Remove what stands in the way of the file `target` under `root`: a file
 * where one of its directories goes, or a directory where it goes itself.
 * Either one would make the copy fail.
 */
export function clearWayTo(root: string, target: string): boolean {
  let cleared = false;
  for (
    let dir = dirname(target);
    dir.length > root.length;
    dir = dirname(dir)
  ) {
    if (existsSync(dir) && !statSync(dir).isDirectory()) {
      rmSync(dir, { force: true });
      cleared = true;
    }
  }
  if (existsSync(target) && statSync(target).isDirectory()) {
    rmSync(target, { recursive: true, force: true });
    cleared = true;
  }
  return cleared;
}

/** Remove every file under `dir` that `keep` does not list, then the directories left empty. */
function pruneFiles(
  dir: string,
  keep: ReadonlySet<string>,
  root: string = dir,
): boolean {
  let pruned = false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (!entry.isDirectory()) {
      if (keep.has(relative(root, path))) continue;
      rmSync(path, { force: true });
      pruned = true;
      continue;
    }
    pruned = pruneFiles(path, keep, root) || pruned;
    if (readdirSync(path).length === 0) {
      rmSync(path, { recursive: true, force: true });
      pruned = true;
    }
  }
  return pruned;
}

/**
 * Make `dest` hold exactly `files`, a map from paths relative to it to the
 * file each one copies: every copy content-gated and atomic (see `applyFile`),
 * then the files no entry lists removed, last, with the directories they
 * leave empty. What stands in the way of a copy, like a file left where a
 * directory now goes, is removed first.
 *
 * @returns Whether anything under `dest` changed
 */
export function mirrorFiles(
  files: ReadonlyMap<string, string>,
  dest: string,
): boolean {
  let changed = false;
  for (const [file, source] of files) {
    const target = join(dest, file);
    changed = clearWayTo(dest, target) || changed;
    changed = applyFile(source, target) || changed;
  }
  if (!existsSync(dest)) return changed;
  return pruneFiles(dest, new Set(files.keys())) || changed;
}

function loadGitignore(layerPath: string): ReturnType<typeof ignore> {
  const ig = ignore();
  const gitignorePath = join(layerPath, ".gitignore");
  if (existsSync(gitignorePath)) {
    ig.add(readFileSync(gitignorePath, "utf-8"));
  }
  return ig;
}

export function collectFiles(dir: string, baseDir: string = dir): string[] {
  const files: string[] = [];
  if (!existsSync(dir)) return files;

  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relPath = relative(baseDir, fullPath);
    if (entry.isDirectory()) {
      files.push(...collectFiles(fullPath, baseDir));
    } else {
      files.push(relPath);
    }
  }
  return files;
}

/**
 * Content-gated, atomic upserts come first: unchanged files keep their
 * mtime, so an incremental re-sync does not churn the whole tree (and trip a
 * full Vite rebuild) when only a few files changed.
 *
 * Deletions come last, mirroring the watcher's apply order.
 */
export function syncDirectories(src: string, dest: string): void {
  const ig = loadGitignore(src);
  const srcFiles = collectFiles(src).filter((f: string) => !ig.ignores(f));
  const destFiles = collectFiles(dest);

  for (const file of srcFiles) {
    applyFile(join(src, file), join(dest, file));
  }

  for (const file of destFiles) {
    if (ig.ignores(file)) continue;
    if (!srcFiles.includes(file)) {
      rmSync(join(dest, file), { force: true });
    }
  }

  cleanEmptyDirs(dest);
}

function cleanEmptyDirs(dir: string): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return;

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) cleanEmptyDirs(full);
  }

  if (readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true, force: true });
  }
}
