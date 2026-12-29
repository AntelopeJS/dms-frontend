import * as assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request,
  type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  copyStaticTemplates,
  createFrontendModuleRegistry,
  writeFrontendModuleRegistry,
} from "../src/common";
import { resolveServerDeclarations } from "../templates/vue/server/module-routes.mjs";
import {
  routeRuleFor,
  ruleHeaders,
} from "../templates/vue/server/route-rules.mjs";
import type { DmsServerSetup } from "../templates/vue/server-module";
import { requestOf } from "./helpers/http-doubles";
import { addressOf } from "./helpers/net";
import { requestHandlerOf } from "./helpers/workspace-server";

/** A long run of slashes. */
const LONGEST_PATH = 60_000;
/** A linear read takes well under this much CPU; a quadratic one would not. */
const LINEAR_TIME_MICROSECONDS = 500_000;

const PUBLIC_CACHE = {
  public: true as const,
  maxAge: 300,
  staleWhileRevalidate: 3600,
};

function writeFixture(root: string, path: string, content: string): void {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function resolved(
  declarations: { id: string; priority?: number; setup: DmsServerSetup }[],
) {
  const warnings: string[] = [];
  const { rules } = resolveServerDeclarations(declarations, (message: string) =>
    warnings.push(message),
  );
  return { rules, warnings };
}

void describe("Route rule declarations", () => {
  void it("merge from the least to the most specific pattern", () => {
    const { rules, warnings } = resolved([
      {
        id: "site",
        setup: (server) =>
          server.registerRouteRules({
            "/legal/**": {
              cache: PUBLIC_CACHE,
              headers: { "x-section": "legal", "x-robots-tag": "all" },
            },
            "/legal/drafts/*": {
              cache: false,
              headers: { "x-robots-tag": "noindex" },
            },
            "/builder/**": { ssr: false },
          }),
      },
    ]);
    assert.deepEqual(warnings, []);
    assert.deepEqual(routeRuleFor(rules, "/legal"), {
      cache: PUBLIC_CACHE,
      headers: { "x-section": "legal", "x-robots-tag": "all" },
    });
    assert.deepEqual(routeRuleFor(rules, "/legal/drafts/next"), {
      cache: false,
      headers: { "x-section": "legal", "x-robots-tag": "noindex" },
    });
    assert.deepEqual(routeRuleFor(rules, "/builder/flows/1"), {
      ssr: false,
      headers: {},
    });
    assert.deepEqual(routeRuleFor(rules, "/dashboard"), { headers: {} });
  });

  void it("let a literal segment override a wildcard tail, whatever the declaration order", () => {
    const { rules, warnings } = resolved([
      {
        id: "site",
        setup: (server) =>
          server.registerRouteRules({
            "/legal/drafts": { headers: { "x-robots-tag": "noindex" } },
            "/legal/*": { headers: { "x-robots-tag": "all" } },
          }),
      },
    ]);
    assert.deepEqual(warnings, []);
    assert.deepEqual(routeRuleFor(rules, "/legal/drafts"), {
      headers: { "x-robots-tag": "noindex" },
    });
  });

  void it("keep the higher-priority module's rule for one pattern, and say so", () => {
    const { rules, warnings } = resolved([
      {
        id: "low",
        priority: 1,
        setup: (s) => s.registerRouteRules({ "/x": { ssr: false } }),
      },
      {
        id: "high",
        priority: 9,
        setup: (s) => s.registerRouteRules({ "/x": { cache: PUBLIC_CACHE } }),
      },
    ]);
    assert.deepEqual(routeRuleFor(rules, "/x"), {
      cache: PUBLIC_CACHE,
      headers: {},
    });
    assert.deepEqual(warnings, [
      'Frontend module low declares the route rule "/x", which is ignored: high (priority 9) declares it.',
    ]);
  });

  void it("ignore a malformed rule with a warning", () => {
    const { rules, warnings } = resolved([
      {
        id: "site",
        setup: (server) => {
          const registerRouteRulesFromJavaScript: Function =
            server.registerRouteRules.bind(server);
          registerRouteRulesFromJavaScript({
            "legal/**": { ssr: false },
            "/a": { ssr: true },
            "/b": { headers: { "cache-control": "public" } },
            "/c": { headers: { "bad header": "x" } },
            "/d": { cache: { public: true, maxAge: -1 } },
            "/e": { cache: { maxAge: 10 } },
          });
        },
      },
    ]);
    assert.deepEqual(rules, []);
    assert.equal(warnings.length, 6);
    assert.match(warnings[2], /the server sets "cache-control" itself/);
  });

  void it("ignore a header value that would split the answer", () => {
    const { rules, warnings } = resolved([
      {
        id: "site",
        setup: (server) =>
          server.registerRouteRules({
            "/a": { headers: { "x-a": "ok\r\nset-cookie: stolen=1" } },
            "/b": { headers: { "x-b": "line\nbreak" } },
            "/c": { headers: { "x-c": "nul\u0000" } },
            "/d": { headers: { "x-d": "tab\tkept" } },
          }),
      },
    ]);
    assert.deepEqual(
      rules.map(
        (rule: { pattern: { pattern: string } }) => rule.pattern.pattern,
      ),
      ["/d"],
    );
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /"x-a" is not a header with a text value/);
  });
});

void describe("Route rule framing policies", () => {
  void it("ignore a framing policy that would drop frame-ancestors", () => {
    const { rules, warnings } = resolved([
      {
        id: "site",
        setup: (server) =>
          server.registerRouteRules({
            "/a": { headers: { "content-security-policy": "" } },
            "/b": {
              headers: { "Content-Security-Policy": "default-src 'self'" },
            },
            "/c": {
              headers: {
                "content-security-policy":
                  "frame-ancestors-x https://docs.test",
              },
            },
            "/d": {
              headers: {
                "content-security-policy":
                  "default-src 'self'; frame-ancestors https://docs.test",
              },
            },
            "/e": {
              headers: {
                "Content-Security-Policy":
                  "default-src 'self', FRAME-ANCESTORS 'none'",
              },
            },
            "/f": {
              headers: {
                "content-security-policy": "\u00a0frame-ancestors 'self'",
              },
            },
            "/g": {
              headers: { "content-security-policy": "frame-ancestors\u00a0*" },
            },
          }),
      },
    ]);
    assert.deepEqual(
      rules.map(
        (rule: { pattern: { pattern: string } }) => rule.pattern.pattern,
      ),
      ["/d", "/e"],
    );
    assert.equal(warnings.length, 5);
    assert.match(
      warnings[1],
      /"Content-Security-Policy" has no frame-ancestors/,
    );
  });
});

void describe("Route rule headers", () => {
  const rule = { cache: PUBLIC_CACHE, headers: { "x-section": "legal" } };
  const anonymous = requestOf({ method: "GET" });

  void it("make a cookie-less visit to a public page publicly cacheable", () => {
    assert.deepEqual(
      ruleHeaders(rule, anonymous, { publicAccess: true }, 200),
      {
        "x-section": "legal",
        "cache-control": "public, max-age=300, stale-while-revalidate=3600",
        vary: "X-Inertia, Cookie, X-Inertia-Partial-Component, X-Inertia-Partial-Data, X-Inertia-Partial-Except, X-Inertia-Except-Once-Props",
      },
    );
  });

  void it("keep everything else private", () => {
    const privateCases: [IncomingMessage, unknown, number][] = [
      [
        requestOf({ method: "GET", headers: { cookie: "dms_locale=fr" } }),
        { publicAccess: true },
        200,
      ],
      [
        requestOf({ method: "GET", headers: { "x-content-language": "fr" } }),
        { publicAccess: true },
        200,
      ],
      [
        requestOf({ method: "GET", headers: { "x-dms-ui-shop": "1" } }),
        { publicAccess: true },
        200,
      ],
      [anonymous, { publicAccess: false }, 200],
      [anonymous, undefined, 200],
      [anonymous, { publicAccess: true }, 500],
    ];
    for (const [request, route, status] of privateCases)
      assert.deepEqual(ruleHeaders(rule, request, route, status), {
        "x-section": "legal",
      });
  });
});

const FIXTURE_ENTRY = `
import { defineDmsServer } from "#dms/server";

export default defineDmsServer((server) => {
  server.registerRouteRules({
    "/legal/**": { cache: { public: true, maxAge: 300 }, headers: { "x-section": "legal" } },
    "/builder/**": { ssr: false },
    "/embed/**": { headers: { "Content-Security-Policy": "frame-ancestors 'self' https://docs.example" } },
  });
});
`;

const SSR_RENDERER = `
export async function renderDmsPage() {
  return { body: '<p data-server-rendered="true">server rendered</p>', head: { headTags: "<title>Rendered</title>", htmlAttrs: "", bodyAttrs: "" }, overlays: "" };
}
export function registerDmsIconCollections() {}
`;

void describe("Route rules in the production server", () => {
  const workspace = realpathSync(mkdtempSync(resolve(".server-route-rules-")));
  const source = mkdtempSync(join(tmpdir(), "dms-rules-fixture-"));
  let backend: Server | undefined;
  let frontend: Server | undefined;
  let frontendUrl = "";
  const environment = {
    DMS_API_BASE_URL: process.env.DMS_API_BASE_URL,
    DMS_SESSION_SECRET: process.env.DMS_SESSION_SECRET,
  };

  before(async () => {
    const upstream = createServer((request, response) => {
      const path = new URL(
        request.url ?? "/",
        "http://backend",
      ).searchParams.get("path");
      if (path?.endsWith("/broken")) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          route: {
            publicAccess:
              path?.startsWith("/legal") || path?.startsWith("/builder"),
          },
          layout: {},
          shared: { siteLayout: {} },
        }),
      );
    });
    backend = upstream;
    await new Promise<void>((settle) =>
      upstream.listen(0, "127.0.0.1", settle),
    );
    const backendAddress = addressOf(upstream);
    process.env.DMS_API_BASE_URL = `http://127.0.0.1:${backendAddress.port}`;
    process.env.DMS_SESSION_SECRET =
      "a-test-only-session-secret-of-32-characters";

    writeFixture(source, "dms.server.ts", FIXTURE_ENTRY);
    copyStaticTemplates(workspace);
    writeFixture(workspace, "package.json", '{"type":"module"}');
    writeFixture(workspace, "dist/ssr/ssr-renderer.js", SSR_RENDERER);
    const layers = [{ path: source, packageName: "@acme/site-frontend" }];
    const registry = createFrontendModuleRegistry(workspace, layers);
    cpSync(source, registry.modules[0].root, { recursive: true });
    writeFrontendModuleRegistry(workspace, layers);
    const { build } = await import("vite");
    await build({
      configFile: join(workspace, "vite.server.config.ts"),
      root: workspace,
      logLevel: "silent",
    });
    const site = createServer(await requestHandlerOf(workspace));
    frontend = site;
    await new Promise<void>((settle) => site.listen(0, "127.0.0.1", settle));
    const address = addressOf(site);
    frontendUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    for (const server of [frontend, backend]) {
      server?.closeAllConnections();
      await new Promise((settle) => server?.close(settle));
    }
    for (const [name, value] of Object.entries(environment))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  });

  const visit = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${frontendUrl}${path}`, {
      headers: { accept: "text/html", ...headers },
    });

  void it("serves a cookie-less public page with the rule's cache and headers, document and Inertia alike", async () => {
    const variants: Record<string, string>[] = [{}, { "x-inertia": "true" }];
    for (const headers of variants) {
      const response = await visit("/legal/terms", headers);
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("cache-control"),
        "public, max-age=300",
      );
      assert.match(response.headers.get("vary") ?? "", /^X-Inertia, Cookie\b/);
      assert.equal(response.headers.get("x-section"), "legal");
    }
  });

  void it("keeps the same page private for a visitor with any cookie", async () => {
    const response = await visit("/legal/terms", { cookie: "dms_locale=fr" });
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.equal(response.headers.get("x-section"), "legal");
  });

  void it("keeps pages without a rule as they were", async () => {
    const response = await visit("/dashboard");
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.match(await response.text(), /server rendered/);
  });

  void it("gives an ssr: false page the client-rendered shell", async () => {
    const html = await (await visit("/builder/flows")).text();
    assert.doesNotMatch(html, /server rendered/);
    assert.match(html, /<script data-page="app" type="application\/json">/);
    assert.match(html, /<div id="app"><\/div>/);
  });

  registerVaryTest(visit);
  registerFramingTests(() => frontendUrl, visit);
});

type Visit = (
  path: string,
  headers?: Record<string, string>,
) => Promise<Response>;

function registerVaryTest(visit: Visit): void {
  void it("names in Vary every header that changes a public page's props", async () => {
    const inertia = { "x-inertia": "true" };
    const whole = await visit("/legal/terms", inertia);
    const props = await whole.text();
    const [onceKey] = /shared:[\w-]{16}/.exec(props) ?? ["shared:unsent"];
    const partial = {
      ...inertia,
      "x-inertia-partial-component": "DmsDynamicPage",
    };
    for (const headers of [
      { ...partial, "x-inertia-partial-data": "page" },
      { ...partial, "x-inertia-partial-except": "path" },
      { ...inertia, "x-inertia-except-once-props": onceKey },
    ]) {
      const response = await visit("/legal/terms", headers);
      assert.match(response.headers.get("cache-control") ?? "", /^public/);
      assert.notEqual(await response.text(), props);
      const vary = (response.headers.get("vary") ?? "").toLowerCase();
      for (const name of Object.keys(headers))
        assert.ok(vary.split(", ").includes(name), name);
    }
  });
}

function registerFramingTests(frontendUrl: () => string, visit: Visit): void {
  const SELF_ONLY = "frame-ancestors 'self'";
  const WIDENED = "frame-ancestors 'self' https://docs.example";
  const DOCUMENT_AND_INERTIA: Record<string, string>[] = [
    {},
    { "x-inertia": "true" },
  ];

  void it("lets only the dashboard frame a page without a framing rule, document and Inertia alike", async () => {
    for (const headers of DOCUMENT_AND_INERTIA) {
      const response = await visit("/dashboard", headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-security-policy"), SELF_ONLY);
    }
  });

  void it("lets only the dashboard frame an error page", async () => {
    for (const headers of DOCUMENT_AND_INERTIA) {
      const response = await visit("/reports/broken", headers);
      assert.equal(response.status, 500);
      assert.equal(response.headers.get("content-security-policy"), SELF_ONLY);
    }
  });

  void it("sends a rule's framing policy in place of the default, whatever the header's case", async () => {
    for (const headers of DOCUMENT_AND_INERTIA)
      for (const path of ["/embed/block", "/embed/broken"])
        assert.equal(
          (await visit(path, headers)).headers.get("content-security-policy"),
          WIDENED,
        );
  });

  const headersAt = (target: string) =>
    new Promise<IncomingHttpHeaders>((settle, fail) => {
      request(`${frontendUrl()}/`, {
        path: target,
        headers: { accept: "text/html" },
      })
        .on("response", (response) => {
          response.resume();
          settle(response.headers);
        })
        .on("error", fail)
        .end();
    });

  void it("applies a rule to every spelling of its path the backend serves as the same page", async () => {
    for (const target of [
      "/.//legal/terms",
      "/x/..//legal//",
      "/legal/terms//",
    ])
      assert.equal((await headersAt(target))["x-section"], "legal", target);
    assert.equal(
      (await headersAt("/.//embed/block"))["content-security-policy"],
      WIDENED,
    );
  });
}

void describe("A page's path", () => {
  void it("names one page whatever the slashes around its path", () => {
    const { rules } = resolved([
      {
        id: "site",
        setup: (server) =>
          server.registerRouteRules({
            "/": { headers: { "x-page": "root" } },
            "/legal/terms": { headers: { "x-page": "terms" } },
          }),
      },
    ]);
    const pageOf = (path: string) =>
      routeRuleFor(rules, path).headers["x-page"];
    for (const path of ["/", "//", "///"]) assert.equal(pageOf(path), "root");
    for (const path of ["/legal/terms", "//legal/terms", "/legal/terms//"])
      assert.equal(pageOf(path), "terms");
    assert.equal(pageOf("/legal//terms"), undefined);
  });

  void it("is read in time linear in its length", () => {
    const path = `/a${"/".repeat(LONGEST_PATH)}b`;
    const started = process.cpuUsage();
    routeRuleFor([], path);
    const spent = process.cpuUsage(started);
    assert.ok(spent.user + spent.system < LINEAR_TIME_MICROSECONDS);
  });
});
