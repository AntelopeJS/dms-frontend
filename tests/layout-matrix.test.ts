import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  getLayerWorkspacePath,
  installDeps,
  materializeLayers,
  type ResolvedLayer,
} from "../src/common";
import { TYPES_MARKER } from "../src/config";
import {
  assertOutsideSources,
  outputProblems,
  publishStaging,
  resetStaging,
  runInputs,
} from "../src/prepare-types-output";
import { temporaryWorkspaceParent } from "../src/temporary-workspace";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { listNames, listTree } from "./helpers/files";
import { jsonAt, type JsonValue, readJson } from "./helpers/json";

/** A tmpfs on Linux, a filesystem other than the one `tmpdir()` sits on. */
const OTHER_FILESYSTEM = "/dev/shm";

const hasOtherFilesystem =
  existsSync(OTHER_FILESYSTEM) &&
  statSync(OTHER_FILESYSTEM).dev !== statSync(tmpdir()).dev;

const otherRoots: string[] = [];

/** The directories a layout builds in: one of its own, and one on another filesystem when it needs it. */
interface Roots {
  readonly root: string;
  readonly other: () => string;
}

function roots(): Roots {
  const root = temporaryDirectory("dms-layouts-");
  let other: string | undefined;
  return {
    root,
    other: () => {
      if (other === undefined) {
        other = realpathSync.native(
          mkdtempSync(join(OTHER_FILESYSTEM, "dms-layouts-")),
        );
        otherRoots.push(other);
      }
      return other;
    },
  };
}

/** One value of one dimension of the matrix. */
interface Choice<Build> {
  readonly name: string;
  readonly build: Build;
  readonly onOtherFilesystem?: true;
}

/**
 * The length of each of the three folders above the long project path.
 * Windows starts no process in a directory whose path reaches MAX_PATH, 260
 * characters, and prepare-types runs pnpm in
 * `<project>\linked\.dms-types.next.<pid>`.
 */
const LONG_FOLDER = process.platform === "win32" ? 40 : 64;

/** Where the project folder sits. */
const PROJECTS: Choice<(roots: Roots) => string>[] = [
  { name: "a plain project path", build: ({ root }) => join(root, "project") },
  {
    name: "a dot-named project path",
    build: ({ root }) => join(root, "..b", ".project"),
  },
  {
    name: "a long project path",
    build: ({ root }) =>
      join(
        root,
        ...["one", "two", "three"].map((name) => name.padEnd(LONG_FOLDER, "-")),
        "project",
      ),
  },
];

/**
 * Where the module the project names `frontend-vue` really sits. That name is
 * the layer verify-source and prepare-types copy.
 */
const MODULES: Choice<(roots: Roots, project: string) => string>[] = [
  {
    name: "the module in the project",
    build: (_roots, project) => join(project, "frontend-vue"),
  },
  {
    name: "the module through a symlink",
    build: ({ root }, project) => {
      const real = join(root, "store", "frontend-vue");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, join(project, "frontend-vue"), "junction");
      return real;
    },
  },
];

/** Where `TMPDIR` points, so where verify-source builds its workspace. */
const TEMPORARY_DIRECTORIES: Choice<
  (roots: Roots, module: string) => string
>[] = [
  { name: "TMPDIR beside the project", build: ({ root }) => join(root, "tmp") },
  {
    name: "TMPDIR on another filesystem",
    build: ({ other }) => join(other(), "tmp"),
    onOtherFilesystem: true,
  },
  {
    name: "TMPDIR a module folder the module links to",
    build: (_roots, module) => join(module, "playground"),
  },
];

/** The `--out` prepare-types gets, and the real directory it names. */
interface Out {
  readonly out: string;
  readonly real: string;
}

function linkedOut(out: string, real: string): Out {
  mkdirSync(real, { recursive: true });
  symlinkSync(real, out, "junction");
  return { out, real };
}

const OUTS: Choice<(roots: Roots, project: string) => Out>[] = [
  {
    name: "--out a directory",
    build: (_roots, project) => {
      const out = join(project, ".dms-types");
      return { out, real: out };
    },
  },
  {
    name: "--out a symlink at another depth",
    build: ({ root }, project) =>
      linkedOut(join(project, ".dms-types"), join(root, "one", "two", "out")),
  },
  {
    name: "--out a symlink to another filesystem",
    build: ({ other }, project) =>
      linkedOut(join(project, ".dms-types"), join(other(), "out")),
    onOtherFilesystem: true,
  },
  {
    name: "--out below a symlinked directory",
    build: ({ root }, project) => {
      const real = join(root, "types");
      mkdirSync(real);
      symlinkSync(real, join(project, "linked"), "junction");
      return {
        out: join(project, "linked", ".dms-types"),
        real: join(real, ".dms-types"),
      };
    },
  },
];

/** The pairs of values a cell, one value index per dimension, holds. */
function pairs(cell: readonly number[]): string[] {
  return cell.flatMap((value, dimension) =>
    cell
      .slice(dimension + 1)
      .map(
        (other, offset) =>
          `${dimension}=${value},${dimension + offset + 1}=${other}`,
      ),
  );
}

/**
 * Cells, one value index per dimension of `sizes`, that hold every pair of
 * values of two dimensions at least once: a layout breaks on two of its
 * choices together, and the whole product of the four dimensions is 72 cells
 * of three installs each.
 */
function pairwise(sizes: readonly number[]): number[][] {
  const product = sizes.reduce<number[][]>(
    (cells, size) =>
      cells.flatMap((cell) =>
        Array.from({ length: size }, (_, value) => [...cell, value]),
      ),
    [[]],
  );
  const uncovered = new Set(product.flatMap(pairs));
  const cells: number[][] = [];
  while (uncovered.size > 0) {
    const gain = (cell: readonly number[]) =>
      pairs(cell).filter((pair) => uncovered.has(pair)).length;
    const best = product.reduce((a, b) => (gain(b) > gain(a) ? b : a));
    for (const pair of pairs(best)) uncovered.delete(pair);
    cells.push(best);
  }
  return cells;
}

const CELLS = pairwise([
  PROJECTS.length,
  MODULES.length,
  TEMPORARY_DIRECTORIES.length,
  OUTS.length,
]).map(([project = 0, module = 0, tmpdir = 0, out = 0]) => ({
  project: PROJECTS[project],
  module: MODULES[module],
  tmpdir: TEMPORARY_DIRECTORIES[tmpdir],
  out: OUTS[out],
}));

type Cell = (typeof CELLS)[number];

interface Layout {
  readonly project: string;
  readonly layer: ResolvedLayer;
  readonly design: string;
  readonly tmpdir: string;
  readonly out: Out;
}

function buildLayout(cell: Cell): Layout {
  const dirs = roots();
  const project = cell.project.build(dirs);
  mkdirSync(project, { recursive: true });
  const module = cell.module.build(dirs, project);
  const design = writePackage(join(dirs.root, "design"), {
    name: "@fixture/design",
    version: "1.0.0",
  });
  writeModule(module, design);
  const tmpdir = cell.tmpdir.build(dirs, module);
  mkdirSync(tmpdir, { recursive: true });
  return {
    project,
    layer: {
      path: join(project, "frontend-vue"),
      packageName: "@fixture/module",
      priority: 10,
    },
    design,
    tmpdir,
    out: cell.out.build(dirs, project),
  };
}

interface Manifest {
  readonly name: string;
  readonly version?: string;
  readonly private?: true;
  readonly dependencies?: Record<string, string>;
}

function writePackage(path: string, manifest: Manifest): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify(manifest));
  return realpathSync.native(path);
}

/**
 * A module with a `link:` dependency outside every workspace, symlinks back
 * to its own folders, one to `playground`, and a `..b` folder holding a
 * `node_modules` the copy leaves out.
 */
function writeModule(path: string, design: string): void {
  writePackage(path, {
    name: "@fixture/module",
    version: "1.0.0",
    dependencies: { "@fixture/design": `link:${design.replaceAll("\\", "/")}` },
  });
  const files = {
    "app/page.vue": "<template />\n",
    "app/sub/part.vue": "<template />\n",
    "playground/notes.md": "notes\n",
    "..b/notes.md": "notes\n",
    "..b/node_modules/junk/package.json": '{ "name": "junk" }\n',
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  const links = {
    "app/root": path,
    "app/sub/loop": join(path, "app"),
    "app/shared": join(path, "playground"),
  };
  for (const [link, target] of Object.entries(links)) {
    mkdirSync(dirname(join(path, link)), { recursive: true });
    symlinkSync(target, join(path, link), "junction");
  }
}

/** The files of the module's copy, by native path: no link back up, no `node_modules` of `..b`, no workspace. */
const COPIED_FILES = [
  "..b",
  "..b/notes.md",
  "app",
  "app/page.vue",
  "app/shared",
  "app/shared/notes.md",
  "app/sub",
  "app/sub/part.vue",
  "package.json",
  "playground",
  "playground/notes.md",
].map((file) => normalize(file));

function writeWorkspace(path: string): void {
  writePackage(path, {
    name: "fixture-workspace",
    private: true,
    dependencies: { "@fixture/module": "workspace:*" },
  });
  writeFileSync(
    join(path, "pnpm-workspace.yaml"),
    "packages:\n  - frontend-modules/*\n",
  );
}

/**
 * What verify-source does to the files: a workspace in `TMPDIR`, the module
 * copied into it and installed, removed once read.
 */
async function verifySource(layout: Layout): Promise<InstalledCopy> {
  const parent = temporaryWorkspaceParent(layout.project);
  mkdirSync(parent, { recursive: true });
  const workspace = realpathSync.native(
    mkdtempSync(join(parent, "dms-verify-source-")),
  );
  try {
    writeWorkspace(workspace);
    materializeLayers(workspace, [layout.layer]);
    await installDeps(workspace);
    return installedCopy(workspace, layout.layer);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

/** What prepare-types does to the files: a workspace staged beside `--out`, installed, then put in its place. */
async function prepareTypes(layout: Layout): Promise<void> {
  const { out } = layout.out;
  assert.deepEqual(outputProblems(out, layout.project), []);
  assertOutsideSources(out, runInputs([layout.layer], {}));
  const staging = resetStaging(out);
  writeWorkspace(staging);
  materializeLayers(staging, [layout.layer]);
  await installDeps(staging, undefined, ["--ignore-scripts"]);
  await publishStaging(staging, out);
}

/**
 * The module's copy in a workspace: its files, where the workspace's link to
 * it and its own dependency resolve, and the layout pnpm installed it by.
 */
interface InstalledCopy {
  readonly files: string[];
  readonly linkedCopy: string;
  readonly design: string;
  readonly nodeLinker: JsonValue | undefined;
  readonly publicHoistPattern: JsonValue | undefined;
}

function installedCopy(workspace: string, layer: ResolvedLayer): InstalledCopy {
  const copy = getLayerWorkspacePath(workspace, layer);
  const state = readJson(
    join(workspace, "node_modules", ".pnpm-workspace-state-v1.json"),
  );
  return {
    files: listTree(copy)
      .filter((file) => !file.startsWith("node_modules"))
      .sort(),
    linkedCopy: relative(
      realpathSync.native(workspace),
      realpathSync.native(
        join(workspace, "node_modules", "@fixture", "module"),
      ),
    ),
    design: realpathSync.native(
      join(copy, "node_modules", "@fixture", "design"),
    ),
    nodeLinker: jsonAt(state, "settings", "nodeLinker"),
    publicHoistPattern: jsonAt(state, "settings", "publicHoistPattern"),
  };
}

/** The entries beside `path` that a run named after it: `<path>.next.<pid>` and `<path>.previous.<pid>`. */
function leftovers(path: string): string[] {
  return listNames(dirname(path)).filter((name) =>
    name.startsWith(`${basename(path)}.`),
  );
}

/** The install settings a caller's `.npmrc` exports to the scripts pnpm runs, which pnpm applies when it sees them. */
const FOREIGN_PNPM_SETTINGS = {
  npm_config_node_linker: "hoisted",
  npm_config_shamefully_hoist: "true",
};

/**
 * Keeps the Node processes of an install from writing their compile cache to
 * `TMPDIR`, which a layout puts inside the module the next run copies.
 */
const NO_COMPILE_CACHE = { NODE_DISABLE_COMPILE_CACHE: "1" };

async function withEnv<T>(
  env: Record<string, string>,
  run: () => Promise<T>,
): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const name of Object.keys(process.env))
      if (!Object.hasOwn(saved, name)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

void describe("verify-source and prepare-types, on each pair of layouts, with a caller's NODE_OPTIONS and pnpm settings", () => {
  let preload = "";
  let preloaded = "";
  before(() => {
    const directory = temporaryDirectory("dms-layouts-preload-");
    preload = join(directory, "preload.cjs");
    preloaded = join(directory, "preloaded.log");
    writeFileSync(
      preload,
      `require("node:fs").appendFileSync(${JSON.stringify(preloaded)}, process.argv.join(" ") + "\\n");\n`,
    );
  });
  after(() => {
    for (const directory of otherRoots.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  for (const cell of CELLS) {
    const choices = [cell.project, cell.module, cell.tmpdir, cell.out];
    void it(
      choices.map(({ name }) => name).join(", "),
      {
        skip:
          !hasOtherFilesystem &&
          choices.some(({ onOtherFilesystem }) => onOtherFilesystem) &&
          `no filesystem other than that of ${tmpdir()}`,
      },
      async () => {
        const layout = buildLayout(cell);
        const env = {
          ...FOREIGN_PNPM_SETTINGS,
          ...NO_COMPILE_CACHE,
          NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
          TMPDIR: layout.tmpdir,
          TEMP: layout.tmpdir,
          TMP: layout.tmpdir,
        };
        const verified = await withEnv(env, () => verifySource(layout));
        await withEnv(env, () => prepareTypes(layout));
        await withEnv(env, () => prepareTypes(layout));

        const expected: InstalledCopy = {
          files: COPIED_FILES,
          linkedCopy: join("frontend-modules", "fixture__module"),
          design: layout.design,
          nodeLinker: "isolated",
          publicHoistPattern: [],
        };
        assert.deepEqual(verified, expected);
        assert.deepEqual(installedCopy(layout.out.out, layout.layer), expected);
        assert.equal(realpathSync.native(layout.out.out), layout.out.real);
        assert.ok(existsSync(join(layout.out.real, TYPES_MARKER)));
        assert.deepEqual(
          [...leftovers(layout.out.out), ...leftovers(layout.out.real)],
          [],
        );
        assert.equal(existsSync(preloaded), false, "pnpm ran no preload");
      },
    );
  }
});
