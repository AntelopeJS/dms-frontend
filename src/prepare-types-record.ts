import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { isText } from "./internal/guards";
import { isPlainObject } from "./internal/plain-object";
import {
  type RelocatedLayer,
  VUE_DECLARATIONS_DIR,
} from "./prepare-types-relocate";

/**
 * The scripts of the workspace that Node.js loads into `vue-tsc`, in this
 * order: the first records what it asks the file system, and asks it again
 * when run as a script.
 */
const [LOOKUPS_SCRIPT, ...OTHER_PRELOADS] = [
  "file-lookups.mjs",
  "workspace-writes.mjs",
  "typecheck-loader.mjs",
];
/** Them and the files they import. No question of `vue-tsc` shows a change in one. */
const PRELOADED = [
  LOOKUPS_SCRIPT,
  ...OTHER_PRELOADS,
  "app-config-stub.mjs",
  join("server", "type-guards.mjs"),
];
/** The options that load them. */
export const PRELOAD_OPTIONS = [LOOKUPS_SCRIPT, ...OTHER_PRELOADS].flatMap(
  (script) => ["--import", `./${script}`],
);
/** Where the preload writes what it recorded, when all of it can be asked again. */
const LOOKUPS_FILE = "vue-tsc.lookups.json";
/** What the declarations of an output were made from, beside them. */
const RECORD_FILE = "vue-declarations.record.json";
/** The lockfile of what pnpm installed. */
const INSTALLED_LOCKFILE = join("node_modules", ".pnpm", "lock.yaml");

type TextByName = Record<string, string>;

/** What the declarations of the `.vue` files were made from, and what they are. */
interface DeclarationsRecord {
  /** The key of the run. */
  key: string;
  /** The directory the declarations are laid out from, relative to the output. */
  rootDir: string;
  /** The digest of each declaration, by its path under `vue-declarations/`. */
  declarations: TextByName;
  /** The answer to each question `vue-tsc` asked, as `file-lookups.mjs` writes them. */
  lookups: TextByName;
}

/** The run whose declarations are recorded or looked for. */
export interface DeclarationsRun {
  /** The real path of the directory the run fills. */
  workspace: string;
  /** The directory `--out` names, which the workspace takes the place of. */
  out: string;
  /** What decides the declarations beside the questions `vue-tsc` asks, undefined when it cannot be read. */
  key: string | undefined;
}

function digestOf(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("base64url");
}

function isTextByName(value: unknown): value is TextByName {
  return isPlainObject(value) && Object.values(value).every(isText);
}

function isRecord(value: unknown): value is DeclarationsRecord {
  return (
    isPlainObject(value) &&
    isText(value.key) &&
    isText(value.rootDir) &&
    isTextByName(value.declarations) &&
    isTextByName(value.lookups)
  );
}

/** The digest of every file below `directory`, by its path there. */
function digestsBelow(directory: string): TextByName {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [relative(directory, file), digestOf(file)]),
  );
}

/** The code of this package, read as the run starts: a build during the run is not what wrote its output. */
const OWN_CODE = digestsBelow(__dirname);

/**
 * The run that fills `workspace`, the real path of a directory that takes the
 * place of `out`. Its key holds this package, Node.js, the packages installed,
 * and where the output and the sources lie, since the folders a module
 * resolution climbs through depend on how deep they are. Call it before
 * `vue-tsc` runs.
 */
export function declarationsRun(
  workspace: string,
  out: string,
  layers: RelocatedLayer[],
): DeclarationsRun {
  let key: string | undefined;
  try {
    key = createHash("sha256")
      .update(
        JSON.stringify([
          OWN_CODE,
          PRELOADED.map((script) => digestOf(join(workspace, script))),
          [process.version, process.platform, process.arch],
          digestOf(join(workspace, INSTALLED_LOCKFILE)),
          [resolve(out), dirname(workspace)],
          layers.map(({ id, source }) => [id, source]),
        ]),
      )
      .digest("base64url");
  } catch {
    key = undefined;
  }
  return { workspace, out, key };
}

function parseRecord(text: string): DeclarationsRecord | undefined {
  const record: unknown = JSON.parse(text);
  return isRecord(record) ? record : undefined;
}

/** Whether every question `vue-tsc` asked still gets the same answer from `workspace`. */
function answersAreSame(workspace: string, lookups: TextByName): boolean {
  const { status } = spawnSync(process.execPath, [LOOKUPS_SCRIPT], {
    cwd: workspace,
    input: JSON.stringify(lookups),
    stdio: ["pipe", "ignore", "ignore"],
  });
  return status === 0;
}

/** Copies the declarations of `out`, and throws when a copy is not what the run that wrote them recorded. */
function copyDeclarations(
  { workspace, out }: DeclarationsRun,
  declarations: TextByName,
): void {
  for (const [file, digest] of Object.entries(declarations)) {
    const copy = join(workspace, VUE_DECLARATIONS_DIR, file);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(join(out, VUE_DECLARATIONS_DIR, file), copy);
    if (digestOf(copy) !== digest) throw new Error(`${file} was edited`);
  }
}

/**
 * Takes over the declarations of the previous run at `run.out` when `vue-tsc`
 * would write the same ones: the run has the same key, every question
 * `vue-tsc` asked gets the same answer, and no declaration was edited. The
 * record is read once, so another run that replaces the output meanwhile can
 * only make a copy differ from it. A missing, damaged or older output is not
 * reused.
 *
 * @returns The directory the declarations are laid out from, or undefined when
 * `vue-tsc` has to run
 */
export function reuseVueDeclarations(run: DeclarationsRun): string | undefined {
  const { workspace, out, key } = run;
  if (key === undefined) return undefined;
  try {
    const text = readFileSync(join(out, RECORD_FILE), "utf8");
    const record = parseRecord(text);
    if (record?.key !== key || !answersAreSame(workspace, record.lookups))
      return undefined;
    copyDeclarations(run, record.declarations);
    writeFileSync(join(workspace, RECORD_FILE), text);
    return resolve(workspace, record.rootDir);
  } catch {
    rmSync(join(workspace, VUE_DECLARATIONS_DIR), {
      recursive: true,
      force: true,
    });
    return undefined;
  }
}

/**
 * Records what the declarations of `run.workspace` were made from, for
 * {@link reuseVueDeclarations}. Nothing is recorded when the preload could not
 * record every question, or did not see `vue-tsc` read one of `program`, the
 * files it lists: a `vue-tsc` that reads files by another way is never reused.
 */
export function recordVueDeclarations(
  { workspace, key }: DeclarationsRun,
  rootDir: string,
  program: string[],
): void {
  const file = join(workspace, LOOKUPS_FILE);
  let lookups: unknown;
  try {
    lookups = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  } finally {
    rmSync(file, { force: true });
  }
  if (key === undefined || !isTextByName(lookups) || program.length === 0)
    return;
  const asked = new Set(Object.keys(lookups));
  if (
    !program.every((path) => asked.has(`content ${relative(workspace, path)}`))
  )
    return;
  const record: DeclarationsRecord = {
    key,
    rootDir: relative(workspace, rootDir),
    declarations: digestsBelow(join(workspace, VUE_DECLARATIONS_DIR)),
    lookups,
  };
  writeFileSync(join(workspace, RECORD_FILE), JSON.stringify(record));
}
