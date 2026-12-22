import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { build } from "vite";
import {
  copyStaticTemplates,
  materializeLayers,
  writeFrontendModuleRegistry,
} from "../src/materialize";

/** Each package with what it imports: `reka-ui` and Inertia keep state their dependents share. */
const PACKAGES = {
  "reka-ui": [],
  "vaul-vue": ["reka-ui"],
  "es-toolkit": [],
  "@inertiajs/core": ["es-toolkit"],
  "laravel-precognition": ["es-toolkit"],
  "@inertiajs/vue3": ["@inertiajs/core", "laravel-precognition"],
} satisfies Record<string, string[]>;

function put(root: string, path: string, content: string): void {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function importing(names: string[]): string {
  return names.map((name) => `import ${JSON.stringify(name)};\n`).join("");
}

void it("builds the server renderer with one copy of the component library and of Inertia", async () => {
  const workspace = realpathSync(mkdtempSync(resolve(".vite-server-bundle-")));
  try {
    copyStaticTemplates(workspace);
    put(workspace, "package.json", '{"type":"module"}');
    put(
      workspace,
      "node_modules/@nuxt/ui/package.json",
      '{"name":"@nuxt/ui","type":"module","exports":{"./vite":"./vite.mjs"}}',
    );
    put(
      workspace,
      "node_modules/@nuxt/ui/vite.mjs",
      "export default () => ({ name: 'fixture-nuxt-ui' });\n",
    );
    for (const [name, dependencies] of Object.entries(PACKAGES)) {
      put(
        workspace,
        `node_modules/${name}/package.json`,
        JSON.stringify({ name, type: "module", exports: "./index.js" }),
      );
      put(
        workspace,
        `node_modules/${name}/index.js`,
        `${importing(dependencies)}console.log(${JSON.stringify(`loaded ${name}`)});\n`,
      );
    }
    put(workspace, "entry.js", importing(Object.keys(PACKAGES)));
    materializeLayers(workspace, []);
    writeFrontendModuleRegistry(workspace, []);

    const built = await build({
      root: workspace,
      configFile: join(workspace, "vite.config.ts"),
      logLevel: "silent",
      build: { ssr: "entry.js", write: false },
    });

    assert.ok("output" in built);
    const chunks = built.output.filter((file) => file.type === "chunk");
    assert.deepEqual(
      chunks.flatMap((chunk) => chunk.imports),
      [],
    );
    const code = chunks.map((chunk) => chunk.code).join("");
    for (const name of Object.keys(PACKAGES))
      assert.equal(code.split(`loaded ${name}"`).length - 1, 1, name);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
