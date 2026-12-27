import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError, getProcessUi } from "@antelopejs/core/cli";
import {
  AUTH_ESTABLISH_FILE,
  FRONTEND_BUILD_ENTRY,
  PUBLIC_ENDPOINTS_FILE,
  LAYERS_SUBDIR,
  PROJECT_ROOT_FILE,
  SERVER_OPTIONS_FILE,
  TAILWIND_SOURCE_GLOB,
  TEMPLATE_FILES,
  writeSecretBearingFile,
  writeShareableFile,
} from "./config";
import {
  createFrontendModuleRegistry,
  DERIVED_OUTPUTS,
} from "./derived-outputs";
import { getLayerSafeName, getLayerWorkspacePath } from "./layers";
import { MANIFEST_SECRET_ENV } from "./manifest-secrets";
import { showPath } from "./output";
import {
  BackendProxyDeclaration,
  FrontendModuleValue,
  PublicEndpointDeclaration,
  ResolvedLayer,
} from "./workspace";

import {
  applyContent,
  isBlocklistedCopyPath,
  sanitizedBuildDeclaration,
  sanitizedPackageContent,
  toPosixPath,
} from "./fs-sync";
import { isObjectLike, isText } from "./internal/guards";
import { isPlainObject } from "./internal/plain-object";

/**
 * Get the package root directory (where the package.json and
 * templates/ directory live). Works for both `dist/` (published)
 * and `src/` (via tsx during development).
 */
export function getPackageRoot(): string {
  return resolve(__dirname, "..");
}

function getTemplateDir(): string {
  return join(getPackageRoot(), "templates", "vue");
}

function copyTemplateFile(
  sourceName: string,
  destName: string,
  workspaceDir: string,
): void {
  const src = join(getTemplateDir(), sourceName);
  if (!existsSync(src)) {
    throw new Error(`Template not found: ${src}`);
  }
  const destination = join(workspaceDir, destName);
  mkdirSync(dirname(destination), { recursive: true });
  if (statSync(src).isDirectory()) {
    cpSync(src, destination, { recursive: true });
    return;
  }
  copyFileSync(src, destination);
}

export function copyStaticTemplates(workspaceDir: string): void {
  for (const [sourceName, destName] of TEMPLATE_FILES) {
    copyTemplateFile(sourceName, destName, workspaceDir);
  }
}

/**
 * Write the workspace package.json: start from the template and reference
 * each module via the `workspace:*` protocol. The modules themselves are
 * materialized under `<workspaceDir>/frontend-modules/<safeName>/` (see
 * `materializeLayers`) and declared as workspace packages through
 * `pnpm-workspace.yaml` (`packages: [., frontend-modules/*]`).
 *
 * Why not `file:<path>`: `file:` makes pnpm copy each module into
 * `.pnpm/<pkg>@file+.../node_modules/<pkg>/frontend-modules/...` with its own
 * nested transitive deps. Vue compiler-sfc then compiles .vue files out
 * of that `.pnpm/` snapshot, and its type resolver cannot follow
 * `export * from '../Input.vue'` re-export chains across package
 * boundaries inside `.pnpm/` — the vite-node worker crashes with
 * "IPC connection closed" on any file that uses `defineProps<InputProps>()`
 * or extends an @nuxt/ui props type.
 *
 * With `workspace:*` + a real `frontend-modules/` subdirectory, pnpm hoists
 * every module's transitive deps into `<workspaceDir>/node_modules/` (one
 * cran above each module) and compiler-sfc sees a classic node_modules tree,
 * which is the same topology the old `.components_cache/*` workspace had
 * and which never exhibited this bug.
 */
export function writeWorkspacePackageJson(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const templatePath = join(getTemplateDir(), "package.json");
  const pkg: unknown = JSON.parse(readFileSync(templatePath, "utf-8"));
  if (!isPlainObject(pkg))
    throw new Error(`${templatePath} is not a JSON object`);

  const dependencies = isPlainObject(pkg.dependencies) ? pkg.dependencies : {};
  pkg.dependencies = dependencies;
  for (const layer of layers) {
    if (!layer.packageName) continue;
    dependencies[layer.packageName] = "workspace:*";
  }

  writeFileSync(
    join(workspaceDir, "package.json"),
    `${JSON.stringify(pkg, null, 2)}\n`,
  );
}

/**
 * Materialize every resolved module inside
 * `<workspaceDir>/frontend-modules/<safeName>/`.
 *
 * We deep-copy the layer source (filtered by its .gitignore, so we don't
 * drag `node_modules`, build output, or caches into the workspace). We do NOT
 * symlink, even in dev mode: pnpm follows realpath when resolving workspace
 * packages, so a symlink would install the layer's transitive deps into the
 * source directory's `node_modules/` instead of the workspace root. That
 * breaks the topology we need for compiler-sfc to resolve cross-package
 * `.vue` re-exports.
 *
 * Trade-off: editing layer source files no longer triggers HMR in the live
 * workspace. A file-level watcher that re-syncs on change can be added on
 * top of this if that becomes a pain point — the old `.components_cache`
 * CLI did exactly that.
 *
 * The `frontend-modules/` directory is declared as a workspace package glob in
 * `pnpm-workspace.yaml`, so `pnpm install` treats each entry as a first-class
 * workspace package and hoists its transitive deps into
 * `<workspaceDir>/node_modules/`.
 *
 * @throws CliError naming a module whose package.json has no name
 */
export function materializeLayers(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const unnamed = layers.find((layer) => !layer.packageName);
  if (unnamed)
    throw new CliError({
      title: `No name in the package.json of ${showPath(unnamed.path)}`,
      reason: "The workspace installs each module under its package name.",
      fixes: ["Give the module a name in its package.json"],
    });
  const layersRoot = join(workspaceDir, LAYERS_SUBDIR);
  clearLayerCopies(
    layersRoot,
    new Set(layers.map((layer) => getLayerWorkspacePath(workspaceDir, layer))),
  );
  mkdirSync(layersRoot, { recursive: true });

  for (const layer of layers) {
    const dest = getLayerWorkspacePath(workspaceDir, layer);
    copyLayerSource(layer.path, dest, workspaceDir);
  }
}

/** The folder in which pnpm installs a copy's dependencies. */
const INSTALL_DIRECTORY = "node_modules";

/**
 * Removes everything under `layersRoot` except the installed dependencies of
 * each copy in `kept`. A `link:` dependency is installed only there, and the
 * deps hash does not install it again while its inputs are unchanged.
 */
function clearLayerCopies(layersRoot: string, kept: ReadonlySet<string>): void {
  if (!existsSync(layersRoot)) return;
  for (const entry of readdirSync(layersRoot, { withFileTypes: true })) {
    const copy = join(layersRoot, entry.name);
    if (!entry.isDirectory() || !kept.has(copy)) {
      rmSync(copy, { recursive: true, force: true });
      continue;
    }
    for (const name of readdirSync(copy)) {
      if (name !== INSTALL_DIRECTORY)
        rmSync(join(copy, name), { recursive: true, force: true });
    }
  }
}

/**
 * A layer being copied: its root as the layer names it, which the blocklist
 * reads paths against, and the real path of the workspace it leaves out.
 */
interface LayerCopy {
  readonly root: string;
  readonly workspace: string;
}

/**
 * Copies the entries of `from`, a directory of the layer, into `to`,
 * following symlinks and leaving out the ones that lead nowhere. Paths are
 * compared by their real paths, so neither a symlink nor a layer reached
 * through one leads the copy into the workspace.
 * `ancestors` holds the real paths of the directories being copied: an entry
 * that resolves to one of them is a cycle and is left out.
 */
function copyLayerDirectory(
  copy: LayerCopy,
  from: string,
  to: string,
  ancestors: readonly string[],
): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    const source = join(from, entry);
    if (isBlocklistedCopyPath(copy.root, source) || !existsSync(source))
      continue;
    const real = realpathSync.native(source);
    if (real === copy.workspace || ancestors.includes(real)) continue;
    const target = join(to, entry);
    const stats = statSync(real);
    if (stats.isDirectory())
      copyLayerDirectory(copy, source, target, [...ancestors, real]);
    else if (stats.isFile()) copyFileSync(real, target);
  }
}

/**
 * Copy a layer's source tree into its destination inside the workspace,
 * filtering out entries that `isLeftOutOfLayerCopy` names at any depth.
 * We deliberately do NOT honor the layer's `.gitignore` — that would make
 * the copy depend on a file the layer author maintains for their own
 * local dev needs and can rightfully use to exclude runtime-relevant
 * files (fixtures, generated manifests, env samples, …). The blocklist
 * is the single source of truth shared with the dev-mode watcher.
 * The workspace itself is left out too: verify-source can build it inside
 * the layer it copies.
 *
 * After copying, we sanitize the layer's `package.json` to strip the
 * pnpm lifecycle scripts (`postinstall`, `prepare`, etc.) that are
 * intended for standalone development of the layer and would otherwise
 * run — and fail — during the workspace `pnpm install`. A typical
 * offender is a postinstall that recursively prepares the generated workspace
 * from inside the copied module. Development
 * dependencies are omitted because the generated host owns its toolchain.
 * Each `workspace:` dependency becomes a `link:` to the package the layer's
 * source folder resolves: the generated workspace holds no such package.
 */
function copyLayerSource(
  src: string,
  dest: string,
  workspaceDir: string,
): void {
  const copy = { root: src, workspace: realpathSync.native(workspaceDir) };
  copyLayerDirectory(copy, src, dest, [realpathSync.native(src)]);

  sanitizeLayerPackage(join(dest, "package.json"), src);
  sanitizeBuildDeclaration(join(dest, FRONTEND_BUILD_ENTRY));
}

function sanitizeBuildDeclaration(file: string): void {
  if (!existsSync(file)) return;
  applyContent(sanitizedBuildDeclaration(readFileSync(file, "utf-8")), file);
}

function sanitizeLayerPackage(pkgPath: string, sourceRoot: string): void {
  if (!existsSync(pkgPath)) return;
  applyContent(
    sanitizedPackageContent(readFileSync(pkgPath, "utf-8"), sourceRoot),
    pkgPath,
  );
}

/**
 * Absolute backend API paths only: no scheme, no authority, no query string,
 * and no segment that could climb out of `/api/`. Kept character-for-character
 * in sync with the generated server's own grammar, which re-checks every path
 * before calling it.
 */
const BACKEND_API_PATH =
  /^\/api\/[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/;

/**
 * The backend endpoints this workspace's modules may open a session from.
 *
 * Each module declares its own on the backend and the manifest carries them
 * here, so a standard deployment needs no `DMS_AUTH_ESTABLISH_ENDPOINTS` at
 * all. A malformed path is dropped rather than fatal: the workspace is
 * materialized from whatever the backend served, and one bad declaration in
 * one module must not stop the frontend from building — the endpoint simply
 * stays refused, which is the safe direction.
 *
 * @param layers Resolved layers, in workspace order
 * @returns The well-formed declared paths, without duplicates
 */
export function collectAuthEstablishEndpoints(
  layers: ResolvedLayer[],
): string[] {
  const endpoints = new Set<string>();
  for (const layer of layers) {
    for (const endpoint of layer.authEstablishEndpoints ?? []) {
      if (isText(endpoint) && BACKEND_API_PATH.test(endpoint)) {
        endpoints.add(endpoint);
        continue;
      }
      getProcessUi().message(
        "warn",
        `Ignoring malformed authEstablishEndpoints entry ${JSON.stringify(endpoint)} ` +
          `declared by ${layer.packageName ?? layer.path}: expected an absolute ` +
          "backend API path under /api/ with no query string.",
      );
    }
  }
  return [...endpoints];
}

/**
 * Write the declared endpoints where the generated server can read them.
 *
 * The server runs with no backend to ask — in production the backend may not
 * even be reachable from it at boot — so the allow-list is baked into the
 * workspace at materialization time, alongside the module registry.
 */
function writeAuthEstablishEndpoints(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const endpoints = collectAuthEstablishEndpoints(layers);
  writeFileSync(
    join(workspaceDir, AUTH_ESTABLISH_FILE),
    `${JSON.stringify({ endpoints }, null, 2)}\n`,
  );
}

/**
 * The public endpoints the workspace's modules declared, as written for the
 * generated server. Only their shape is checked here: the server checks each
 * entry in full, whether it came from here or from `DMS_PUBLIC_ENDPOINTS`, and
 * drops a malformed one.
 *
 * @param layers Resolved layers, in workspace order
 * @returns The declared entries that are objects
 */
function collectPublicEndpoints(
  layers: ResolvedLayer[],
): PublicEndpointDeclaration[] {
  return layers.flatMap((layer) =>
    (Array.isArray(layer.publicEndpoints) ? layer.publicEndpoints : []).filter(
      isObjectLike,
    ),
  );
}

/**
 * The backend prefixes the workspace's modules declared in the manifest, each
 * with the module that declared it. The server checks each entry in full.
 *
 * @param layers Resolved layers, in workspace order
 */
function collectBackendProxies(
  layers: ResolvedLayer[],
): (BackendProxyDeclaration & { module: string })[] {
  return layers.flatMap((layer) =>
    (Array.isArray(layer.backendProxies) ? layer.backendProxies : [])
      .filter(isObjectLike)
      .map((proxy) => ({
        ...proxy,
        module: layer.name ?? layer.packageName ?? "unknown",
      })),
  );
}

function writePublicEndpoints(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const declared = {
    endpoints: collectPublicEndpoints(layers),
    proxies: collectBackendProxies(layers),
  };
  writeFileSync(
    join(workspaceDir, PUBLIC_ENDPOINTS_FILE),
    `${JSON.stringify(declared, null, 2)}\n`,
  );
}

/** Whether private options carry a value rather than only their shape. */
function holdsValue(value: FrontendModuleValue): boolean {
  if (isText(value)) return value !== "";
  if (isObjectLike(value)) return Object.values(value).some(holdsValue);
  return false;
}

/**
 * Write each module's private options where the generated server hands them
 * to that module's server routes, owner-readable only: they hold the backend's
 * secrets. `environment` names the variables that stand for a secret the
 * manifest leaves out: the published value always wins.
 */
function writeServerOptions(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const modules = Object.fromEntries(
    layers.flatMap((layer) =>
      layer.privateOptions
        ? [[getLayerSafeName(layer), layer.privateOptions]]
        : [],
    ),
  );
  const write = Object.values(modules).some(holdsValue)
    ? writeSecretBearingFile
    : writeShareableFile;
  write(
    join(workspaceDir, SERVER_OPTIONS_FILE),
    `${JSON.stringify({ modules, environment: MANIFEST_SECRET_ENV }, null, 2)}\n`,
  );
}

/**
 * Record the project the workspace is set up for: the generated Vite configs
 * give its absolute path to each module's Vite plugin factory.
 */
export function writeProjectRoot(
  workspaceDir: string,
  projectDir: string,
): void {
  writeShareableFile(
    join(workspaceDir, PROJECT_ROOT_FILE),
    `${JSON.stringify({ root: resolve(projectDir) }, null, 2)}\n`,
  );
}

export function writeFrontendModuleRegistry(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const registry = createFrontendModuleRegistry(workspaceDir, layers);
  writeAuthEstablishEndpoints(workspaceDir, layers);
  writePublicEndpoints(workspaceDir, layers);
  writeServerOptions(workspaceDir, layers);
  for (const output of DERIVED_OUTPUTS) output.write(workspaceDir, registry);
}

/**
 * Generate dms-main.css which imports Tailwind + Nuxt UI and adds
 * `@source` directives so Tailwind scans each module's materialized copy
 * under `<workspace>/frontend-modules/<safeName>/` (NOT the original source
 * path).
 * Pointing at the workspace copy keeps every path on the same drive as
 * the workspace rootDir — otherwise, on Windows, a source tree on a
 * different drive can yield absolute paths where relative paths are required.
 * Scope the scan to extensions Tailwind needs and avoid dependencies, build
 * output, and caches.
 *
 * The path is written into the stylesheet as the prefix of a glob, where a
 * native Windows separator would be read as an escape character and match
 * nothing, so it goes in with POSIX separators.
 *
 * A module's own stylesheet may also import Tailwind, which then scans the
 * workspace by itself. When a parent `.gitignore` of a git repository lists the
 * workspace, Tailwind drops every ignore rule inside it and reads
 * `node_modules` and earlier builds. The workspace gets an empty `.git`
 * directory, where Tailwind stops reading parent rules; git itself does not
 * take it for a repository. A workspace that already has a `.git` keeps it.
 */
export function writeDmsMainCss(
  workspaceDir: string,
  layers: ResolvedLayer[],
): void {
  const sources = layers
    .map(
      (layer) =>
        `@source "${toPosixPath(getLayerWorkspacePath(workspaceDir, layer))}/${TAILWIND_SOURCE_GLOB}";`,
    )
    .join("\n");

  const content = `@import "tailwindcss";
@import "@nuxt/ui";
@plugin "@tailwindcss/typography";

${sources}
`;

  writeFileSync(join(workspaceDir, "dms-main.css"), content);

  const boundary = join(workspaceDir, ".git");
  if (!existsSync(boundary)) mkdirSync(boundary);
}
