import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

/** The compiled check, since the compiler is what turns an `import()` of the CLI into a `require()`. */
const CHECK = resolve("dist", "verify-source-node-bundles.js");

void it("verifies a dms.server.ts that awaits at its top level, as the server loads it", () => {
  const workspace = temporaryDirectory("dms-server-bundle-");
  const bundle = join(workspace, "dist", "server-modules");
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(workspace, "package.json"), '{ "type": "module" }');
  writeFileSync(
    join(bundle, "server-modules.generated.js"),
    "const loaded = await Promise.resolve(1);\nexport const serverModules = [loaded];\n",
  );
  const script = `require(${JSON.stringify(CHECK)}).checkServerModulesBundle(process.argv[1]).then(console.log)`;
  assert.match(
    execFileSync(process.execPath, ["-e", script, workspace], {
      encoding: "utf8",
    }),
    /^1 server module, /,
  );
});
