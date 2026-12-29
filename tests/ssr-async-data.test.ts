import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { parse } from "devalue";
import { close, listen } from "./fixtures/server-modules";
import {
  buildSsrFixtureWorkspace,
  writeSsrBaseWorkspace,
} from "./fixtures/ssr-errors-workspace";
import { isObjectLike } from "./helpers/guards";
import {
  isJsonObject,
  isJsonValue,
  type JsonValue,
  parseJson,
} from "./helpers/json";
import { requestHandlerOf } from "./helpers/workspace-server";

/**
 * The pages render through the real SSR entry: the payload the browser
 * hydrates with is only what the HTML of the same render shows.
 */
const FIXTURE_MODULES = `
import {defineComponent,h} from 'vue';
import {Icon,addIcon} from '@iconify/vue';
import {$fetch,createDmsError,defineDmsPageMeta,useDmsAsyncData,useDmsState} from './frontend-module';
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
export const frontendModules=[{options:{public:{}},module:{setup(sdk){
 addIcon('fixture:dot',{body:'<circle cx="1" cy="1" r="1"/>',width:2,height:2});
 sdk.registerPlugin(async()=>{const {data,refresh}=useDmsAsyncData('plugin-key',()=>$fetch('/plugin-data'),{lazy:true});if(!data.value)await refresh()});
 sdk.registerMiddleware('guard-data',async to=>{if(to.path!=='/guarded')return;await sleep(5);useDmsState('guard-state',()=>undefined,{transfer:true}).value='set by the guard';await useDmsAsyncData('guard-key',async()=>'loaded by the guard')},{global:true});
 const Lazy=defineComponent({setup(){const {data,status}=useDmsAsyncData('lazy-key',async()=>{await sleep(1);return 'fresh'},{lazy:true});return()=>h('p','lazy '+status.value+':'+data.value)}});
 const Slow=defineComponent({async setup(){await sleep(30);return()=>h('p','slow sibling')}});
 sdk.registerPage('lazy',defineComponent({setup(){return()=>h('div',[h(Lazy),h(Slow)])}}));
 const GuardedContent=defineComponent({setup(){const state=useDmsState('guard-state');const {data}=useDmsAsyncData('guard-key',async()=>'loaded again');return()=>h('p','content:'+state.value+':'+data.value)}});
 sdk.registerPage('guarded',defineComponent({setup(){defineDmsPageMeta({});const state=useDmsState('guard-state');return()=>h('div',[h('p','page:'+state.value),h(GuardedContent)])}}));
 sdk.registerPage('client-only',defineComponent({setup(){const {data,status}=useDmsAsyncData('client-key',()=>$fetch('/client-data'),{server:false,default:()=>'default'});return()=>h('p','client '+status.value+':'+data.value)}}));
 sdk.registerPage('plugin',defineComponent({setup(){const {data}=useDmsAsyncData('plugin-key',()=>$fetch('/plugin-data'),{lazy:true});return()=>h('p','plugin:'+data.value)}}));
 sdk.registerPage('payload',defineComponent({setup(){
  const seen=useDmsState('seen',()=>new Set(['a','b']),{transfer:true});
  useDmsState('since',()=>new Date('2026-10-02T00:00:00.000Z'),{transfer:true});
  useDmsState('closing',()=>'</script><script>alert(1)</script>',{transfer:true});
  useDmsState('server-only',()=>'private-value');
  useDmsState('instance',()=>new (class Box{value=1})(),{transfer:true});
  const {status}=useDmsAsyncData('missing',async()=>{throw createDmsError({statusCode:404,statusMessage:'Not Found',data:'orders.not_found'})});
  return()=>h('p',['payload '+status.value+':'+seen.value.size,h(Icon,{icon:'fixture:dot'})])}}));
}}}];`;

/** What `devalue` revives beyond JSON: dates and sets of JSON values. */
type Revived = JsonValue | Date | Set<JsonValue>;

interface Payload {
  data: Record<string, Revived>;
  errors: Record<string, Revived>;
  state: Record<string, Revived>;
}

function isRevived(value: unknown): value is Revived {
  return (
    isJsonValue(value) ||
    value instanceof Date ||
    (value instanceof Set && [...value].every(isJsonValue))
  );
}

function isRevivedTable(value: unknown): value is Record<string, Revived> {
  return isObjectLike(value) && Object.values(value).every(isRevived);
}

function isPayload(value: unknown): value is Payload {
  return (
    isObjectLike(value) &&
    "data" in value &&
    isRevivedTable(value.data) &&
    "errors" in value &&
    isRevivedTable(value.errors) &&
    "state" in value &&
    isRevivedTable(value.state)
  );
}

function serverPayload(html: string): Payload {
  const match = html.match(
    /<script id="dms-payload" type="application\/json">(.*?)<\/script>/s,
  );
  assert.ok(match, "every server render carries its payload");
  const parsed: unknown = parse(match[1]);
  assert.ok(isPayload(parsed), "the payload holds data, errors and state");
  return parsed;
}

function payload(html: string): Record<string, Revived> {
  return serverPayload(html).data;
}

function writeAsyncDataWorkspace(workspace: string): void {
  writeSsrBaseWorkspace(workspace);
  writeFileSync(
    join(workspace, "frontend-modules.generated.ts"),
    FIXTURE_MODULES,
  );
  buildSsrFixtureWorkspace(workspace);
}

void it("hydrates a server render with exactly the data its HTML shows", async (context) => {
  const workspace = mkdtempSync(resolve(".ssr-async-data-"));
  const previousBackend = process.env.DMS_API_BASE_URL;
  const backendCalls: string[] = [];
  const backend = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    backendCalls.push(url.pathname);
    response.setHeader("content-type", "application/json");
    const path = url.searchParams.get("path");
    if (url.pathname === "/dms/page" && path) {
      response.end(JSON.stringify({ componentName: path.slice(1) }));
      return;
    }
    response.end(JSON.stringify(`backend ${url.pathname}`));
  });
  let frontend: ReturnType<typeof createServer> | undefined;
  try {
    writeAsyncDataWorkspace(workspace);
    process.env.DMS_API_BASE_URL = await listen(backend);
    const site = createServer(await requestHandlerOf(workspace));
    frontend = site;
    const base = await listen(site);
    const render = async (path: string) => {
      const response = await fetch(`${base}${path}`, {
        headers: { accept: "text/html" },
      });
      assert.equal(response.status, 200, path);
      return response.text();
    };

    const lazy = await render("/lazy");
    assert.match(lazy, /lazy success:fresh/);
    assert.equal(payload(lazy)["lazy-key"], "fresh");

    const guarded = await render("/guarded");
    assert.match(guarded, /page:set by the guard/);
    assert.match(guarded, /content:set by the guard:loaded by the guard/);
    assert.equal(
      serverPayload(guarded).state["guard-state"],
      "set by the guard",
    );
    assert.equal(payload(guarded)["guard-key"], "loaded by the guard");

    backendCalls.length = 0;
    const clientOnly = await render("/client-only");
    assert.match(clientOnly, /client idle:default/);
    assert.equal("client-key" in payload(clientOnly), false);
    assert.equal(backendCalls.includes("/client-data"), false);

    backendCalls.length = 0;
    const plugin = await render("/plugin");
    assert.match(plugin, /plugin:backend \/plugin-data/);
    assert.equal(payload(plugin)["plugin-key"], "backend /plugin-data");
    assert.deepEqual(
      backendCalls.filter((path) => path === "/plugin-data"),
      ["/plugin-data"],
    );

    const logged = context.mock.method(console, "error", () => {});
    const page = await render("/payload");
    logged.mock.restore();
    assert.match(page, /payload error:2/);
    assert.match(page, /<circle cx="1" cy="1" r="1"/);
    const icons = page.match(
      /<script id="dms-ssr-icons" type="application\/json">(.*?)<\/script>/s,
    );
    assert.ok(icons, "the icons script follows the payload");
    const icon = parseJson(icons[1]);
    assert.ok(isJsonObject(icon), "the icons script holds an object");
    assert.deepEqual(Object.keys(icon), ["fixture:dot"]);
    assert.doesNotMatch(page, /<\/script><script>alert/);
    assert.doesNotMatch(page, /private-value/);
    const transferred = serverPayload(page);
    assert.deepEqual(transferred.state.seen, new Set(["a", "b"]));
    assert.deepEqual(
      transferred.state.since,
      new Date("2026-10-02T00:00:00.000Z"),
    );
    assert.equal(
      transferred.state.closing,
      "</script><script>alert(1)</script>",
    );
    assert.deepEqual(transferred.errors.missing, {
      statusCode: 404,
      statusMessage: "Not Found",
      message: "Not Found",
      data: "orders.not_found",
    });
    assert.equal("instance" in transferred.state, false);
    assert.ok(
      logged.mock.calls.some((call) =>
        String(call.arguments[0]).includes('"instance" cannot be serialized'),
      ),
    );
  } finally {
    await Promise.all([close(frontend), close(backend)]);
    if (previousBackend === undefined) delete process.env.DMS_API_BASE_URL;
    else process.env.DMS_API_BASE_URL = previousBackend;
    rmSync(workspace, { recursive: true, force: true });
  }
});
