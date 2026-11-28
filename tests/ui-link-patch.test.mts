import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ViteDevServer } from "vite";
import { type Component, createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";

/**
 * The Inertia Link of the installed Nuxt UI, which the root install patches
 * with `templates/vue/patches/@nuxt__ui@<version>.patch` like the workspace.
 */
const LINK = join(
  realpathSync("node_modules/nuxt-ui-auto-imports"),
  "dist/runtime/vue/overrides/inertia/Link.vue",
);

/**
 * What the Link reads from outside Nuxt UI: Inertia's page, the app config and
 * the theme. They sit in the repository, where they resolve its `vue`.
 */
const STUBS = {
  "inertia.mjs": `import { defineComponent, h, reactive } from "vue";
export const page = reactive({ url: "/" });
export const usePage = () => page;
export const Link = defineComponent({
  props: { href: String },
  setup: (props, { slots }) => () => h("a", { href: props.href }, slots.default?.()),
});
`,
  "imports.mjs": "export const useAppConfig = () => ({ ui: {} });\n",
  "app-config.mjs": "export default { ui: {} };\n",
  "link-theme.mjs":
    'export default { base: "", variants: { active: { true: "", false: "" }, disabled: { true: "" } } };\n',
} satisfies Record<string, string>;

let stubs: string;
let server: ViteDevServer;
let ULink: Component;
let page: { url: string };

before(async () => {
  stubs = realpathSync(mkdtempSync(resolve(".ui-link-patch-")));
  for (const [name, content] of Object.entries(STUBS)) {
    const path = join(stubs, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const [{ createServer }, { default: vue }] = await Promise.all([
    import("vite"),
    import("@vitejs/plugin-vue"),
  ]);
  server = await createServer({
    root: stubs,
    configFile: false,
    logLevel: "silent",
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [vue()],
    resolve: {
      alias: [
        {
          find: /^@inertiajs\/vue3$/,
          replacement: resolve(stubs, "inertia.mjs"),
        },
        { find: /^#imports$/, replacement: resolve(stubs, "imports.mjs") },
        {
          find: /^#build\/app\.config$/,
          replacement: resolve(stubs, "app-config.mjs"),
        },
        {
          find: /^#build\/ui\/link$/,
          replacement: resolve(stubs, "link-theme.mjs"),
        },
      ],
    },
  });
  ({ page } = await server.ssrLoadModule(resolve(stubs, "inertia.mjs")));
  ({ default: ULink } = await server.ssrLoadModule(LINK));
});

after(async () => {
  await server?.close();
  rmSync(stubs, { recursive: true, force: true });
});

/** The props of the Link that decide its active state. */
interface LinkProps {
  to?: string;
  href?: string;
  exact?: boolean;
  active?: boolean;
}

/** Whether a Link with `props` is active on the page at `url`. */
async function activeOn(url: string, props: LinkProps) {
  page.url = url;
  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(
          ULink,
          { ...props, custom: true },
          {
            default: ({ active }: { active: boolean }) =>
              h("i", String(active)),
          },
        ),
    }),
  );
  const match = /<i[^>]*>(true|false)<\/i>/.exec(html);
  assert.ok(match, `the Link renders its active state: ${html}`);
  return match[1] === "true";
}

void describe("Nuxt UI's Inertia Link, as patched", () => {
  void it("is not active on a sibling route that only shares a prefix (nuxt/ui#6803)", async () => {
    assert.equal(await activeOn("/test-a", { to: "/test" }), false);
    assert.equal(await activeOn("/orders2/7", { to: "/orders" }), false);
  });

  void it("is active on its own route and the routes under it", async () => {
    for (const url of [
      "/test",
      "/test/",
      "/test/a",
      "/test?tab=b",
      "/test#top",
    ])
      assert.equal(await activeOn(url, { to: "/test" }), true, url);
    assert.equal(await activeOn("/test", { to: "/test/" }), true);
    assert.equal(await activeOn("/test/a", { href: "/test" }), true);
  });

  void it("keeps the root link active on every route", async () => {
    for (const url of ["/", "/test", "/test-a/b"])
      assert.equal(await activeOn(url, { to: "/" }), true, url);
  });

  void it("is active with `exact` only on the very URL", async () => {
    assert.equal(await activeOn("/test", { to: "/test", exact: true }), true);
    assert.equal(
      await activeOn("/test/a", { to: "/test", exact: true }),
      false,
    );
    assert.equal(
      await activeOn("/test-a", { to: "/test", exact: true }),
      false,
    );
  });

  void it("follows an explicit `active` and stays inactive without a target", async () => {
    assert.equal(
      await activeOn("/elsewhere", { to: "/test", active: true }),
      true,
    );
    assert.equal(
      await activeOn("/test", { to: "/test", active: false }),
      false,
    );
    assert.equal(await activeOn("/test", {}), false);
  });
});
