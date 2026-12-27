import * as assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { runPrepareTypes } from "../src/commands/prepare-types-action";
import { UsageError } from "../src/common";
import { listNames, listTree, readText } from "./helpers/files";
import { jsonAt, readJson } from "./helpers/json";
import { projectTypeErrors } from "./helpers/type-check";
import {
  assertOutsideSources,
  outputDirectory,
  outputProblems,
  publishStaging,
  resetStaging,
  runInputs,
  writeRelocatedTypes,
} from "../src/prepare-types-output";
import { TYPES_MARKER } from "../src/config";
import { layerTable } from "../src/prepare-types-relocate";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function directory(): string {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dms-prepare-types-")),
  );
  roots.push(root);
  return root;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

/** The files `writeRelocatedTypes` reads from a workspace that holds the copy of each module of `ids`. */
function workspaceFiles(...ids: string[]) {
  return {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { strict: true, skipLibCheck: true },
      files: ["auto-imports.d.ts"],
      include: ["frontend-modules/**/*.ts"],
      exclude: [],
    }),
    "frontend-paths.generated.json": JSON.stringify({
      compilerOptions: { paths: { "@frontend/*": ["./frontend-modules/*"] } },
    }),
    "package.json": JSON.stringify({ name: "workspace", dependencies: {} }),
    "auto-imports.d.ts": "export {};\n",
    ...Object.fromEntries(
      ids.map((id) => [
        `frontend-modules/${id}/package.json`,
        JSON.stringify({ name: id }),
      ]),
    ),
  };
}

function titles(out: string, project = directory()): string[] {
  return outputProblems(out, project).map((problem) => problem.title);
}

void describe("outputProblems", () => {
  void it("accepts a new directory and an empty one", () => {
    const root = directory();
    mkdirSync(join(root, "empty"));
    assert.deepEqual(titles(join(root, "new")), []);
    assert.deepEqual(titles(join(root, "empty")), []);
  });

  void it("refuses a directory with files this command did not write", () => {
    const out = directory();
    writeFileSync(join(out, "notes.md"), "mine\n");
    assert.match(titles(out).join("\n"), /not empty and was not written/);
  });

  void it("accepts a directory this command wrote", async () => {
    const out = join(directory(), "out");
    const staging = resetStaging(out);
    writeFileSync(join(staging, "tsconfig.json"), "{}\n");
    await publishStaging(staging, out);
    assert.deepEqual(titles(out), []);
  });

  void it("refuses a file", () => {
    const out = join(directory(), "file");
    writeFileSync(out, "");
    assert.match(titles(out).join("\n"), /not a directory/);
  });

  void it("refuses a directory under node_modules", () => {
    const out = join(directory(), "node_modules", ".types");
    assert.match(titles(out).join("\n"), /under node_modules/);
  });

  void it("refuses a directory on another drive than the project", () => {
    const problems = outputProblems("D:\\types", "C:\\project", win32);
    assert.match(
      problems.map(({ title }) => title).join("\n"),
      /another drive/,
    );
    assert.deepEqual(outputProblems("c:\\types", "C:\\project", win32), []);
  });
});

void describe("runPrepareTypes", () => {
  void it("refuses a non-empty unmarked directory and writes nothing", async () => {
    const out = directory();
    writeFileSync(join(out, "notes.md"), "mine\n");
    await assert.rejects(runPrepareTypes({ out }), UsageError);
    assert.deepEqual(listNames(out), ["notes.md"]);
  });

  void it("refuses a directory under node_modules and writes nothing", async () => {
    const root = directory();
    const out = join(root, "node_modules", ".types");
    await assert.rejects(runPrepareTypes({ out }), UsageError);
    assert.deepEqual(listNames(root), []);
  });
});

void describe("resetStaging", () => {
  void it("marks an empty sibling of out, dropping what a failed run of an earlier version left, and leaves out as it was", () => {
    const root = directory();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "tsconfig.json"), "{}\n");
    mkdirSync(join(root, "out.next", "node_modules"), { recursive: true });
    writeFileSync(join(root, "out.next", TYPES_MARKER), "{}\n");
    const staging = resetStaging(out);
    assert.deepEqual(listNames(root).sort(), ["out", basename(staging)]);
    assert.deepEqual(listNames(staging), [TYPES_MARKER]);
    assert.deepEqual(listNames(out), ["tsconfig.json"]);
  });

  void it("keeps a sibling it did not write", () => {
    const root = directory();
    mkdirSync(join(root, "out.next"));
    writeFileSync(join(root, "out.next", "notes.md"), "mine\n");
    resetStaging(join(root, "out"));
    assert.deepEqual(listNames(join(root, "out.next")), ["notes.md"]);
  });
});

void describe("publishStaging", () => {
  void it("puts the staged set in place of out and leaves no sibling", async () => {
    const root = directory();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, TYPES_MARKER), "{}\n");
    writeFileSync(join(out, "stale.d.ts"), "");
    const staging = resetStaging(out);
    writeFileSync(join(staging, "tsconfig.json"), "{}\n");
    await publishStaging(staging, out);
    assert.deepEqual(listNames(out).sort(), [TYPES_MARKER, "tsconfig.json"]);
    assert.deepEqual(listNames(root), ["out"]);
  });

  void it("points the links that name the staged set by its absolute path into out", async () => {
    const root = directory();
    const outside = directory();
    const out = join(root, "out");
    const staging = resetStaging(out);
    const store = join(staging, "node_modules", ".pnpm", "dep", "node_modules");
    mkdirSync(join(store, "dep"), { recursive: true });
    writeFileSync(join(store, "dep", "index.d.ts"), "export {};\n");
    symlinkSync(
      join(store, "dep"),
      join(staging, "node_modules", "dep"),
      "junction",
    );
    symlinkSync(outside, join(staging, "node_modules", "local"), "junction");
    await publishStaging(staging, out);
    assert.deepEqual(listNames(join(out, "node_modules", "dep")), [
      "index.d.ts",
    ]);
    assert.equal(
      realpathSync.native(join(out, "node_modules", "local")),
      outside,
    );
  });
});

const OUTPUT = join(__dirname, "..", "src", "prepare-types-output.ts");
const RACERS = 4;
const ROUNDS = 25;
const DECLARATIONS = 20;

/** The arguments of a Node.js process that runs `script` with the functions a run stages and publishes with. */
function runArguments(script: string): string[] {
  return [
    "--import",
    "tsx",
    "-e",
    `
    const fs = require("node:fs");
    const { join } = require("node:path");
    const { publishStaging, resetStaging } = require(${JSON.stringify(OUTPUT)});
    async function run(out, name) {
      const staging = resetStaging(out);
      for (let file = 0; file < ${DECLARATIONS}; file++) {
        fs.mkdirSync(join(staging, String(file)));
        fs.writeFileSync(join(staging, String(file), "index.d.ts"), name);
      }
      await publishStaging(staging, out);
    }
    (async () => { ${script} })().catch((error) => {
      console.error(error);
      process.exit(1);
    });`,
  ];
}

/** The distinct contents of the declarations at `out`, which one run writes all alike. */
function writers(out: string): string[] {
  return [
    ...new Set(
      Array.from({ length: DECLARATIONS }, (_, file) =>
        readText(join(out, String(file), "index.d.ts")),
      ),
    ),
  ];
}

void describe("runs on one --out", () => {
  void it("all succeed when they run at the same time, and leave the whole set of one of them", async () => {
    const root = directory();
    const out = join(root, "out");
    const script = `
      for (let round = 0; round < ${ROUNDS}; round++)
        await run(${JSON.stringify(out)}, process.pid + "-" + round);`;
    await Promise.all(
      Array.from({ length: RACERS }, () =>
        promisify(execFile)(process.execPath, runArguments(script)),
      ),
    );
    assert.equal(writers(out).length, 1);
    assert.deepEqual(listNames(root), ["out"]);
  });

  void it("succeed after runs that were killed while they staged and while they published, and remove what those left", async () => {
    const root = directory();
    const out = join(root, "out");
    const die = 'process.kill(process.pid, "SIGKILL");';
    const killed = [
      `await run(${JSON.stringify(out)}, "first");`,
      `resetStaging(${JSON.stringify(out)}); ${die}`,
      `const { renameSync } = fs;
       fs.renameSync = (from, to) => { renameSync(from, to); ${die} };
       await run(${JSON.stringify(out)}, "second");`,
    ].map((script) => spawnSync(process.execPath, runArguments(script)).status);
    assert.deepEqual(
      killed.map((status) => status === 0),
      [true, false, false],
    );
    assert.notDeepEqual(listNames(root), ["out"]);
    const { stderr } = await promisify(execFile)(
      process.execPath,
      runArguments(`await run(${JSON.stringify(out)}, "last");`),
    );
    assert.equal(stderr, "");
    assert.deepEqual(writers(out), ["last"]);
    assert.deepEqual(listNames(root), ["out"]);
  });
});

void describe("assertOutsideSources", () => {
  void it("refuses an output that holds a source tree", () => {
    const out = directory();
    const source = join(out, "module");
    assert.throws(
      () => assertOutsideSources(out, [{ label: "m", path: source }]),
      /holds the sources/,
    );
    assert.doesNotThrow(() =>
      assertOutsideSources(join(source, ".types"), [
        { label: "m", path: source },
      ]),
    );
  });

  void it("refuses an output that is the source tree itself", () => {
    const out = directory();
    assert.throws(
      () => assertOutsideSources(out, [{ label: "m", path: out }]),
      /holds the sources/,
    );
  });

  void it("reads an output under a linked folder by its real path, and keeps a link as the output", () => {
    const real = realpathSync.native(directory());
    const linked = join(real, "linked");
    symlinkSync(real, linked, "junction");
    assert.equal(outputDirectory(join(linked, "types")), join(real, "types"));
    assert.equal(outputDirectory(linked), linked);
  });

  void it("resolves symlinks on both sides", () => {
    const root = directory();
    const source = join(root, "module");
    mkdirSync(source);
    const outLink = join(directory(), "out");
    symlinkSync(root, outLink);
    const sourceLink = join(directory(), "module");
    symlinkSync(source, sourceLink);
    assert.throws(
      () => assertOutsideSources(outLink, [{ label: "m", path: source }]),
      /holds the sources/,
    );
    assert.throws(
      () => assertOutsideSources(root, [{ label: "m", path: sourceLink }]),
      /holds the sources/,
    );
  });

  void it("reads a directory whose name starts with two dots as inside", () => {
    const out = directory();
    assert.throws(
      () =>
        assertOutsideSources(out, [{ label: "m", path: join(out, "..mod") }]),
      /holds the sources/,
    );
    assert.doesNotThrow(() =>
      assertOutsideSources(out, [{ label: "m", path: join(out, "..", "m") }]),
    );
  });
});

void describe("layerTable", () => {
  void it("names each source by its real path, not the symlink it was given as", () => {
    const real = join(directory(), "frontend-vue");
    mkdirSync(real);
    const link = join(directory(), "installed");
    symlinkSync(real, link);
    const out = directory();
    assert.deepEqual(
      layerTable(out, [
        { path: link, packageName: "@scope/core" },
        { path: join(out, "copy"), sourcePath: link, packageName: "shop" },
        { path: real },
      ]).map(({ id, source }) => [id, source]),
      [
        ["scope__core", real],
        ["shop", real],
      ],
    );
  });
});

void describe("runInputs", () => {
  void it("lists a module without a package name and every local package", () => {
    assert.deepEqual(
      runInputs(
        [
          { path: "/copy/a", sourcePath: "/src/a", packageName: "a" },
          { path: "/src/unnamed" },
        ],
        { probe: "/pkg/probe" },
      ),
      [
        { label: "a", path: "/src/a" },
        { label: "/src/unnamed", path: "/src/unnamed" },
        { label: "probe", path: "/pkg/probe" },
      ],
    );
  });
});

void describe("writeRelocatedTypes", () => {
  void it("removes the files that name the copies or the project by their absolute path, and writes none that names the output", () => {
    const project = directory();
    const source = join(project, "shop");
    const out = join(project, ".dms-types");
    const copy = join(out, "frontend-modules", "shop");
    mkdirSync(source, { recursive: true });
    mkdirSync(copy, { recursive: true });
    writeTree(out, {
      ...workspaceFiles("shop"),
      "generated-frontend-modules.json": JSON.stringify({ root: copy }),
      "generated-project.json": JSON.stringify({ root: project }),
      "sfc-global-types.generated.d.ts": `declare type Row = import(${JSON.stringify(copy)}).Row;\n`,
    });
    writeRelocatedTypes(out, [{ path: source, packageName: "shop" }])(project);
    const written = listTree(out).filter((file) => /\.(json|ts)$/.test(file));
    assert.ok(!written.includes("generated-frontend-modules.json"));
    assert.ok(!written.includes("generated-project.json"));
    assert.ok(!written.includes("sfc-global-types.generated.d.ts"));
    assert.deepEqual(
      written.filter((file) => readText(join(out, file)).includes(project)),
      [],
    );
    assert.deepEqual(
      jsonAt(
        readJson(join(out, "tsconfig.json")),
        "compilerOptions",
        "rootDirs",
      ),
      ["..", "./vue-declarations"],
    );
  });

  void it("lets a config that lists its own files and include import the modules declared in app/build/types by each layer, or by a module with no layers", () => {
    const project = directory();
    const shop = join(project, "shop");
    const plain = join(project, "plain");
    const out = join(project, ".dms-types");
    const consumer = join(project, "consumer");
    const declaration = (name: string) =>
      `declare module "virtual:${name}" {\n  const value: string;\n  export default value;\n}\n`;
    writeTree(shop, {
      "layers/brand/app/build/types/virtual-brand.d.ts": declaration("brand"),
      "layers/design/app/build/types/virtual-design.d.ts":
        declaration("design"),
    });
    writeTree(plain, {
      "app/build/types/virtual-plain.d.ts": declaration("plain"),
    });
    writeTree(out, {
      ...workspaceFiles("shop", "plain"),
      "node_modules/vite/client.d.ts": "export {};\n",
    });
    writeTree(consumer, {
      "tsconfig.json": JSON.stringify({
        extends: "../.dms-types/tsconfig.json",
        files: ["../.dms-types/types.d.ts"],
        include: ["index.ts"],
      }),
      "index.ts":
        'import brand from "virtual:brand";\nimport design from "virtual:design";\nimport plain from "virtual:plain";\n\nexport const values: string[] = [brand, design, plain];\n',
    });
    writeRelocatedTypes(out, [
      { path: shop, packageName: "shop" },
      { path: plain, packageName: "plain" },
    ])(project);
    assert.deepEqual(projectTypeErrors(join(consumer, "tsconfig.json")), []);
  });
});
