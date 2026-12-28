import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { build, createServer, type Plugin, type UserConfig } from "vite";
import { defineDmsFrontendBuild } from "../templates/vue/frontend-build";
import { vitePlugins } from "../templates/vue/frontend-build-loader";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { isFunction } from "./helpers/guards";

function pluginsOf(plugins: Plugin[]): Plugin[] {
  return vitePlugins(
    [{ id: "billing" }],
    [
      {
        id: "billing",
        setup: defineDmsFrontendBuild((declared) =>
          declared.registerVitePlugins(() => plugins),
        ),
      },
    ],
    { projectRoot: "acme-shop" },
  );
}

/** Reads its private members in the two methods Vite calls on the plugin itself. */
class Selective {
  readonly name = "selective";
  readonly #command: string;
  readonly #environments: string[];
  constructor(command: string, environments: string[]) {
    this.#command = command;
    this.#environments = environments;
  }
  apply(_config: UserConfig, { command }: { command: string }) {
    return command === this.#command;
  }
  applyToEnvironment({ name }: { name: string }) {
    this.#environments.push(name);
    return true;
  }
}

void describe("The copy of a plugin Vite is given", () => {
  void it("lets a class read its private members where Vite calls the plugin itself", async () => {
    const root = temporaryDirectory("dms-vite-plugin-copies-");
    const built: string[] = [];
    const served: string[] = [];
    const options = {
      root,
      configFile: false,
      logLevel: "silent",
      plugins: pluginsOf([
        new Selective("build", built),
        new Selective("serve", served),
      ]),
    } as const;
    await build({
      ...options,
      build: {
        write: false,
        rolldownOptions: { input: "data:text/javascript," },
      },
    });
    assert.deepEqual([built, served], [["client"], []]);
    const server = await createServer({
      ...options,
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
    });
    await server.close();
    assert.deepEqual(built, ["client"]);
    assert.ok(served.includes("client"), served.join());
  });

  for (const message of ["", "E"])
    void it(`keeps the stack frames of an error whose message is ${JSON.stringify(message)}, and nothing of its name`, () => {
      const original = new TypeError(message);
      const [{ resolveId }] = pluginsOf([
        {
          name: "silent",
          resolveId() {
            throw original;
          },
        },
      ]);
      assert.ok(isFunction(resolveId), "the hook stays a function");
      const hook: Function = resolveId;
      assert.throws(
        () => {
          hook();
        },
        (error: Error) => {
          const [, ...frames] = original.stack?.split("\n") ?? [];
          assert.deepEqual(error.stack?.split("\n"), [
            `TypeError: Frontend module billing: ${message}`,
            ...frames,
          ]);
          return true;
        },
      );
    });
});
