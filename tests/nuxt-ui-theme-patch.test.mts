import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { before, describe, it } from "node:test";
import { isReactive, reactive } from "vue";

const APP_CONFIG = "data:text/javascript,export default { ui: {} }";

interface ComponentTheme {
  slots: { readonly base: string };
  variants?: { color: { red: { base: string } } };
}

/** The theme a component ships, which an application's own theme extends. */
const shipped: ComponentTheme = {
  slots: { base: "p-1 text-sm" },
  variants: { color: { red: { base: "text-red-500" } } },
};

let tv: typeof import("nuxt-ui-auto-imports/runtime/utils/tv.js").tv;
let useAppConfig: () => object;

before(async () => {
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "#build/app.config"
        ? { url: APP_CONFIG, shortCircuit: true }
        : next(specifier, context),
  });
  ({ tv } = await import("nuxt-ui-auto-imports/runtime/utils/tv.js"));
  ({ useAppConfig } =
    await import("nuxt-ui-auto-imports/runtime/vue/composables/useAppConfig.js"));
  hooks.deregister();
});

/** The classes one instance of the component gets under an application's theme. */
function classes(theme: ComponentTheme): string {
  return tv({ extend: shipped, ...theme })({ color: "red" }).base();
}

void describe("The Nuxt UI theme patch", () => {
  void it("reads an application's theme once for every instance of a component", () => {
    let reads = 0;
    const slots = {
      get base() {
        reads++;
        return "p-2";
      },
    };
    const theme = reactive({ slots });
    const first = classes(theme);
    const readsOfTheFirst = reads;

    assert.equal(classes(theme), first);
    assert.equal(reads, readsOfTheFirst);
  });

  void it("follows an edit made in place, however deep", () => {
    const theme = reactive({
      slots: { base: "p-2" },
      variants: { color: { red: { base: "bg-red-100" } } },
    });
    assert.equal(classes(theme), "text-sm p-2 text-red-500 bg-red-100");

    theme.slots.base = "p-9";
    assert.equal(classes(theme), "text-sm p-9 text-red-500 bg-red-100");

    theme.variants.color.red.base = "bg-red-900";
    assert.equal(classes(theme), "text-sm p-9 text-red-500 bg-red-900");
  });

  void it("answers the app config without Vue's proxies on a server", () => {
    assert.equal(isReactive(useAppConfig()), false);
  });
});
