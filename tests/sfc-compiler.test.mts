import assert from "node:assert/strict";
import { it } from "node:test";
import * as vueCompiler from "vue/compiler-sfc";
import { sfcCompiler } from "../templates/vue/sfc-compiler.mjs";

const SOURCE = `<script setup lang="ts">
const { label = "none" } = defineProps<{ label?: string }>();
</script>
<template>
  <p class="label">{{ label }}</p>
</template>
<style>
.label {
  color: red;
}
</style>
`;

function compile(compiler: typeof vueCompiler, ssr: boolean) {
  const { descriptor } = compiler.parse(SOURCE, { filename: "Label.vue" });
  const script = compiler.compileScript(descriptor, {
    id: "label",
    templateOptions: { ssr },
  });
  return { descriptor, script };
}

void it("lets go of the syntax tree of a component compiled for the server, and of nothing else", () => {
  const { scriptAst, scriptSetupAst, ...expected } = compile(
    vueCompiler,
    true,
  ).script;
  const compiled = compile(sfcCompiler, true).script;
  assert.equal(scriptAst, undefined);
  assert.ok(scriptSetupAst, "Vue returns the tree of the script");
  assert.equal(compiled.scriptSetupAst, undefined);
  assert.deepEqual(
    { ...compiled },
    { ...expected, scriptAst: undefined, scriptSetupAst: undefined },
  );
});

void it("keeps the syntax tree of a component compiled for the browser, which an edit is compared with", () => {
  assert.ok(compile(sfcCompiler, false).script.scriptSetupAst);
});

void it("gives each block the source map Vue gives it", () => {
  const blocks = (compiler: typeof vueCompiler) => {
    const { template, styles } = compile(compiler, false).descriptor;
    return [template, ...styles].map((block) => block?.map);
  };
  const expected = blocks(vueCompiler);
  assert.ok(expected.every((map) => map?.mappings));
  assert.deepEqual(blocks(sfcCompiler), expected);
});
