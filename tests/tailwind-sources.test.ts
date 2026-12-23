import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { Scanner } from "@tailwindcss/oxide";
import { copyStaticTemplates, writeDmsMainCss } from "../src/common";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * The words a Tailwind entry stylesheet of the workspace finds by itself, as
 * the one a module imports does.
 */
function scannedCandidates(workspace: string): string[] {
  const scanner = new Scanner({
    sources: [{ base: workspace, pattern: "**/*", negated: false }],
  });
  return scanner.scan();
}

void describe("Tailwind's automatic source detection", () => {
  void it("leaves dependencies and builds out when the project's git ignores the workspace", () => {
    const project = temporaryDirectory("dms-tailwind-sources-");
    execFileSync("git", ["init", "--quiet", project]);
    write(join(project, ".gitignore"), ".dms-frontend\n");
    const workspace = join(project, ".dms-frontend");
    mkdirSync(workspace);
    copyStaticTemplates(workspace);
    writeDmsMainCss(workspace, []);
    write(join(workspace, "node_modules/dependency/index.js"), "in-dependency");
    write(join(workspace, "dist/client/assets/page.js"), "in-earlier-build");
    write(join(workspace, "page.vue"), "in-workspace");

    const candidates = scannedCandidates(workspace);

    assert.ok(candidates.includes("in-workspace"));
    assert.ok(!candidates.includes("in-dependency"));
    assert.ok(!candidates.includes("in-earlier-build"));
  });
});
