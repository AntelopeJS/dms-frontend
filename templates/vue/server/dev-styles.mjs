import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { renderedModuleStyleTags } from "./client-manifest.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const STYLE_ATTRIBUTE = "data-dms-dev-style";
const SFC_STYLE = /[?&]vue&type=style/;
const STYLE_EXTENSION =
  /\.(?:css|less|pcss|postcss|sass|scss|styl|stylus)(?:$|\?)/;
/** An import that reads a stylesheet as a value: Vite never applies it to the page. */
const IMPORTED_AS_VALUE = /[?&](?:inline|raw|url)(?:&|$)/;

/**
 * A stylesheet module of the development server's graph: its URL, and the id
 * its tag is matched by.
 *
 * @typedef {{ url: string, id: string }} StyleModule
 */

/**
 * The workspace's generated entry stylesheet. `main.ts` is its only importer,
 * so it never enters the SSR module graph, yet it carries Tailwind, Nuxt UI and
 * one `@source` per materialized module — nearly every rule a page needs.
 * Naming it is the one enumeration this module accepts, and the comment is the
 * reason why.
 *
 * `ENTRY_STYLESHEET_ID` is matched against the `data-vite-dev-id` Vite puts on
 * its own copy, and Vite normalizes every module id onto POSIX separators — so
 * the native path `join` returns has to be normalized too, or the handover
 * never happens on Windows and both copies stay in the document.
 */
const ENTRY_STYLESHEET = "/dms-main.css";
const ENTRY_STYLESHEET_ID = join(PROJECT_ROOT, "dms-main.css")
  .split(sep)
  .join("/");

/**
 * @typedef {{ urlToModuleMap: ReadonlyMap<string, { id: string | null } | undefined> }} StyleGraph
 * @typedef {{
 *   environments?: { ssr?: { moduleGraph?: StyleGraph } },
 *   moduleGraph?: StyleGraph,
 *   transformRequest(url: string): Promise<{ code: string } | null>,
 * }} StyleServer
 */

/** @param {StyleServer} devServer */
function ssrModuleGraph(devServer) {
  return devServer.environments?.ssr?.moduleGraph ?? devServer.moduleGraph;
}

/**
 * Vite only treats an id as a stylesheet when the language is the last thing
 * in it, and a component's style block ends in `&lang.css`. Appending
 * `&direct` after that makes Vite skip its stylesheet pipeline, so the block
 * comes back as written: `@import "package/dist/style.css"` is left for the
 * browser, which resolves it against the page URL and gets a 404. `direct`
 * therefore goes in front of the trailing language segment.
 */
const TRAILING_LANG = /&(lang\.[^&?]*)$/;

/**
 * @param {string} url
 * @returns {string}
 */
function directUrl(url) {
  if (SFC_STYLE.test(url) && TRAILING_LANG.test(url)) {
    return url.replace(TRAILING_LANG, "&direct&$1");
  }
  return `${url}${url.includes("?") ? "&" : "?"}direct`;
}

/** The URL every development document loads the entry stylesheet from. */
export const ENTRY_STYLESHEET_LINK = directUrl(ENTRY_STYLESHEET);

/**
 * @param {StyleServer} devServer
 * @returns {StyleModule[]}
 */
function styleModules(devServer) {
  const graph = ssrModuleGraph(devServer);
  if (!graph) return [];
  return [...graph.urlToModuleMap.entries()]
    .filter(
      ([url]) =>
        SFC_STYLE.test(url) ||
        (STYLE_EXTENSION.test(url) && !IMPORTED_AS_VALUE.test(url)),
    )
    .map(([url, module]) => ({ url, id: module?.id ?? url }));
}

/** @param {StyleModule} module */
function linkTag({ url, id }) {
  return `<link rel="stylesheet" ${STYLE_ATTRIBUTE}="${id}" href="${directUrl(url)}">`;
}

/**
 * A single-file component's `<style>` block is served with a JavaScript content
 * type even when requested directly, so a browser would refuse it as a
 * stylesheet. They are small; inline them instead. A block that could close its
 * own tag is dropped rather than escaped — CSS has no escape that is valid in
 * every position, and a scoped component rule is not worth the risk.
 *
 * @param {StyleServer} devServer
 * @param {StyleModule} module
 * @returns {Promise<string>}
 */
async function inlineTag(devServer, { url, id }) {
  const result = await devServer
    .transformRequest(directUrl(url))
    .catch(() => undefined);
  const css = result?.code;
  if (!css || /<\/style/i.test(css)) return "";
  return `<style ${STYLE_ATTRIBUTE}="${id}">${css}</style>`;
}

/**
 * Style tags for everything the development render touched, entry sheet
 * first.
 *
 * Puts the page's stylesheets in the document the development server
 * returns, instead of letting the client entry inject them from JavaScript
 * once it has executed. Vite serves every stylesheet as a JavaScript module
 * in development, so a plain SSR document carries no styles at all and the
 * browser paints raw HTML until `/main.ts` and its module graph have run.
 * Production has no such gap: the built `index.html` already links the entry
 * stylesheet, which is why this module is development-only and lives beside
 * client-manifest.mjs rather than inside server.mjs, whose size the linter
 * caps.
 *
 * @param {StyleServer} devServer
 * @returns {Promise<string>}
 */
export async function developmentStyleTags(devServer) {
  const modules = styleModules(devServer);
  const links = [
    { url: ENTRY_STYLESHEET, id: ENTRY_STYLESHEET_ID },
    ...modules.filter(({ url }) => !SFC_STYLE.test(url)),
  ].map(linkTag);
  const inlined = await Promise.all(
    modules
      .filter(({ url }) => SFC_STYLE.test(url))
      .map((module) => inlineTag(devServer, module)),
  );
  return [...links, ...inlined].join("");
}

/**
 * The style tags a document needs, whichever server is answering it: collected
 * from the live module graph in development, read from the build manifest for
 * the components the render created (`modules`) in production.
 *
 * @param {import("vite").ViteDevServer | undefined} devServer
 * @param {Iterable<string> | undefined} modules
 * @param {string} template
 * @returns {Promise<string>}
 */
export async function documentStyleTags(devServer, modules, template) {
  return devServer
    ? developmentStyleTags(devServer)
    : renderedModuleStyleTags(modules, template);
}
