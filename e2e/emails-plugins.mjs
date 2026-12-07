import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, scratch, observe } from "./cli-run.mjs";
import { buildProjectFolder, writeBuildProject } from "./build-project.mjs";
import { RENDER_SECRET, serve, whileServing } from "./build-server.mjs";
import { parseJson, textAt } from "./json.mjs";
import { startFakeBackend } from "./proxy-satellite.mjs";
import { fakeAuthBackend } from "./proxy-signin.mjs";
import { serviceToken } from "./web.mjs";
import { standalone } from "./standalone.mjs";

/** @typedef {import("./cli-run.mjs").Context} Context */

const BUILD_TIMEOUT_MS = 900_000;
const ACCENT = "#b4532a";
const BUILD_DECLARATION = `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineDmsFrontendBuild } from "#dms/frontend-build";

export default defineDmsFrontendBuild((build) => {
  build.registerVitePlugins(({ projectRoot }) => [
    {
      name: "fx-design",
      resolveId: (id: string) => (id === "virtual:fx-design" ? "\\0virtual:fx-design" : null),
      load: (id: string) =>
        id === "\\0virtual:fx-design"
          ? \`export default \${JSON.stringify({ projectRoot, ...JSON.parse(readFileSync(join(projectRoot, "design", "fx.json"), "utf8")) })};\`
          : null,
    },
  ]);
});
`;
const EMAIL_ENTRY = `export const serverEmailTemplates = { "./emails/Design.vue": () => import("./emails/Design.vue") };
`;
const LAYER_CONFIG = `import design from "virtual:fx-design";

export default defineDmsAppConfig({ fxDesign: { accent: design.accent } });
`;
const TEMPLATE = `<script setup lang="ts">
import design from "virtual:fx-design";
const config = useDmsAppConfig();
</script>

<template>
  <EBody>
    <p>root={{ design.projectRoot }} accent={{ design.accent }} config={{ config.fxDesign.accent }}</p>
  </EBody>
</template>
`;

/**
 * @param {string} url The frontend server
 * @returns {Promise<string>} The HTML of the Design e-mail template it renders
 */
async function renderDesign(url) {
  const response = await fetch(`${url}/api/html/render`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-dms-service-token": serviceToken(RENDER_SECRET) },
    body: JSON.stringify({ templateName: "Design", props: {} }),
  });
  return textAt(parseJson(await response.text()), "html") ?? "";
}

export const journeys = [
  {
    id: "a-module-vite-plugin-builds-the-e-mails-from-the-project-root",
    title: "an e-mail template and a layer app config import a module that a frontend module's Vite plugin provides, and the plugin reads the project's design/ from the project root registerVitePlugins gives it",
    entryPoint: "ajs dms build --project on a project whose module registers a Vite plugin in dms.frontend.build.ts, then POST /api/html/render on the served build",
    ...standalone,
    async run(/** @type {Context} */ ctx) {
      const project = writeBuildProject(buildProjectFolder(ctx, "email-plugins"), {
        files: { "dms.frontend.build.ts": BUILD_DECLARATION, "dms.email.ts": EMAIL_ENTRY, "app/app.config.ts": LAYER_CONFIG, "emails/Design.vue": TEMPLATE },
      });
      mkdirSync(join(project.project, "design"), { recursive: true });
      writeFileSync(join(project.project, "design", "fx.json"), JSON.stringify({ accent: ACCENT }));
      const workspace = join(scratch(ctx, "ws"), "workspace");
      const built = await runCli(ctx, ["build", "--project", project.project, "--workspace", workspace], { cwd: scratch(ctx, "cwd"), home: ctx.state.home, timeoutMs: BUILD_TIMEOUT_MS });
      const { handler } = fakeAuthBackend();
      const backend = await startFakeBackend(handler);
      try {
        const html = await whileServing(await serve(ctx, backend.url, { project: false, cwd: project.project, args: ["--workspace", workspace] }), (server) => renderDesign(server.url.replace(/\/$/, "")));
        const shown = html.slice(html.indexOf("<p>"), html.indexOf("</p>") + 4);
        observe(ctx, "an e-mail fed by a module's Vite plugin", { built: built.code, shown }, [
          ctx.equal("the project builds", built.code, 0),
          ctx.holds("the template reads the plugin's module, built from the project's design/ at the project root", html.includes(`root=${project.project} accent=${ACCENT}`), shown),
          ctx.holds("the layer app config reads it too, in the e-mail bundle", html.includes(`config=${ACCENT}</p>`), shown),
        ]);
      } finally {
        await backend.close();
      }
    },
  },
];
