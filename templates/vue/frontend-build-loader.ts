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
  backendPackage?: string;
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

/** What the scanner reads as a pattern: it turns a backslash into a slash, so none can be escaped. */
const GLOB_CHARACTERS = /[()[\]{}*?]/;

/**
 * The directories the modules declared in their `dms.frontend.build.ts`, as
 * the auto-importer's scan globs. Each module's `app/build/` directories and
 * declaration files (`.d.ts`, `.d.mts`, `.d.cts`) are excluded even from a broader declaration: a declaration
 * file has no runtime value to import. A declaration naming an `app/build/`
 * directory, or leaving the module, is ignored with a warning.
 *
 * Globs are POSIX on every platform: the scanner reads a backslash as an
 * escape, not as a separator.
 *
 * @throws Error for a module whose path the scanner would read as a pattern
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
    if (GLOB_CHARACTERS.test(root))
      throw new Error(
        `Auto-imports cannot be read from ${root}: the scanner takes ( ) [ ] { } * ? in a path for a pattern. Move the project, or build in another folder with --workspace.`,
      );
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
  "sharedDuringBuild",
  "perEnvironmentState",
  "api",
]);

/** The hooks whose function result is itself a hook, run after the server starts. */
const SERVER_HOOKS = new Set(["configureServer", "configurePreviewServer"]);

const attributedErrors = new WeakSet<object>();

/** The module's own plugin behind each copy, which alone holds its class's private members. */
const copiedPlugins = new WeakMap<WeakKey, Plugin>();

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
  const header = cause.message ? `: ${cause.message}` : cause.name;
  const frames = cause.stack?.split(header).slice(1).join(header);
  if (frames !== undefined && cause.stack?.includes(header)) {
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

function isFunction<Hook>(hook: Hook): hook is Hook & Function {
  return typeof hook === "function";
}

function hasHandler<Hook>(hook: Hook): hook is Hook & { handler: unknown } {
  return typeof hook === "object" && hook !== null && "handler" in hook;
}

/**
 * `hook`, whose errors, thrown or rejected with, name the module. Called on a
 * copy of a plugin, as Vite calls `apply`, it runs on the plugin.
 */
function attributedFunction(
  label: string,
  hook: Function,
  returnsHook: boolean,
): Function {
  const attributedResult = <Result>(result: Result) =>
    returnsHook ? attributedHook(label, result, false) : result;
  return function (this: WeakKey, ...args: unknown[]) {
    try {
      const result: unknown = hook.apply(copiedPlugins.get(this) ?? this, args);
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

/** A plugin's property, wrapped when it is a hook, in either of Vite's forms. */
function attributedHook<Hook>(label: string, hook: Hook, returnsHook: boolean) {
  if (isFunction(hook)) return attributedFunction(label, hook, returnsHook);
  if (hasHandler(hook) && isFunction(hook.handler)) {
    return {
      ...hook,
      handler: attributedFunction(label, hook.handler, returnsHook),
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

type PluginProperty = Extract<keyof Plugin, string>;

/** Every property name of a plugin, those its class gives it included. */
function propertyNames(plugin: Plugin): PluginProperty[] {
  const names = new Set<PluginProperty>();
  for (
    let owner: Partial<Plugin> | null = plugin;
    owner !== null && owner !== Object.prototype;
    owner = Reflect.getPrototypeOf(owner)
  ) {
    for (const name of ownPropertyNames(owner)) names.add(name);
  }
  return [...names];
}

/** The part of a plugin that it, or one of its classes, holds itself. */
function ownPropertyNames(owner: Partial<Plugin>): PluginProperty[] {
  return Object.getOwnPropertyNames(owner).filter(
    (name): name is PluginProperty =>
      name !== "constructor" && Object.hasOwn(owner, name),
  );
}

/**
 * A copy of the plugin whose hooks, own or inherited from its class, name the
 * module in the errors they throw. The module's own object is left as it is.
 */
function attributedPlugin(label: string, plugin: Plugin): Plugin {
  const copy = Object.fromEntries(
    propertyNames(plugin).map((key) => [
      key,
      PLUGIN_PROPERTIES.has(key)
        ? plugin[key]
        : attributedHook(label, plugin[key], SERVER_HOOKS.has(key)),
    ]),
  );
  if (!isPlugin(copy)) throw invalidPlugins(label);
  copiedPlugins.set(copy, plugin);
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
 *
 * The backend boundary that a module registers for its own package is left out,
 * so a configuration lists `rejectBackendSources`, which checks every package at
 * once. Copies ask each other again: ten of them ask for an import that nothing
 * resolves millions of times.
 */
export function vitePlugins(
  modules: readonly FrontendModuleName[],
  buildDeclarations: readonly FrontendBuildDeclaration[],
  context: DmsVitePluginContext,
): Plugin[] {
  const names = new Map(
    modules.map((module) => [module.id, module.name ?? module.id]),
  );
  const covered = new Set(
    modules.flatMap(({ backendPackage }) =>
      backendPackage === undefined
        ? []
        : [`${backendPackage}:backend-boundary`],
    ),
  );
  return buildDeclarations.flatMap(({ id, setup }) => {
    const label = names.get(id) ?? id;
    return declared(setup).pluginFactories.flatMap((create) =>
      createdPlugins(label, create, context)
        .filter((plugin) => !covered.has(plugin.name))
        .map((plugin) => attributedPlugin(label, plugin)),
    );
  });
}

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
 * directory.
 */
export function vitePluginContext(workspaceDir: string): DmsVitePluginContext {
  const file = join(workspaceDir, PROJECT_ROOT_FILE);
  if (!existsSync(file)) return { projectRoot: process.cwd() };
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isProjectRecord(record))
    throw new TypeError(`${file} does not name an absolute project root.`);
  return { projectRoot: record.root };
}
