/** Nuxt UI's key hint composable. */
const USE_KBD = /\/@nuxt\/ui\/dist\/runtime\/composables\/useKbd\.js$/;
/** The platform detection every hint shares, as Nuxt UI 4.13 writes it. */
const SHARED_KBD =
  "const useSharedKbd = /* @__PURE__ */ createSharedComposable(_useKbd);\n";
/** Its exported `useKbd`, from its declaration to the brace closing it. */
const KBD_EXPORT = /^export function useKbd\(\) \{\n[\s\S]*?^\}\n?/m;
const ROUTED_EXPORT =
  'import { useDmsKbd } from "#dms/frontend-module";\n' +
  "export const useKbd = () => useDmsKbd(useSharedKbd, kbdKeysMap);\n";

/**
 * The rewrite, as a Vite plugin.
 *
 * Nuxt UI prints the `meta`, `ctrl` and `alt` of a key hint (`UKbd`, the `kbds`
 * of its menus) blank until that hint mounts: the server render never prints
 * the platform, and a hint the browser mounts outside a hydration renders blank
 * before it fills in. Its `useKbd` is routed to the DMS runtime's `useDmsKbd`,
 * which keeps a hydrating hint on the server's value until it mounts, prints a
 * fresh one at once, and lets the application give the platform to the server
 * render (`provideDmsKbdPlatform`). The build fails if Nuxt UI changes the form
 * rewritten here, rather than letting its own hints come back unnoticed.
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
        !KBD_EXPORT.test(code) ||
        !code.includes("export const kbdKeysMap")
      )
        this.error(
          `${id} defines useKbd in a form the DMS does not rewrite: its key ` +
            "hints would not print the platform the DMS gives them. Update " +
            "ui-kbd.mjs for this Nuxt UI release.",
        );
      return { code: code.replace(KBD_EXPORT, ROUTED_EXPORT), map: null };
    },
  };
}
