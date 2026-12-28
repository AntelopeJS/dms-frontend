/**
 * Preloaded with `--import` into `vue-tsc`, records what the process asks the
 * file system and its environment, and the answer it gets: the content of a
 * file, the kind of a path, the entries of a directory, a real path, a
 * variable. A path that does not exist is an answer too, so a file that appears
 * later and wins a module resolution changes one. When every answer is the
 * same again, `vue-tsc` writes the same declarations again.
 *
 * On exit it writes them to `vue-tsc.lookups.json` in the working directory. It
 * writes nothing when the process asked in a way that it cannot ask again, or
 * got two answers to one question: a run without that file is never reused.
 *
 * Run as a script, it reads such a file on stdin, asks each question again from
 * the working directory, and exits 0 when every answer is the same, 3 when one
 * is not.
 *
 * Paths are kept relative to the working directory, which has another name on
 * each run. One that steps back out of a folder it names is kept as it was
 * asked, with a mark in place of that name.
 *
 * @packageDocumentation
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isFunction, isRecord, isString } from "./server/type-guards.mjs";

const ROOT = process.cwd();
const LOOKUPS_FILE = "vue-tsc.lookups.json";
const CHANGED_EXIT_CODE = 3;
const NOTHING = "-";
const RUN_SUFFIX = /\.(?:next|previous)\.\d+$/;
const ROOT_NAME = basename(ROOT);
const OUTPUT_NAME = ROOT_NAME.replace(RUN_SUFFIX, "");
/** Stands for the name of the working directory in a path, where no name can hold it. */
const ROOT_MARK = "\0";

const {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} = fs;
const nativeRealPath = realpathSync.native;
const environment = process.env;

/**
 * @typedef {"content" | "kind" | "entries" | "real" | "variable"} Question
 */

/** @param {string | Uint8Array} content */
const digest = (content) =>
  createHash("sha256").update(content).digest("base64url");

/** @param {{ isFile(): boolean, isDirectory(): boolean, isSymbolicLink(): boolean } | undefined} entry */
function kindOf(entry) {
  if (entry === undefined) return NOTHING;
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "directory";
  return entry.isFile() ? "file" : "other";
}

/**
 * The entries of `directory`. The output, and the directories that runs on it
 * work in, come and go beside the working directory, and the tsconfig excludes
 * them.
 *
 * @param {string} directory
 */
function entriesOf(directory) {
  const isBeside = resolve(ROOT, directory) === dirname(ROOT);
  return digest(
    readdirSync(directory, { withFileTypes: true })
      .filter(
        ({ name }) => !isBeside || name.replace(RUN_SUFFIX, "") !== OUTPUT_NAME,
      )
      .map((entry) => `${entry.name}\0${kindOf(entry)}`)
      .sort()
      .join("\0"),
  );
}

/** @param {string} name */
function variableOf(name) {
  const value = environment[name];
  return value === undefined ? NOTHING : digest(value);
}

/** Whether {@link readBytes} runs, whose `readFileSync` opens the file through `fs`. */
let isReading = false;

/** @param {fs.PathOrFileDescriptor} path */
function readBytes(path) {
  isReading = true;
  try {
    return readFileSync(path);
  } finally {
    isReading = false;
  }
}

/** @type {Map<string, (subject: string) => string>} */
const QUESTIONS = new Map([
  ["content", (path) => digest(readBytes(path))],
  ["kind", (path) => kindOf(statSync(path))],
  ["entries", entriesOf],
  ["real", (path) => relative(ROOT, nativeRealPath(path))],
  ["variable", variableOf],
]);

/**
 * @param {string} question
 * @param {string} subject
 */
function answer(question, subject) {
  try {
    return QUESTIONS.get(question)?.(subject);
  } catch {
    return NOTHING;
  }
}

/** Reads the lookups on stdin and asks each question again. */
function replay() {
  /** @type {unknown} */
  const recorded = JSON.parse(readFileSync(0, "utf8"));
  const isSame =
    isRecord(recorded) &&
    Object.entries(recorded).every(([lookup, expected]) => {
      const separator = lookup.indexOf(" ");
      const subject = lookup
        .slice(separator + 1)
        .replaceAll(ROOT_MARK, ROOT_NAME);
      return answer(lookup.slice(0, separator), subject) === expected;
    });
  process.exitCode = isSame ? 0 : CHANGED_EXIT_CODE;
}

/** The answer to each question of this process, by the question and what it asked about. @type {Map<string, string>} */
const lookups = new Map();
/** The absolute paths this process wrote, whose answers are its own. @type {Set<string>} */
const written = new Set();
/** Whether every question so far can be asked again. */
let canReplay = true;

/**
 * Whether `path` steps back out of a folder it names: when that folder is a
 * symlink, the path leads elsewhere than its text says.
 *
 * @param {string} path
 */
function leavesFolder(path) {
  const segments = path.split(/[/\\]/).filter((segment) => segment !== ".");
  const named = segments.findIndex((segment) => segment !== "..");
  return named !== -1 && segments.lastIndexOf("..") > named;
}

/** @param {fs.PathOrFileDescriptor} path */
const textOf = (path) =>
  path instanceof URL ? fileURLToPath(path) : String(path);

/**
 * @param {Question} question
 * @param {string} subject
 * @param {string | undefined} given
 */
function note(question, subject, given = NOTHING) {
  const lookup = `${question} ${subject}`;
  if ((lookups.get(lookup) ?? given) !== given) canReplay = false;
  lookups.set(lookup, given);
}

/**
 * Notes what the process was told of `path`, unless it wrote it itself.
 *
 * @param {Question} question
 * @param {fs.PathOrFileDescriptor} path
 * @param {string | undefined} given
 */
function notePath(question, path, given) {
  const text = textOf(path);
  if (Number.isInteger(path)) canReplay = false;
  else if (leavesFolder(text))
    note(question, text.replaceAll(ROOT_NAME, ROOT_MARK), given);
  else if (!written.has(resolve(text)))
    note(question, relative(ROOT, resolve(text)) || ".", given);
}

/** @param {fs.PathOrFileDescriptor} path */
function noteWrite(path) {
  if (!Number.isInteger(path)) written.add(resolve(textOf(path)));
}

/**
 * Notes the answer `call` returns, or that there is none when it throws.
 *
 * @template Returned
 * @param {Question} question
 * @param {fs.PathOrFileDescriptor} path
 * @param {() => Returned} call
 * @param {(returned: Returned) => string} read
 */
function noted(question, path, call, read) {
  let returned;
  try {
    returned = call();
  } catch (error) {
    notePath(question, path, NOTHING);
    throw error;
  }
  notePath(question, path, read(returned));
  return returned;
}

/**
 * @param {fs.PathOrFileDescriptor} path
 * @param {BufferEncoding | { encoding?: BufferEncoding | null } | null} [options]
 */
function recordedReadFile(path, options) {
  const bytes = noted("content", path, () => readBytes(path), digest);
  const encoding = isString(options) ? options : options?.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}

/**
 * @param {fs.PathLike} path
 * @param {fs.StatSyncOptions} [options]
 */
function recordedStat(path, options) {
  return noted("kind", path, () => statSync(path, options), kindOf);
}

/** @param {fs.PathLike} path */
function recordedExists(path) {
  notePath("kind", path, answer("kind", textOf(path)));
  return existsSync(path);
}

/**
 * The entries are listed before and after the call: a directory that changed
 * meanwhile gives two answers.
 *
 * @param {fs.PathLike} path
 * @param {{ encoding: BufferEncoding, withFileTypes?: false, recursive?: boolean }} options
 */
function recordedReadDirectory(path, options) {
  if (isRecord(options) && options.recursive) canReplay = false;
  const list = () => answer("entries", textOf(path));
  notePath("entries", path, list());
  try {
    return readdirSync(path, options);
  } finally {
    notePath("entries", path, list());
  }
}

/** @param {string} path */
const fromRoot = (path) => relative(ROOT, path);

/**
 * @param {fs.PathLike} path
 * @param {BufferEncoding} [encoding]
 */
function recordedRealPath(path, encoding) {
  return noted("real", path, () => realpathSync(path, encoding), fromRoot);
}

/**
 * @param {fs.PathLike} path
 * @param {BufferEncoding} [encoding]
 */
function recordedNativeRealPath(path, encoding) {
  return noted("real", path, () => nativeRealPath(path, encoding), fromRoot);
}

/**
 * @param {fs.PathLike} path
 * @param {fs.OpenMode} [flags]
 * @param {fs.Mode} [mode]
 */
function recordedOpen(path, flags = "r", mode) {
  if (flags !== "r") noteWrite(path);
  else if (!isReading) canReplay = false;
  return openSync(path, flags, mode);
}

/** What stands in for each function whose answers are recorded. @type {Record<string, Function>} */
const RECORDED = {
  readFileSync: recordedReadFile,
  statSync: recordedStat,
  existsSync: recordedExists,
  readdirSync: recordedReadDirectory,
  realpathSync: Object.assign(recordedRealPath, {
    native: recordedNativeRealPath,
  }),
  openSync: recordedOpen,
  /** @type {typeof writeFileSync} */
  writeFileSync: (path, data, options) => {
    noteWrite(path);
    writeFileSync(path, data, options);
  },
  /**
   * @param {fs.PathLike} path
   * @param {fs.MakeDirectoryOptions} [options]
   */
  mkdirSync: (path, options) => {
    noteWrite(path);
    return mkdirSync(path, options);
  },
};

/** The functions that work on a file descriptor, which `openSync` returned. */
const ON_DESCRIPTORS = ["closeSync", "fstatSync", "readSync", "writeSync"];

/**
 * `original`, whose calls give answers that nothing records.
 *
 * @param {Function} original
 */
const unrecorded = (original) =>
  new Proxy(original, {
    apply(target, self, args) {
      if (!isReading) canReplay = false;
      /** @type {unknown} */
      const returned = target.apply(self, args);
      return returned;
    },
  });

/** Puts what records in the place of every function of `node:fs` that reads or writes. */
function recordFiles() {
  for (const [name, original] of Object.entries(fs))
    if (
      isFunction(original) &&
      /^[a-z]/.test(name) &&
      !ON_DESCRIPTORS.includes(name)
    )
      Object.defineProperty(fs, name, {
        value: RECORDED[name] ?? unrecorded(original),
      });
  for (const [name, original] of Object.entries(fs.promises))
    if (isFunction(original))
      Object.defineProperty(fs.promises, name, { value: unrecorded(original) });
  syncBuiltinESMExports();
}

/** Puts what records in the place of `process.env`. */
function recordEnvironment() {
  /** @param {string | symbol} name */
  const noteVariable = (name) => {
    if (isString(name)) note("variable", name, variableOf(name));
  };
  process.env = new Proxy(environment, {
    get: (variables, name) => {
      noteVariable(name);
      return isString(name) ? variables[name] : undefined;
    },
    has: (variables, name) => {
      noteVariable(name);
      return Object.hasOwn(variables, name);
    },
    getOwnPropertyDescriptor: (variables, name) => {
      noteVariable(name);
      return Object.getOwnPropertyDescriptor(variables, name);
    },
    ownKeys: (variables) => {
      canReplay = false;
      return Object.keys(variables);
    },
    set: () => {
      canReplay = false;
      return false;
    },
  });
}

/** Writes what was recorded, with the code that `require` loaded, once the process ends. */
function writeOnExit() {
  process.on("exit", () => {
    for (const file of Object.keys(createRequire(import.meta.url).cache))
      notePath("content", file, answer("content", file));
    if (canReplay)
      writeFileSync(
        resolve(ROOT, LOOKUPS_FILE),
        JSON.stringify(Object.fromEntries(lookups)),
      );
  });
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  replay();
} else {
  recordFiles();
  recordEnvironment();
  writeOnExit();
}
