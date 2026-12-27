import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { listTsconfigFiles } from "../src/tsconfig-files";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

void it("lists more files than fit in Node's default 1 MiB of output", async () => {
  const workspace = temporaryDirectory("dms-tsconfig-files-");
  copyFileSync(
    resolve("templates/vue/tsconfig-files.mjs"),
    join(workspace, "tsconfig-files.mjs"),
  );
  symlinkSync(
    realpathSync.native("node_modules"),
    join(workspace, "node_modules"),
    "junction",
  );
  const folder = join(workspace, "d".repeat(100), "e".repeat(100));
  mkdirSync(folder, { recursive: true });
  const names = Array.from({ length: 5_000 }, (_, index) => `${index}.ts`);
  for (const name of names) writeFileSync(join(folder, name), "");
  writeFileSync(join(workspace, "tsconfig.json"), '{ "include": ["**/*.ts"] }');

  const files = await listTsconfigFiles(workspace, "tsconfig.json");

  assert.equal(files.length, names.length);
});
