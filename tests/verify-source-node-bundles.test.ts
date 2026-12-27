import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { checkEmailContracts } from "../src/verify-source-node-bundles";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

function builtWorkspace(files: Record<string, string>): string {
  const workspace = temporaryDirectory("dms-node-bundles-");
  const written = { "package.json": '{ "type": "module" }', ...files };
  for (const [file, content] of Object.entries(written)) {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    writeFileSync(join(workspace, file), content);
  }
  return workspace;
}

/** An e-mail build whose bundle holds the component at `source`. */
function emailBuild(source: string): string {
  return builtWorkspace({
    "dist/server/locales/en.json": "{}",
    "dist/server/.vite/manifest.json": JSON.stringify({
      [source]: { file: "email-renderer.js", src: source },
    }),
    "dist/server/email-renderer.js":
      "export const renderEmail = (name, props) => " +
      '`<!doctype html><meta charset="utf-8"/>images/antelope-logo/light.svg ${Object.values(props)}`;',
  });
}

void describe("The e-mail contracts", () => {
  void it("hold for an e-mail named after a table, and not for the dashboard's tables", async () => {
    await assert.doesNotReject(
      checkEmailContracts(
        emailBuild("frontend-modules/shop/app/emails/OrderTable.vue"),
      ),
    );
    for (const folder of ["components/table", "composables/table-view"])
      await assert.rejects(
        checkEmailContracts(
          emailBuild(`frontend-modules/dms/layers/dms-ui/app/${folder}/x.ts`),
        ),
        /browser-only modules/,
      );
  });
});
