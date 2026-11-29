/** Nuxt UI's key hint composable. */
const USE_KBD = /\/@nuxt\/ui\/dist\/runtime\/composables\/useKbd\.js$/;
/** The part of it every hint shares, as Nuxt UI 4.13 writes it. */
const SHARED_KBD =
  "const useSharedKbd = /* @__PURE__ */ createSharedComposable(_useKbd);";
/** Its exported `useKbd`, as Nuxt UI 4.13 writes it: a function up to its closing brace. */
const EXPORTED_USE_KBD = /^export function useKbd\(\) \{\n[\s\S]*?^\}$/m;
const ROUTED_EXPORT =
  'import { useDmsKbd } from "#dms/frontend-module";\n' +
  "export const useKbd = () => useDmsKbd(useSharedKbd, kbdKeysMap);";

/**
 * The rewrite, as a Vite plugin.
 *
 * Nuxt UI prints the `meta`, `ctrl` and `alt` of a key hint (`UKbd`, the `kbds`
 * of its menus) blank until that hint mounts, on the server as in the browser,
 * so no server render can print the platform's "⌘" or "Ctrl". Its `useKbd` is
 * routed to the DMS runtime's `useDmsKbd`, which lets the application give the
 * platform to the server render (`provideDmsKbdPlatform`), keeps a hydrating
 * hint on the server's value until it mounts, and prints a hint rendered in
 * the browser alone without the blank. The build fails if Nuxt UI changes the
 * form rewritten here, rather than letting `provideDmsKbdPlatform` stop
 * working unnoticed.
 *
 * @param {(id: string) => boolean} isNuxtUiFile whether a module is Nuxt UI's
 * @returns {import("./ui-inertia-page.mjs").NuxtUiRewrite}
 */
export function uiKbd(isNuxtUiFile) {
  return {
    name: "dms-ui-kbd",
    enforce: "pre",
    transform(code, id) {
      const path = id.replaceAll("\\", "/").split("?")[0];
      if (!isNuxtUiFile(id) || !USE_KBD.test(path)) return null;
      if (
        !code.includes(SHARED_KBD) ||
        !EXPORTED_USE_KBD.test(code) ||
        !code.includes("export const kbdKeysMap")
      )
        this.error(
          `${id} defines useKbd in a form the DMS does not rewrite: its key ` +
            "hints would ignore provideDmsKbdPlatform. Update ui-kbd.mjs for " +
            "this Nuxt UI release.",
        );
      return { code: code.replace(EXPORTED_USE_KBD, ROUTED_EXPORT), map: null };
    },
  };
}
