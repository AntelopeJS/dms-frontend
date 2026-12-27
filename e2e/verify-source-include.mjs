/**
 * The journey of `verify-source --include` and `--include-tsconfig`: files of the project type-checked
 * apart from the modules, with their auto-imports.
 *
 * @packageDocumentation
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { observe } from "./cli-run.mjs";
import { projectFolder, writeProject } from "./verify-source-fixtures.mjs";
import { verify } from "./verify-source-run.mjs";
import { standalone } from "./standalone.mjs";

/** @typedef {import("./cli-run.mjs").Context} Context */

/**
 * @param {Context} ctx The journey
 * @param {string} name The project folder
 * @param {Record<string, string>} tests The files of its tests folder
 * @param {Parameters<typeof writeProject>[1]} [module] Variations of its module
 * @returns {ReturnType<typeof writeProject>} The project and its module root
 */
function withTests(ctx, name, tests, module) {
  const fixture = writeProject(projectFolder(ctx, name), module);
  mkdirSync(join(fixture.project, "tests"), { recursive: true });
  for (const [file, text] of Object.entries(tests)) writeFileSync(join(fixture.project, "tests", file), text);
  return fixture;
}

export const journeys = [
  {
    id: "verify-source-include",
    title: "--include type-checks files of the project apart from the modules, with their auto-imports and Node.js types: correct CommonJS tests pass, and a test with a type error fails naming its file",
    entryPoint: "ajs dms verify-source --include 'tests/*.cjs' from projects whose tests require Node.js modules and use an auto-import",
    ...standalone,
    async run(/** @type {Context} */ ctx) {
      const correct = 'const { join } = require("node:path");\nconst count = ref(1);\nmodule.exports = { file: join("a", "b"), doubled: () => count.value * 2 };\n';
      const wrong = "/** @type {string} */\nconst label = ref(1).value;\nmodule.exports = { label };\n";
      const pass = await verify(ctx, withTests(ctx, "include-pass", { "correct.test.cjs": correct }).project, ["--include", "tests/*.cjs"]);
      const fail = await verify(ctx, withTests(ctx, "include-fail", { "correct.test.cjs": correct, "wrong.test.cjs": wrong }).project, ["--include", "tests/*.cjs"]);
      observe(ctx, "included files", { pass, fail }, [
        ctx.equal("a correct test passes the type check", [pass.code, pass.stderr.includes("✔ Included files type check passed")], [0, true]),
        ctx.equal("a test with a type error fails the run", [fail.code, fail.stderr.includes("✖ Included files type check failed · 1 error")], [1, true]),
        ctx.holds("the failure names the test from the project, with line and column, and what is wrong", fail.stderr.includes("✖ ./tests/wrong.test.cjs:2:7  TS2322") && fail.stderr.includes("Type 'number' is not assignable to type 'string'."), fail.stderr),
      ]);
    },
  },
  {
    id: "verify-source-include-tsconfig",
    title: "--include-tsconfig type-checks its files with the compiler options of that tsconfig: a test stubbing an auto-import leaves the modules' type check alone, and a test with a type error fails naming its file",
    entryPoint: "ajs dms verify-source --include-tsconfig tests/tsconfig.json from a project whose tests require Node.js modules, the module's code and stub an auto-import",
    ...standalone,
    async run(/** @type {Context} */ ctx) {
      const tsconfig = JSON.stringify({
        compilerOptions: { allowJs: true, strict: true, noImplicitAny: false, types: ["node"], module: "preserve", moduleResolution: "bundler", allowImportingTsExtensions: true },
        include: ["./**/*.cjs"],
      });
      const stub = 'globalThis.ref = () => ({ value: "stub" });\n';
      const appCode =
        '// @ts-check\nconst { builtinModules } = require("node:module");\nconst { double } = require("../frontend-vue/app/utils/count.ts");\n/** @type {number} */\nconst four = double(2);\n/** @type {number} */\nconst builtins = builtinModules.length;\nfunction same(value) {\n  return value;\n}\nmodule.exports = { four, builtins, same };\n';
      const wrongNode = '// @ts-check\n/** @type {string} */\nconst label = require("node:module").builtinModules.length;\nmodule.exports = { label };\n';
      const ownConfig = await verify(
        ctx,
        withTests(
          ctx,
          "include-tsconfig",
          { "tsconfig.json": tsconfig, "stub.test.cjs": stub, "app-code.test.cjs": appCode, "wrong.test.cjs": wrongNode },
          { files: { "app/utils/count.ts": "export function double(value: number): number {\n  return ref(value).value * 2;\n}\n" } },
        ).project,
        ["--include-tsconfig", "tests/tsconfig.json"],
      );
      observe(ctx, "files of a tsconfig", ownConfig, [
        ctx.holds("a test stubbing the auto-import ref leaves the module's code that calls it type-checking", ownConfig.stderr.includes("✔ Type check passed"), ownConfig.stderr),
        ctx.holds(
          "with --include-tsconfig, its files and options apply: a test requiring the module's code and Node.js modules, with an untyped parameter its noImplicitAny allows, passes, and only the wrong test fails",
          ownConfig.code === 1 && ownConfig.stderr.includes("✖ Included files type check failed · 1 error") && ownConfig.stderr.includes("✖ ./tests/wrong.test.cjs:3:7  TS2322"),
          ownConfig.stderr,
        ),
      ]);
    },
  },
];
