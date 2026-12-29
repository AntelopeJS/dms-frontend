import { join } from "node:path";
import type { ViteDevServer } from "vite";
import type { renderDmsPage } from "../../templates/vue/ssr-renderer.ts";
import { templateModule } from "./template-copy";

/** What a development server loads from the workspace's `ssr-renderer.ts`. */
export interface ServerRenderer {
  renderDmsPage: typeof renderDmsPage;
}

/** The workspace's server renderer, as `server` loads it. */
export async function loadServerRenderer(
  server: ViteDevServer,
): Promise<ServerRenderer> {
  return templateModule(server, "ssr-renderer.ts");
}

/** Starts a middleware-mode Vite dev server in `workspace` with `@nuxt/ui/*` stubbed to `ui-stub.ts`. */
export async function startFixtureViteServer(
  workspace: string,
): Promise<ViteDevServer> {
  const { createServer } = await import("vite");
  const { default: vue } = await import("@vitejs/plugin-vue");
  const uiStub = join(workspace, "ui-stub.ts");
  return createServer({
    root: workspace,
    configFile: false,
    logLevel: "silent",
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false },
    plugins: [
      {
        name: "fixture-ui",
        resolveId: (id) => (id.startsWith("@nuxt/ui/") ? uiStub : null),
      },
      vue(),
    ],
  });
}
