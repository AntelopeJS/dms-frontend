import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { App, getCurrentInstance } from "vue";
import { isCallable } from "./helpers/guards";
import { addressOf } from "./helpers/net";
import { requestHandlerOf } from "./helpers/workspace-server";

const RENDERS = 40;
const CLOSE_TIMEOUT_MS = 2_000;
const CANCELLED_WITHIN_MS = 100;

setFlagsFromString("--expose-gc");
const exposedGc: unknown = runInNewContext("gc");
assert.ok(isCallable(exposedGc), "the gc function is exposed");
const collectGarbage = exposedGc;

interface LeakProbe {
  hooks: Set<() => ReturnType<typeof getCurrentInstance>>;
  timers: NodeJS.Timeout[];
  uiAppConfig: { ui?: { button?: { compoundVariants?: unknown[] } } };
  rendered: number;
  released: number;
  track: (app: App) => void;
}

function leakProbe(): LeakProbe {
  const probe: LeakProbe = {
    hooks: new Set(),
    timers: [],
    uiAppConfig: {},
    rendered: 0,
    released: 0,
    track: (app) => {
      probe.rendered += 1;
      finalization.register(app, undefined);
    },
  };
  const finalization = new FinalizationRegistry(() => {
    probe.released += 1;
  });
  return probe;
}

/**
 * Collects until every rendered app is finalized, or gives up after a few
 * rounds: finalizers run as later tasks, never within the collection.
 */
async function retainedApps(probe: LeakProbe): Promise<number> {
  for (
    let round = 0;
    round < 20 && probe.rendered - probe.released > 1;
    round++
  ) {
    collectGarbage();
    await new Promise((settle) => setTimeout(settle, 10));
  }
  return probe.rendered - probe.released;
}

/** Who takes the backend's response to a read it never answers. */
interface HeldReads {
  hold: (response: ServerResponse) => void;
}

function nextHeldRead(reads: HeldReads): Promise<ServerResponse> {
  return new Promise((settle, reject) => {
    reads.hold = settle;
    const missing = new Error("the read never reached the backend");
    setTimeout(reject, CLOSE_TIMEOUT_MS, missing).unref();
  });
}

/** Loads a page and leaves while its render waits for a read, which the backend must see closed. */
async function leaveMidRender(url: string, reads: HeldReads): Promise<void> {
  const client = new AbortController();
  const held = nextHeldRead(reads);
  const left = assert.rejects(
    fetch(url, { headers: { accept: "text/html" }, signal: client.signal }),
  );
  const closed = once(await held, "close", {
    signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
  });
  client.abort();
  await Promise.all([left, closed]);
}

/** Loads a whole page whose render left a request to the backend running, which must go on. */
async function getPageAheadOfItsRequest(
  url: string,
  reads: HeldReads,
): Promise<void> {
  const held = nextHeldRead(reads);
  const response = await fetch(url, { headers: { accept: "text/html" } });
  assert.match(await response.text(), /widget/);
  const request = await held;
  await delay(CANCELLED_WITHIN_MS);
  assert.equal(request.closed, false, "the request outlives the page");
  request.end("{}");
}

void it("releases every server render once it is sent, or its client left", async (context) => {
  const workspace = mkdtempSync(resolve(".ssr-memory-"));
  const previousBackend = process.env.DMS_API_BASE_URL;
  const previousEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const reads: HeldReads = { hold: () => undefined };
  const backend = createServer((request, response) => {
    if (request.url === "/held") return reads.hold(response);
    const path = new URL(request.url ?? "/", "http://fixture").searchParams.get(
      "path",
    );
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ componentName: path?.slice(1) }));
  });
  let frontend: ReturnType<typeof createServer> | undefined;
  const probe = leakProbe();
  try {
    cpSync("templates/vue", workspace, { recursive: true });
    writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
    writeFileSync(join(workspace, "frontend-paths.generated.json"), "{}");
    writeFileSync(
      join(workspace, "generated-frontend-modules.json"),
      '{"modules":[]}',
    );
    writeFileSync(
      join(workspace, "app-configs.generated.ts"),
      "export const appConfigs = [];\n",
    );
    writeFileSync(
      join(workspace, "locales.generated.ts"),
      'export const localeMessages={en:{}};export const supportedLocales=["en"];export const catalogLocale=(locale)=>locale.slice(0,2);export const loadLocaleMessages=async()=>({});export const syncLocaleMessages=()=>{};',
    );
    writeFileSync(
      join(workspace, "ui-stub.ts"),
      `import {h} from 'vue'; export const useAppConfig=()=>globalThis.__dmsLeakProbe.uiAppConfig;export const useToast=()=>({add(){}});export const en={code:"en"};export const fr={code:"fr"};export default {install(){},setup(_,{slots}){return()=>h('div',null,slots.default?.())}};`,
    );
    writeFileSync(
      join(workspace, "frontend-modules.generated.ts"),
      `
import {defineComponent,getCurrentInstance,h,onScopeDispose,withAsyncContext} from 'vue';
import {$fetch,useDmsAppConfig,useDmsFetch,useDmsRoute} from './frontend-module';
const probe=globalThis.__dmsLeakProbe;
function useProcessHook(){const instance=getCurrentInstance();const hook=()=>instance;probe.hooks.add(hook);onScopeDispose(()=>probe.hooks.delete(hook));}
const Widget=defineComponent({setup(){useProcessHook();return()=>h('span','widget')}});
export const frontendModules=[{options:{public:{}},module:{setup(sdk){
 Object.assign(useDmsAppConfig(),{ui:{button:{compoundVariants:[{color:'primary',class:'highlight'}]}}});
 sdk.registerPlugin((nuxtApp)=>{probe.track(nuxtApp.vueApp);useDmsRoute();onScopeDispose(()=>{})});
 sdk.registerPage('page',defineComponent({async setup(){useProcessHook();let pending,restore;[pending,restore]=withAsyncContext(()=>Promise.resolve());await pending;restore();useProcessHook();const route=useDmsRoute();probe.timers.push(setInterval(()=>{},60000));return()=>h('p',['Rendered '+route.path,h(Widget)])}}));
 sdk.registerPage('stayed',defineComponent({setup(){void $fetch('/held',{method:'POST'});return()=>h(Widget)}}));
 sdk.registerPage('left',defineComponent({setup(){useProcessHook();useDmsFetch('/held');return()=>h(Widget)}}));
}}}];`,
    );
    writeFileSync(
      join(workspace, "vite.fixture.config.mjs"),
      `
import vue from '@vitejs/plugin-vue';
export default {plugins:[{name:'fixture-ui',resolveId(id){if(id.startsWith('@nuxt/ui/'))return ${JSON.stringify(join(workspace, "ui-stub.ts"))}}},vue()],build:{ssr:'ssr-renderer.ts',outDir:'dist/ssr'}};`,
    );
    execFileSync(
      process.execPath,
      [
        resolve("node_modules/vite/bin/vite.js"),
        "build",
        "--config",
        "vite.fixture.config.mjs",
        "--logLevel",
        "error",
      ],
      { cwd: workspace, stdio: "pipe" },
    );
    mkdirSync(join(workspace, "dist/client/.vite"), { recursive: true });
    writeFileSync(
      join(workspace, "dist/client/index.html"),
      "<html><head><title>Antelope DMS</title></head><body>__DMS_APP__</body></html>",
    );
    writeFileSync(join(workspace, "dist/client/.vite/manifest.json"), "{}");
    await new Promise<void>((settle) => backend.listen(0, "127.0.0.1", settle));
    const backendAddress = addressOf(backend);
    process.env.DMS_API_BASE_URL = `http://127.0.0.1:${backendAddress.port}`;
    Reflect.set(globalThis, "__dmsLeakProbe", probe);
    const site = createServer(await requestHandlerOf(workspace));
    frontend = site;
    await new Promise<void>((settle) => site.listen(0, "127.0.0.1", settle));
    const url = `http://127.0.0.1:${addressOf(site).port}`;
    for (let render = 0; render < RENDERS; render += 1) {
      const response = await fetch(`${url}/page?render=${render}`, {
        headers: { accept: "text/html" },
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Rendered \/page.*widget/);
    }
    assert.equal(probe.hooks.size, 0);
    assert.equal(probe.uiAppConfig.ui?.button?.compoundVariants?.length, 1);
    const errors = context.mock.method(console, "error", () => undefined);
    await getPageAheadOfItsRequest(`${url}/stayed`, reads);
    for (let left = 0; left < RENDERS; left += 1)
      await leaveMidRender(`${url}/left`, reads);
    assert.equal(probe.hooks.size, 0);
    assert.equal(errors.mock.callCount(), 0, "leaving is not a failure");
    assert.ok((await retainedApps(probe)) <= 1);
  } finally {
    probe.timers.forEach(clearInterval);
    Reflect.deleteProperty(globalThis, "__dmsLeakProbe");
    frontend?.closeAllConnections();
    backend.closeAllConnections();
    await Promise.all(
      [frontend, backend].map(
        (server) =>
          new Promise<void>((settle) =>
            server?.listening ? server.close(() => settle()) : settle(),
          ),
      ),
    );
    if (previousBackend === undefined) delete process.env.DMS_API_BASE_URL;
    else process.env.DMS_API_BASE_URL = previousBackend;
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
    rmSync(workspace, { recursive: true, force: true });
  }
});
