import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import { normalizePath, type Plugin, type Rollup } from "vite";
import type {
  DmsFrontendBuild,
  DmsFrontendBuildSetup,
  DmsVitePluginContext,
} from "./frontend-build.ts";

/** A module's `dms.frontend.build.ts`, as the generated loader imports it. */
export interface FrontendBuildDeclaration {
  /** The module's id in the generated module registry. */
  id: string;
  setup: DmsFrontendBuildSetup;
}

interface FrontendModuleRoot {
  id: string;
  root: string;
}

export interface AutoImportDirectory {
  glob: string;
  types: boolean;
}

/** A module's private code: never auto-imported, whatever it declares. */
const PRIVATE_DIRECTORY = /(?:^|\/)app\/build(?:\/|$)/;

interface FrontendModuleName {
  id: string;
  name?: string;
}

type VitePluginFactory = Parameters<DmsFrontendBuild["registerVitePlugins"]>[0];

interface DeclaredBuild {
  directories: string[];
  pluginFactories: VitePluginFactory[];
}

/** Each setup runs once, whichever declaration is read first. */
const declarations = new WeakMap<DmsFrontendBuildSetup, DeclaredBuild>();

function declared(setup: DmsFrontendBuildSetup): DeclaredBuild {
  const known = declarations.get(setup);
  if (known) return known;
  const build: DeclaredBuild = { directories: [], pluginFactories: [] };
  setup({
    registerAutoImports: (entries) => build.directories.push(...entries),
    registerVitePlugins: (create) => build.pluginFactories.push(create),
  });
  declarations.set(setup, build);
  return build;
}

function rejection(directory: string): string | undefined {
  const path = posix.normalize(normalizePath(directory));
  if (isAbsolute(directory) || path === ".." || path.startsWith("../"))
    return "it is not inside the module";
  if (PRIVATE_DIRECTORY.test(path))
    return "app/build/ holds the module's private code, which is never auto-imported";
  return undefined;
}

/**
 * The directories the modules declared in their `dms.frontend.build.ts`, as
 * the auto-importer's scan globs. Each module's `app/build/` directories and
 * declaration files (`.d.ts`, `.d.mts`, `.d.cts`) are excluded even from a broader declaration: a declaration
 * file has no runtime value to import. A declaration naming an `app/build/`
 * directory, or leaving the module, is ignored with a warning.
 *
 * Globs are POSIX on every platform: the scanner reads a backslash as an
 * escape, not as a separator.
 */
export function autoImportDirectories(
  modules: readonly FrontendModuleRoot[],
  buildDeclarations: readonly FrontendBuildDeclaration[],
  warn: (message: string) => void,
): AutoImportDirectory[] {
  const roots = new Map(modules.map((module) => [module.id, module.root]));
  return buildDeclarations.flatMap(({ id, setup }) => {
    const root = roots.get(id);
    if (root === undefined) return [];
    const scan = (pattern: string) => normalizePath(resolve(root, pattern));
    const accepted = declared(setup).directories.filter((directory) => {
      const reason = rejection(directory);
      if (reason)
        warn(
          `Frontend module ${id} declares "${directory}" for auto-import, which is ignored: ${reason}.`,
        );
      return !reason;
    });
    if (accepted.length === 0) return [];
    return [
      ...accepted.map((directory) => ({
        glob: scan(`${directory}/**/*`),
        types: true,
      })),
      { glob: `!${scan("**/app/build/**")}`, types: true },
      { glob: `!${scan("**/*.d.{ts,mts,cts}")}`, types: true },
    ];
  });
}

/** The keys of a Vite plugin that hold a value, not a function Vite calls. */
const PLUGIN_PROPERTIES = new Set([
  "name",
  "enforce",
  "apply",
  "sharedDuringBuild",
  "perEnvironmentState",
  "api",
]);

/** The hooks whose function result is itself a hook, run after the server starts. */
const SERVER_HOOKS = new Set(["configureServer", "configurePreviewServer"]);

const attributedErrors = new WeakSet<object>();

/** The fields of a Rollup or Vite error that diagnostics and the overlay read. */
const ERROR_FIELDS = [
  "id",
  "loc",
  "frame",
  "plugin",
  "pluginCode",
  "hook",
  "code",
] as const;

type ErrorField = (typeof ERROR_FIELDS)[number];

type DiagnosticError = Error & Partial<Pick<Rollup.RollupError, ErrorField>>;

/**
 * A new error naming the module, with the original as its cause: the original
 * may be frozen. It carries the original's diagnostic fields and its stack
 * frames, so the error still points at the file and the line.
 */
function attribute(label: string, cause: unknown): Error {
  if (cause instanceof Error && attributedErrors.has(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const attributed = new Error(`Frontend module ${label}: ${message}`, {
    cause,
  });
  attributedErrors.add(attributed);
  if (!(cause instanceof Error)) return attributed;
  const original: DiagnosticError = cause;
  for (const field of ERROR_FIELDS) {
    if (field in original) Reflect.set(attributed, field, original[field]);
  }
  const frames = cause.stack?.split(cause.message).slice(1).join(cause.message);
  if (frames !== undefined && cause.stack?.includes(cause.message)) {
    attributed.stack = `${cause.name}: ${attributed.message}${frames}`;
  }
  return attributed;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function attributedHook(
  label: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a hook is whatever a module's Vite plugin property holds, and the function checks it before use
  hook: unknown,
  returnsHook: boolean,
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- the wrapped hook returns whatever the module's Vite hook returns, which this wrapper must not reshape
): unknown {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the plugin property is arbitrary module data, so the function checks its kind before wrapping it
  if (typeof hook === "function") {
    // oxlint-disable-next-line anti-slop/no-unknown-parameters,anti-slop/no-unknown-returns -- the result is whatever the wrapped Vite hook returned, passed through untouched
    const attributedResult = (result: unknown): unknown =>
      returnsHook ? attributedHook(label, result, false) : result;
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- the wrapped hook keeps the open type of the Vite hook it stands for
    return function (this: unknown, ...args: unknown[]) {
      try {
        const result: unknown = hook.apply(this, args);
        if (isThenable(result)) {
          return Promise.resolve(result).then(
            attributedResult,
            (error: unknown) => {
              throw attribute(label, error);
            },
          );
        }
        return attributedResult(result);
      } catch (error) {
        throw attribute(label, error);
      }
    };
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the plugin property is arbitrary module data, so the function checks its kind before wrapping it
  if (typeof hook === "object" && hook !== null && "handler" in hook) {
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- the wrapped hook keeps the open type of the Vite hook it stands for
    return {
      ...hook,
      handler: attributedHook(label, hook.handler, returnsHook),
    };
  }
  return hook;
}

function isPlugin(value: unknown): value is Plugin {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name !== ""
  );
}

/** Every property name of an object, inherited ones included. */
function propertyNames(plugin: Plugin): Set<string> {
  const names = new Set<string>();
  for (
    let object: object | null = plugin;
    object !== null && object !== Object.prototype;
    object = Reflect.getPrototypeOf(object)
  ) {
    for (const name of Object.getOwnPropertyNames(object)) {
      if (name !== "constructor") names.add(name);
    }
  }
  return names;
}

/**
 * A copy of the plugin whose hooks, own or inherited from its class, name the
 * module in the errors they throw. The module's own object is left as it is.
 */
function attributedPlugin(label: string, plugin: Plugin): Plugin {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- the copy holds plugin properties of any kind, each a Vite hook or option the module chose
  const copy: Record<string, unknown> = {};
  for (const key of propertyNames(plugin)) {
    // oxlint-disable-next-line anti-slop/no-reflect-get -- the property names include inherited ones of a class instance, read on the plugin itself to keep receiver semantics
    const value: unknown = Reflect.get(plugin, key);
    copy[key] = PLUGIN_PROPERTIES.has(key)
      ? value
      : attributedHook(label, value, SERVER_HOOKS.has(key));
  }
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- the value is an arbitrary module-provided plugin property that isPlugin checks
  if (!isPlugin(copy)) throw invalidPlugins(label);
  return copy;
}

function invalidPlugins(label: string): Error {
  return new Error(
    `Frontend module ${label} registered Vite plugins that are not valid: the function given to registerVitePlugins must return an array of Vite plugin objects, each with a name (false, null and undefined entries are skipped, nested arrays are flattened), or nothing.`,
  );
}

function flattened(label: string, entries: readonly unknown[]): Plugin[] {
  return entries.flatMap((entry): Plugin[] => {
    if (entry === false || entry === null || entry === undefined) return [];
    if (Array.isArray(entry)) return flattened(label, entry);
    if (isThenable(entry)) throw promisedPlugins(label);
    if (!isPlugin(entry)) throw invalidPlugins(label);
    return [entry];
  });
}

function promisedPlugins(label: string): Error {
  return new Error(
    `Frontend module ${label} registered Vite plugins as a Promise: Vite's configuration is built synchronously, so the function given to registerVitePlugins must return the plugins themselves, not a Promise.`,
  );
}

function createdPlugins(
  label: string,
  create: VitePluginFactory,
  context: DmsVitePluginContext,
): Plugin[] {
  let created: unknown;
  try {
    created = create(context);
  } catch (error) {
    throw attribute(label, error);
  }
  if (created === undefined) return [];
  if (isThenable(created)) throw promisedPlugins(label);
  if (!Array.isArray(created)) throw invalidPlugins(label);
  return flattened(label, created);
}

/**
 * The Vite plugins the modules registered with `registerVitePlugins`, in module
 * order and then call order. Each module's factories run here, in the build
 * process, and receive `context`. A factory that throws, returns a Promise, or
 * returns anything but an array of plugin objects (or nothing) fails with a
 * message naming the module, and so does an error thrown by a hook of one of
 * its plugins. As in a Vite configuration, false, null and undefined entries
 * are skipped and nested arrays are flattened.
 */
export function vitePlugins(
  modules: readonly FrontendModuleName[],
  buildDeclarations: readonly FrontendBuildDeclaration[],
  context: DmsVitePluginContext,
): Plugin[] {
  const names = new Map(
    modules.map((module) => [module.id, module.name ?? module.id]),
  );
  return buildDeclarations.flatMap(({ id, setup }) => {
    const label = names.get(id) ?? id;
    return declared(setup).pluginFactories.flatMap((create) =>
      createdPlugins(label, create, context).map((plugin) =>
        attributedPlugin(label, plugin),
      ),
    );
  });
}

/**
 * The file in which the workspace setup records the project the workspace is
 * built for. `ajs dms` writes it at every setup.
 */
const PROJECT_ROOT_FILE = "generated-project.json";

function isProjectRecord(value: unknown): value is { root: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "root" in value &&
    typeof value.root === "string" &&
    isAbsolute(value.root)
  );
}

/**
 * What the modules' plugin factories receive in the workspace at
 * `workspaceDir`: the project root its setup recorded. A workspace that no
 * `ajs dms` command set up has no record, and its project is the current
 * directory, as for `ajs dms dev` when it is given no project and discovers
 * none.
 */
export function vitePluginContext(workspaceDir: string): DmsVitePluginContext {
  const file = join(workspaceDir, PROJECT_ROOT_FILE);
  if (!existsSync(file)) return { projectRoot: process.cwd() };
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isProjectRecord(record))
    throw new TypeError(`${file} does not name an absolute project root.`);
  return { projectRoot: record.root };
}
