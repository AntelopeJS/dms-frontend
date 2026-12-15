import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { createServer, moduleRunnerTransform, type ViteDevServer } from "vite";
import {
  ESModulesEvaluator,
  type FetchFunctionOptions,
  ModuleRunner,
} from "vite/module-runner";
import vue from "@vitejs/plugin-vue";
import ui from "nuxt-ui-auto-imports/vite";
import { isCallable, isObjectLike, isText } from "./helpers/guards";

/**
 * What the fixture's `mount.ts` runs inside the real shell: it sets up one
 * module, the one that wraps `UApp` when `wrapped`, then mounts the shell on
 * `path` with a page that raises a toast whose action is "Open".
 */
const MOUNT = `
import { createApp, defineComponent, h } from "vue";
import { createHead } from "@unhead/vue/client";
import UTheme from "@nuxt/ui/components/Theme.vue";
import { useToast } from "@nuxt/ui/composables/useToast";
import { configureDmsApp, resolveDmsInertiaPage } from "./app-runtime";
import {
  createDmsFrontendRuntime,
  setDmsServerRuntimeResolver,
  setupFrontendModules,
  useDmsRoute,
} from "./frontend-module";

const studioTheme = defineComponent({
  setup(_, { slots }) {
    const route = useDmsRoute();
    return () =>
      route.path.startsWith("/studio")
        ? h(UTheme, { props: { button: { variant: "soft" } } }, { default: () => slots.default?.() })
        : slots.default?.();
  },
});

const page = defineComponent({
  setup() {
    useToast().add({ id: "mockup", title: "Mockup created", orientation: "horizontal", actions: [{ label: "Open" }] });
    return () => h("p", "page");
  },
});

export async function mountPage(path, wrapped) {
  await setupFrontendModules(
    wrapped
      ? [{ name: "studio", options: { public: {} }, module: { setup: (sdk) => sdk.registerAppWrapper(studioTheme) } }]
      : [],
  );
  const layout = (await resolveDmsInertiaPage()).layout;
  const props = { path, page: {}, user: { language: "en" }, session: { accountId: "a", updatedAt: 1 } };
  const app = createApp({ render: () => h(layout, props, { default: () => h(page) }) });
  const runtime = createDmsFrontendRuntime(undefined, {}, true);
  runtime.route.fullPath = path;
  setDmsServerRuntimeResolver(() => runtime);
  await configureDmsApp({ app, head: createHead(), initialPageProps: props, initialPageUrl: path, inertiaPlugin: { install() {} }, runtime });
  app.mount("#app");
  let button;
  for (let tries = 0; tries < 300 && !button; tries++) {
    await new Promise((done) => setTimeout(done, 10));
    button = document.querySelector("[data-slot=viewport] button");
  }
  const classes = button?.className ?? "";
  app.unmount();
  return classes;
}
`;

interface Mount {
  mountPage(path: string, wrapped: boolean): Promise<string>;
}

function isMount(value: unknown): value is Mount {
  return (
    isObjectLike(value) && "mountPage" in value && isCallable(value.mountPage)
  );
}

/** The jsdom window as globals, which Nuxt UI, Reka UI and Inertia read. */
function exposeWindow(): void {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div id="app"></div><div id="dms-overlays"></div></body></html>',
    { pretendToBeVisual: true, url: "http://localhost/" },
  );
  window.performance.getEntriesByType = () => [];
  Object.assign(globalThis, {
    __VUE_OPTIONS_API__: true,
    __VUE_PROD_DEVTOOLS__: false,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  });
  for (const [key, property] of Object.entries(
    Object.getOwnPropertyDescriptors(window),
  ))
    if (!Object.hasOwn(globalThis, key) || /Event(Target)?$/.test(key))
      Object.defineProperty(
        globalThis,
        key,
        property.get || property.set
          ? {
              configurable: true,
              get: property.get?.bind(window),
              set: property.set?.bind(window),
            }
          : { ...property, configurable: true },
      );
}

/** The arguments of the runner's request for a module. */
type FetchModuleArguments = [
  id: string,
  importer?: string,
  options?: FetchFunctionOptions,
];

interface ModuleRequest {
  name: string;
  data: unknown[];
}

function isModuleRequest(value: unknown): value is ModuleRequest {
  return (
    isObjectLike(value) &&
    "name" in value &&
    isText(value.name) &&
    "data" in value &&
    Array.isArray(value.data)
  );
}

function isFetchModuleArguments(data: unknown[]): data is FetchModuleArguments {
  const [id, importer, options] = data;
  return (
    isText(id) &&
    (importer === undefined || isText(importer)) &&
    (options === undefined || isObjectLike(options))
  );
}

/**
 * Runs modules as a browser does: Vite compiles single-file components for
 * the server only through `ssrLoadModule`, and a server render draws no toast.
 */
function browserRunner(server: ViteDevServer): ModuleRunner {
  return new ModuleRunner(
    {
      hmr: false,
      transport: {
        invoke: async (payload) => {
          if (payload.type !== "custom") throw new Error(payload.type);
          const request: unknown = payload.data;
          if (!isModuleRequest(request)) throw new Error("unknown request");
          const { name, data } = request;
          if (name === "getBuiltins") return { result: [] };
          if (name !== "fetchModule" || !isFetchModuleArguments(data))
            throw new Error(name);
          const result = await server.environments.client.fetchModule(...data);
          if ("code" in result) {
            const transformed = await moduleRunnerTransform(
              result.code,
              null,
              result.url,
              result.code,
            );
            if (transformed) result.code = transformed.code;
          }
          return { result };
        },
      },
    },
    new ESModulesEvaluator(),
  );
}

/** The shell, loaded from a copy of the template into a browser-like runner. */
async function loadMount() {
  const workspace = realpathSync(mkdtempSync(resolve(".app-wrapper-")));
  let server: ViteDevServer | undefined;
  let runner: ModuleRunner | undefined;
  const close = async () => {
    await runner?.close();
    await server?.close();
    rmSync(workspace, { recursive: true, force: true });
  };
  try {
    cpSync("templates/vue", workspace, { recursive: true });
    writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
    writeFileSync(join(workspace, "frontend-paths.generated.json"), "{}");
    writeFileSync(
      join(workspace, "locales.generated.ts"),
      'export const localeMessages={en:{}};export const supportedLocales=["en"];export const catalogLocale=(locale)=>locale.slice(0,2);export const loadLocaleMessages=async(locale)=>({locale});export const syncLocaleMessages=()=>{};',
    );
    writeFileSync(join(workspace, "mount.ts"), MOUNT);
    exposeWindow();
    server = await createServer({
      root: workspace,
      configFile: false,
      logLevel: "error",
      appType: "custom",
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, hmr: false },
      resolve: {
        alias: [
          {
            find: /^@nuxt\/ui\/(?!vue-plugin)/,
            replacement: "nuxt-ui-auto-imports/",
          },
        ],
      },
      plugins: [
        vue(),
        ui({ router: "inertia", autoImport: false, components: false }),
      ],
    });
    runner = browserRunner(server);
    const mount: unknown = await runner.import("/mount.ts");
    assert.ok(isMount(mount), "the fixture exports mountPage");
    return { mount, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function classTokens(classes: string): string[] {
  assert.notEqual(classes, "", "the toast drew its action");
  return classes.split(/\s+/);
}

void describe("Wrapping UApp from a frontend module", () => {
  let fixture: Awaited<ReturnType<typeof loadMount>>;
  before(async () => {
    fixture = await loadMount();
  });
  after(() => fixture.close());

  void it("leaves a toast action on Nuxt UI's defaults when no module wraps UApp", async () => {
    const tokens = classTokens(
      await fixture.mount.mountPage("/studio/a", false),
    );
    assert.ok(tokens.includes("bg-primary"), "the action is solid");
    assert.ok(!tokens.includes("bg-primary/10"));
  });

  void it("gives the toaster the theme of a wrapper rendered around UApp", async () => {
    const tokens = classTokens(
      await fixture.mount.mountPage("/studio/a", true),
    );
    assert.ok(tokens.includes("bg-primary/10"), "the action is soft");
    assert.ok(!tokens.includes("bg-primary"));
  });

  void it("keeps the platform's defaults where the wrapper does not theme", async () => {
    const tokens = classTokens(await fixture.mount.mountPage("/reports", true));
    assert.ok(tokens.includes("bg-primary"), "the action is solid");
    assert.ok(!tokens.includes("bg-primary/10"));
  });
});
