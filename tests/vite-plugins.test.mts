import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  build,
  createServer,
  loadConfigFromFile,
  type Plugin,
  type PluginOption,
} from "vite";
import {
  copyStaticTemplates,
  materializeLayers,
  writeFrontendModuleRegistry,
  writeProjectRoot,
} from "../src/materialize";
import {
  defineDmsFrontendBuild,
  type DmsFrontendBuild,
  type DmsVitePluginContext,
} from "../templates/vue/frontend-build";
import {
  vitePluginContext,
  vitePlugins,
} from "../templates/vue/frontend-build-loader";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { isFunction } from "./helpers/guards";

type Registered = Parameters<DmsFrontendBuild["registerVitePlugins"]>[0];

const MODULES = [
  { id: "billing", name: "@acme/billing-frontend" },
  { id: "crm" },
];

const CONTEXT: DmsVitePluginContext = { projectRoot: resolve("acme-shop") };

function declaring(...factories: Registered[]) {
  return defineDmsFrontendBuild((declared) => {
    for (const create of factories) declared.registerVitePlugins(create);
  });
}

function pluginsOf(...setups: ReturnType<typeof declaring>[]): Plugin[] {
  return vitePlugins(
    MODULES,
    setups.map((setup, index) => ({ id: MODULES[index].id, setup })),
    CONTEXT,
  );
}

/** {@link declaring} and {@link pluginsOf} as a JavaScript module calls them, with no check on what a registration returns. */
const declaringFromJavaScript: Function = declaring;
const pluginsOfFromJavaScript: Function = pluginsOf;

function project(): string {
  const root = temporaryDirectory("dms-vite-plugins-");
  for (const [path, content] of [
    ["entry.js", 'import { answer } from "./dep.js";\nconsole.log(answer);\n'],
    ["dep.js", "export const answer = 42;\n"],
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function recording(name: string, seen: string[]): Plugin {
  return {
    name,
    enforce: "pre",
    resolveId(id) {
      seen.push(`${name}:${id}`);
      return null;
    },
  };
}

function throwing(): Plugin {
  return {
    name: "boundary",
    enforce: "pre",
    resolveId(id) {
      if (id.endsWith("dep.js")) throw new Error(`forbidden import ${id}`);
      return null;
    },
  };
}

function production(root: string, plugins: PluginOption[]) {
  return build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins,
    build: {
      write: false,
      rolldownOptions: { input: join(root, "entry.js") },
    },
  });
}

async function development(root: string, plugins: Plugin[]) {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    plugins,
    appType: "custom",
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    await server.transformRequest("/entry.js");
  } finally {
    await server.close();
  }
}

function registerFailureNamingTests(): void {
  void it("fail a production build naming the module when a hook throws", async () => {
    await assert.rejects(
      production(project(), pluginsOf(declaring(() => [throwing()]))),
      (error: Error) => {
        assert.match(
          error.message,
          /Frontend module @acme\/billing-frontend: .*forbidden import/s,
        );
        return true;
      },
    );
  });

  void it("fail a dev server request naming the module when a hook throws", async () => {
    await assert.rejects(
      development(project(), pluginsOf(declaring(() => [throwing()]))),
      /Frontend module @acme\/billing-frontend: .*forbidden import/s,
    );
  });

  void it("name the module when an async hook given as an object rejects", async () => {
    const plugin: Plugin = {
      name: "slow",
      load: {
        handler: async (id) => {
          if (id.endsWith("dep.js")) throw new Error("rejected load");
          return null;
        },
      },
    };

    await assert.rejects(
      production(project(), pluginsOf(declaring(() => [plugin]))),
      /Frontend module @acme\/billing-frontend: .*rejected load/s,
    );
  });

  void it("name the module by its id when the registry gives it no name", () => {
    assert.throws(
      () =>
        pluginsOf(
          declaring(() => []),
          declaring(() => {
            throw new Error("no boundary configured");
          }),
        ),
      /^Error: Frontend module crm: no boundary configured$/,
    );
  });
}

function registerPluginListTests(): void {
  void it("refuse anything but an array of plugin objects, naming the module", () => {
    const invalid: unknown[] = [
      {},
      "plugin",
      [{ resolveId() {} }],
      [recording("fine", []), "plugin"],
      [[{ resolveId() {} }]],
      null,
    ];

    for (const value of invalid) {
      assert.throws(() => {
        pluginsOfFromJavaScript(declaringFromJavaScript(() => value));
      }, /Frontend module @acme\/billing-frontend registered Vite plugins that are not valid/);
    }
  });

  void it("skip false, null and undefined entries and flatten nested arrays, as Vite does", () => {
    const plugins = pluginsOf(
      declaring(() => [
        false,
        recording("one", []),
        null,
        [undefined, [recording("two", [])], recording("three", [])],
      ]),
    );

    assert.deepEqual(
      plugins.map(({ name }) => name),
      ["one", "two", "three"],
    );
  });

  void it("refuse a Promise, as the configuration is built synchronously", () => {
    const promised: unknown[] = [
      Promise.resolve([recording("late", [])]),
      [Promise.resolve(recording("late", []))],
    ];

    for (const value of promised) {
      assert.throws(() => {
        pluginsOfFromJavaScript(declaringFromJavaScript(() => value));
      }, /Frontend module @acme\/billing-frontend registered Vite plugins as a Promise.*synchronously/);
    }
  });
}

function registerHookErrorTests(): void {
  void it("run the hooks of a class instance and name the module when one throws", async () => {
    const seen: string[] = [];
    class Boundary {
      readonly name = "class-boundary";
      readonly enforce = "pre";
      resolveId(id: string) {
        seen.push(id);
        if (id.endsWith("dep.js")) throw new Error("class hook refused");
        return null;
      }
    }

    await assert.rejects(
      production(project(), pluginsOf(declaring(() => [new Boundary()]))),
      /Frontend module @acme\/billing-frontend: .*class hook refused/s,
    );
    assert.ok(seen.some((id) => id.endsWith("dep.js")));
  });

  void it("name the module when the function configureServer returns throws", async () => {
    const plugin: Plugin = {
      name: "after-server",
      configureServer() {
        return () => {
          throw new Error("post hook refused");
        };
      },
    };

    await assert.rejects(
      development(project(), pluginsOf(declaring(() => [plugin]))),
      /Frontend module @acme\/billing-frontend: .*post hook refused/s,
    );
  });

  void it("name the module when the function configurePreviewServer returns throws", async () => {
    const plugin: Plugin = {
      name: "after-preview",
      configurePreviewServer: () => async () => {
        throw new Error("preview post hook refused");
      },
    };
    const [wrapped] = pluginsOf(declaring(() => [plugin]));
    const configure: unknown = wrapped.configurePreviewServer;
    assert.ok(isFunction(configure), "the hook stays a function");
    const post: unknown = configure();
    assert.ok(isFunction(post), "the hook returns its post hook");

    await assert.rejects(async () => {
      await post();
    }, /Frontend module @acme\/billing-frontend: preview post hook refused/);
  });

  void it("name the module when a hook throws a frozen error, keeping the original as its cause", async () => {
    const frozen = Object.freeze(new Error("frozen refusal"));
    const plugin: Plugin = {
      name: "frozen",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("dep.js")) throw frozen;
        return null;
      },
    };

    await assert.rejects(
      production(project(), pluginsOf(declaring(() => [plugin]))),
      (error: Error) => {
        assert.match(
          error.message,
          /Frontend module @acme\/billing-frontend: /,
        );
        assert.match(error.message, /frozen refusal/);
        assert.equal(frozen.message, "frozen refusal");
        return true;
      },
    );
  });
}

void describe("The Vite plugins a module registers", () => {
  void it("run in a production build, in module order", async () => {
    const seen: string[] = [];
    const plugins = pluginsOf(
      declaring(() => [recording("first", seen)]),
      declaring(() => [recording("second", seen)]),
    );

    await production(project(), plugins);

    assert.deepEqual(
      plugins.map(({ name }) => name),
      ["first", "second"],
    );
    assert.ok(seen.some((entry) => entry.startsWith("first:")));
    assert.ok(seen.some((entry) => entry.endsWith("dep.js")));
    assert.ok(
      seen.findIndex((entry) => entry.startsWith("second:")) >
        seen.findIndex((entry) => entry.startsWith("first:")),
    );
  });

  void it("run in a dev server", async () => {
    const seen: string[] = [];

    await development(
      project(),
      pluginsOf(declaring(() => [recording("boundary", seen)])),
    );

    assert.ok(seen.some((entry) => entry.endsWith("dep.js")));
  });

  void it("keep a module's calls in order and leave its plugin objects untouched", () => {
    const original = recording("one", []);
    const hook = original.resolveId;

    const plugins = pluginsOf(
      declaring(
        () => [original],
        () => [recording("two", [])],
      ),
    );

    assert.deepEqual(
      plugins.map(({ name }) => name),
      ["one", "two"],
    );
    assert.equal(original.resolveId, hook);
    assert.notEqual(plugins[0], original);
  });

  void it("receive the project root, each factory of each module", () => {
    const received: DmsVitePluginContext[] = [];
    const remember = (context: DmsVitePluginContext) => {
      received.push(context);
      return [recording(`plugin-${received.length}`, [])];
    };

    pluginsOf(declaring(remember, remember), declaring(remember));

    assert.deepEqual(
      received.map(({ projectRoot }) => projectRoot),
      [CONTEXT.projectRoot, CONTEXT.projectRoot, CONTEXT.projectRoot],
    );
  });

  void it("add nothing for a module without the hook, or whose factory returns nothing", () => {
    const none = defineDmsFrontendBuild((declared) => {
      declared.registerAutoImports(["app/composables"]);
    });

    assert.deepEqual(
      pluginsOf(
        none,
        declaring(() => undefined),
      ),
      [],
    );
  });

  registerFailureNamingTests();

  registerPluginListTests();

  registerHookErrorTests();
});

void describe("The error a module's plugin hook throws", () => {
  void it("keeps the diagnostic fields, the stack frames and the original as its cause", () => {
    const diagnostics = {
      id: "/src/entry.ts",
      loc: { file: "/src/entry.ts", line: 3, column: 7 },
      frame: "1: import x\n   ^",
      plugin: "boundary",
      pluginCode: "BOUNDARY",
      hook: "resolveId",
      code: "PLUGIN_ERROR",
    };
    const original = Object.assign(new Error("refused import"), diagnostics);
    const plugin: Plugin = {
      name: "boundary",
      resolveId() {
        throw original;
      },
    };
    const [wrapped] = pluginsOf(declaring(() => [plugin]));
    const resolveId: unknown = wrapped.resolveId;
    assert.ok(isFunction(resolveId), "the hook stays a function");

    assert.throws(
      () => {
        resolveId();
      },
      (error: Error & typeof diagnostics) => {
        assert.equal(
          error.message,
          "Frontend module @acme/billing-frontend: refused import",
        );
        assert.equal(error.cause, original);
        assert.deepEqual(
          {
            id: error.id,
            loc: error.loc,
            frame: error.frame,
            plugin: error.plugin,
            pluginCode: error.pluginCode,
            hook: error.hook,
            code: error.code,
          },
          diagnostics,
        );
        assert.ok(error.stack?.startsWith("Error: Frontend module"));
        assert.ok(error.stack?.includes(original.stack?.split("\n")[1] ?? "?"));
        return true;
      },
    );
  });
});

void describe("The Vite plugins of a module laid out in the workspace", () => {
  const PROBE = "__dmsVitePluginsProbe";

  void it("reach the config Vite loads, through the generated declarations, with the recorded project root", async () => {
    const module = temporaryDirectory("dms-vite-plugins-module-");
    const projectDir = temporaryDirectory("dms-vite-plugins-project-");
    const layers = [
      {
        path: module,
        name: "@acme/billing-frontend",
        packageName: "@acme/billing-frontend",
        priority: 1,
      },
    ];
    writeFileSync(
      join(module, "package.json"),
      '{"name":"@acme/billing-frontend","version":"1.0.0"}',
    );
    writeFileSync(
      join(module, "dms.frontend.build.ts"),
      [
        'import { defineDmsFrontendBuild } from "#dms/frontend-build";',
        "export default defineDmsFrontendBuild((build) => {",
        `  build.registerVitePlugins(({ projectRoot }) => { Reflect.get(globalThis, "${PROBE}").push(\`root:\${projectRoot}\`); return [{ name: "probe", enforce: "pre", resolveId(id: string) { Reflect.get(globalThis, "${PROBE}").push(id); return null; } }]; });`,
        "});",
        "",
      ].join("\n"),
    );
    const workspace = mkdtempSync(resolve(".vite-plugins-"));
    try {
      copyStaticTemplates(workspace);
      writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
      writeFrontendModuleRegistry(workspace, layers);
      materializeLayers(workspace, layers);
      writeProjectRoot(workspace, projectDir);
      writeFileSync(
        join(workspace, "probe.config.ts"),
        [
          'import registry from "./generated-frontend-modules.json";',
          'import { vitePluginContext, vitePlugins } from "./frontend-build-loader";',
          'import { frontendBuilds } from "./frontend-builds.generated";',
          "export default { plugins: vitePlugins(registry.modules, frontendBuilds, vitePluginContext(import.meta.dirname)) };",
          "",
        ].join("\n"),
      );
      const seen: string[] = [];
      Reflect.set(globalThis, PROBE, seen);
      const loaded = await loadConfigFromFile(
        { command: "build", mode: "production" },
        join(workspace, "probe.config.ts"),
        workspace,
        "silent",
      );
      assert.ok(loaded);

      assert.ok(loaded.config.plugins, "the probe config lists plugins");
      await production(project(), loaded.config.plugins);

      assert.ok(seen.some((id) => id.endsWith("dep.js")));
      assert.ok(seen.includes(`root:${projectDir}`), seen.join(", "));
    } finally {
      Reflect.deleteProperty(globalThis, PROBE);
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

void describe("The project root a workspace gives its modules' plugins", () => {
  void it("is the absolute path its setup recorded", () => {
    const workspace = temporaryDirectory("dms-vite-plugins-record-");
    writeProjectRoot(workspace, "relative-shop");

    assert.deepEqual(vitePluginContext(workspace), {
      projectRoot: resolve("relative-shop"),
    });
  });

  void it("is the current directory in a workspace no setup recorded", () => {
    const workspace = temporaryDirectory("dms-vite-plugins-unrecorded-");

    assert.deepEqual(vitePluginContext(workspace), {
      projectRoot: process.cwd(),
    });
  });

  void it("refuses a record that names no absolute path", () => {
    const workspace = temporaryDirectory("dms-vite-plugins-relative-");
    for (const record of [{ root: "relative-shop" }, { root: 42 }, {}]) {
      writeFileSync(
        join(workspace, "generated-project.json"),
        JSON.stringify(record),
      );

      assert.throws(() => vitePluginContext(workspace), TypeError);
    }
  });
});
