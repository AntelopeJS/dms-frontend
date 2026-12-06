import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  materializeLayers,
  type ResolvedLayer,
  writeFrontendModuleRegistry,
  writeProjectRoot,
} from "../src/common";
import { isFunction, isObjectLike, isText } from "./helpers/guards";
import { copyEmailRendererFiles } from "./helpers/templates";

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const BUILD_DECLARATION = `import { defineDmsFrontendBuild } from "#dms/frontend-build";

export default defineDmsFrontendBuild((build) => {
  build.registerVitePlugins(({ projectRoot }) => [
    {
      name: "shop-design",
      resolveId: (id: string) =>
        id === "virtual:shop-design" ? "\\0virtual:shop-design" : null,
      load: (id: string) =>
        id === "\\0virtual:shop-design"
          ? \`export default \${JSON.stringify(projectRoot)};\`
          : null,
    },
  ]);
});
`;

const TEMPLATE = `<script setup lang="ts">
import projectRoot from "virtual:shop-design";
</script>
<template><p>{{ projectRoot }}</p></template>`;

void it("builds e-mails with the Vite plugins the modules register, given the recorded project root", async () => {
  const workspace = mkdtempSync(resolve(".email-vite-plugins-"));
  try {
    const project = join(workspace, "project");
    const shop: ResolvedLayer = {
      path: join(workspace, "sources", "shop"),
      packageName: "@fixture/shop",
      priority: 1,
    };
    writeFile(
      join(shop.path, "package.json"),
      JSON.stringify({ name: shop.packageName, type: "module" }),
    );
    writeFile(join(shop.path, "i18n", "locales", "shop-en-GB.json"), "{}");
    writeFile(join(shop.path, "dms.frontend.build.ts"), BUILD_DECLARATION);
    writeFile(
      join(shop.path, "dms.email.ts"),
      'export const serverEmailTemplates = import.meta.glob("./Design.vue");\n',
    );
    writeFile(join(shop.path, "Design.vue"), TEMPLATE);
    writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
    materializeLayers(workspace, [shop]);
    writeFrontendModuleRegistry(workspace, [shop]);
    writeProjectRoot(workspace, project);
    copyEmailRendererFiles(workspace);
    execFileSync(
      process.execPath,
      [
        resolve("node_modules/vite/bin/vite.js"),
        "build",
        "--config",
        "vite.email.config.ts",
        "--logLevel",
        "error",
      ],
      { cwd: workspace, stdio: "pipe" },
    );

    const emailRenderer: unknown = await import(
      pathToFileURL(join(workspace, "dist", "server", "email-renderer.js")).href
    );
    assert.ok(
      isObjectLike(emailRenderer) &&
        "renderEmail" in emailRenderer &&
        isFunction(emailRenderer.renderEmail),
      "the build exports renderEmail",
    );
    const html: unknown = await emailRenderer.renderEmail("Design", {});
    assert.ok(isText(html), "the email renders to text");
    assert.ok(html.includes(`<p>${project}</p>`), html);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
