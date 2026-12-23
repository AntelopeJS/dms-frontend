import * as vueCompiler from "vue/compiler-sfc";

/**
 * @typedef {import("vue/compiler-sfc").SFCDescriptor} SFCDescriptor
 * @typedef {import("vue/compiler-sfc").SFCScriptCompileOptions} SFCScriptCompileOptions
 */

/**
 * Vue generates a source map's `mappings` one character at a time, and V8
 * keeps such a string as its pieces until something reads it: about thirty times
 * the memory of the text. The text read back from a buffer is one piece.
 *
 * @param {SFCDescriptor} descriptor
 */
function compactSourceMaps({ template, script, styles, customBlocks }) {
  for (const block of [template, script, ...styles, ...customBlocks])
    if (block?.map)
      block.map.mappings = Buffer.from(block.map.mappings).toString();
}

/**
 * Vue's compiler for the Vue plugin, which keeps what it returns for every
 * component a development server has served. The compiled script comes with its
 * syntax tree, which the plugin compares after an edit to tell whether the
 * script changed: it only ever reads the browser's, so the server's is let go.
 *
 * @type {typeof vueCompiler}
 */
export const sfcCompiler = {
  ...vueCompiler,
  parse(source, options) {
    const result = vueCompiler.parse(source, options);
    compactSourceMaps(result.descriptor);
    return result;
  },
  compileScript(descriptor, options) {
    const script = vueCompiler.compileScript(descriptor, options);
    if (!options.templateOptions?.ssr) return script;
    return { ...script, scriptAst: undefined, scriptSetupAst: undefined };
  },
};
