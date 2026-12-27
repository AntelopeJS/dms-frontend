import * as assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { serverAuth } from "../templates/vue/server/auth-hooks.mjs";
import { BackendResponseError } from "../templates/vue/server/backend-response.mjs";
import { loadPageProps } from "../templates/vue/server/page-props.mjs";
import { redirectSignedOutPrivatePage } from "../templates/vue/server/page-redirects.mjs";
import * as sessions from "../templates/vue/server/auth/session.mjs";
import { resolveServerDeclarations } from "../templates/vue/server/module-routes.mjs";
import type {
  DmsServerEvent,
  DmsServerSetup,
  DmsSession,
} from "../templates/vue/server-module";
import { isNumber, isText } from "./helpers/guards";
import { requestOf, responseOf, serverRequestOf } from "./helpers/http-doubles";
import { jsonAt, responseJson } from "./helpers/json";
import { type AuthServer, startAuthServer } from "./helpers/auth-server";

const SESSION_SECRET = "a-test-only-session-secret-of-32-characters";
const ACCOUNT_ID = "0b5e7c2a-4d1f-4a8e-9c3b-2f6d8e1a7b40";

const context: Parameters<typeof serverAuth>[1] = (id) => ({
  module: { id, options: undefined, privateOptions: undefined },
  app: { authEstablishEndpoints: [] },
  authOwner: undefined,
});

function resolved(
  declarations: { id: string; priority?: number; setup: DmsServerSetup }[],
) {
  const warnings: string[] = [];
  const modules = resolveServerDeclarations(declarations, (message: string) =>
    warnings.push(message),
  );
  return { modules, warnings };
}

function registerDefaultAuthTests(): void {
  void it("leave pages without a session where no module registers them", () => {
    const auth = serverAuth(undefined, context);
    assert.equal(auth.signInPath, "/auth");
    assert.equal(auth.signInLocation("/x?y=1"), "/auth?redirect=%2Fx%3Fy%3D1");
    assert.equal(auth.isSignInExempt("/auth/2fa"), true);
    assert.equal(auth.isSignInExempt("/onboarding"), true);
    assert.equal(auth.isSignInExempt("/dashboard"), false);
    assert.equal(auth.isSignInExempt("/auth"), true);
    assert.equal(auth.isSignInExempt("/authors"), false);
    assert.equal(auth.isSignInExempt("/auth-callback"), false);
    assert.deepEqual(
      auth.view({
        user: { name: "Ada" },
        accountId: "a",
        activeTenantId: "t",
        updatedAt: 7,
        accessToken: "secret",
        persistent: false,
      }),
      {},
    );
  });

  void it("renew no session where no module registers them", async () => {
    const auth = serverAuth(undefined, context);
    assert.equal(
      await auth.refresh(
        serverRequestOf({ method: "GET", url: "/" }),
        responseOf(),
      ),
      undefined,
    );
  });

  void it("exempt the provider's sign-in path when it names no exempt pages", () => {
    const { modules } = resolved([
      { id: "dms", setup: (s) => s.registerAuth({ signInPath: "/login" }) },
    ]);
    const auth = serverAuth(modules.auth, context);
    assert.equal(auth.signInLocation("/x"), "/login?redirect=%2Fx");
    assert.equal(auth.isSignInExempt("/login"), true);
    assert.equal(auth.isSignInExempt("/login/"), true);
    assert.equal(auth.isSignInExempt("/login/reset"), true);
    assert.equal(auth.isSignInExempt("/onboarding"), true);
    assert.equal(auth.isSignInExempt("/logins"), false);
    assert.equal(auth.isSignInExempt("/auth"), false);
    assert.equal(auth.isSignInExempt("/dashboard"), false);
  });

  void it("use the provider's, the server adding the session stamp", () => {
    const { modules } = resolved([
      {
        id: "dms",
        setup: (s) =>
          s.registerAuth({
            signInPath: "/login",
            signInExempt: ["/login/**", "/welcome"],
            publicSession: (session) => ({
              user: session.user,
              session: { accountId: session.accountId },
            }),
          }),
      },
    ]);
    const auth = serverAuth(modules.auth, context);
    assert.equal(auth.provider, "dms");
    assert.equal(auth.signInLocation("/x"), "/login?redirect=%2Fx");
    assert.equal(auth.isSignInExempt("/login"), true);
    assert.equal(auth.isSignInExempt("/login/reset"), true);
    assert.equal(auth.isSignInExempt("/welcome/x"), false);
    assert.equal(auth.isSignInExempt("/auth"), false);
    assert.deepEqual(
      auth.view({
        user: { name: "Ada" },
        accountId: "a",
        updatedAt: 9,
        accessToken: "secret",
        persistent: false,
      }),
      { user: { name: "Ada" }, session: { accountId: "a", updatedAt: 9 } },
    );
    assert.deepEqual(auth.view(undefined), {});
  });
}

function registerSignInPageTests(): void {
  void it("open the pages of a signed-out visit that only the frontend has", async () => {
    const { modules } = resolved([
      {
        id: "dms",
        setup: (s) =>
          s.registerAuth({ signInPath: "/login", signInExempt: ["/welcome"] }),
      },
    ]);
    const auth = serverAuth(modules.auth, context);
    const frontendOnly = {
      fetchJson: () => Promise.reject(new BackendResponseError(404, undefined)),
      isFrontendPage: () => Promise.resolve(true),
    };
    const redirected = [];
    for (const url of [
      "/login?redirect=%2Fx",
      "/login/reset",
      "/welcome",
      "/x",
      "/logins",
    ]) {
      const request = serverRequestOf({ method: "GET", url });
      const { props } = await loadPageProps(request, frontendOnly, auth);
      const response = responseOf(request);
      if (redirectSignedOutPrivatePage(request, response, props, auth))
        redirected.push(url);
    }
    assert.deepEqual(redirected, ["/x", "/logins"]);
  });
}

void describe("Auth hook declarations", () => {
  void it("come from the highest-priority module that registers them, and another one is reported", () => {
    const { modules, warnings } = resolved([
      {
        id: "low",
        priority: 1,
        setup: (s) => s.registerAuth({ signInPath: "/other" }),
      },
      {
        id: "dms",
        priority: 5,
        setup: (s) => s.registerAuth({ signInPath: "/auth" }),
      },
    ]);
    assert.equal(modules.auth?.id, "dms");
    assert.equal(modules.auth?.signInPath, "/auth");
    assert.deepEqual(warnings, [
      "Frontend module low registers auth hooks, which are ignored: dms (priority 5) provides them.",
    ]);
  });

  void it("are ignored whole when malformed, with a warning", () => {
    const { modules, warnings } = resolved([
      {
        id: "dms",
        setup: (s) => s.registerAuth({ signInExempt: ["auth/**"] }),
      },
      {
        id: "saas",
        setup: (s) => {
          const registerAuthFromJavaScript: Function = s.registerAuth.bind(s);
          registerAuthFromJavaScript({ refreshSession: "no" });
        },
      },
    ]);
    assert.equal(modules.auth, undefined);
    assert.match(
      warnings[0],
      /^Frontend module dms registers auth hooks, which are ignored: signInExempt/,
    );
    assert.match(warnings[1], /refreshSession is not a function/);
  });

  registerDefaultAuthTests();

  registerSignInPageTests();

  void it("call the provider's hooks with the registered object as this", async () => {
    const secret = process.env.DMS_SESSION_SECRET;
    process.env.DMS_SESSION_SECRET = SESSION_SECRET;
    try {
      const hooks = {
        async refreshSession(_event: DmsServerEvent, session: DmsSession) {
          return this.userOf(session) ? session : undefined;
        },
        publicSession(session: DmsSession) {
          return { user: this.userOf(session) };
        },
        userOf: (session: DmsSession) => session.user,
      };
      const { modules } = resolved([
        { id: "dms", setup: (s) => s.registerAuth(hooks) },
      ]);
      const auth = serverAuth(modules.auth, (id) => ({
        module: { id, options: {}, privateOptions: {} },
        app: { authEstablishEndpoints: [] },
        authOwner: id,
      }));
      assert.deepEqual(
        auth.view({ user: { name: "Ada" }, persistent: false }),
        {
          user: { name: "Ada" },
        },
      );
      const jar = responseOf();
      sessions.writeSession(jar, {
        accessToken: "a",
        user: { name: "Ada" },
        persistent: false,
      });
      const request = serverRequestOf({
        method: "GET",
        url: "/private",
        headers: { cookie: cookiePairs(jar).join("; "), host: "localhost" },
      });
      const refreshed = await auth.refresh(request, responseOf(request));
      assert.equal(refreshed?.accessToken, "a");
    } finally {
      if (secret === undefined) delete process.env.DMS_SESSION_SECRET;
      else process.env.DMS_SESSION_SECRET = secret;
    }
  });
});

const FIXTURE_ENTRY = `
import { defineDmsServer } from "#dms/server";

export default defineDmsServer((server) => {
  server.registerAuth({
    signInPath: "/login",
    signInExempt: ["/login/**"],
    async refreshSession(event, session) {
      const renewed = { ...session, accessToken: "renewed-" + event.module.id };
      event.session.write(renewed);
      return renewed;
    },
    publicSession: (session) => ({
      user: { ...session.user, viaHook: true },
      session: { accountId: session.accountId },
    }),
  });
  server.registerRoute("GET", "/api/_fixture/session", (event) => ({
    read: event.session.read(),
    view: event.session.view(),
    account: event.cookies.readSealed(
      "dms_account_${ACCOUNT_ID.replaceAll("-", "")}",
      (value): value is object => typeof value === "object" && value !== null,
    ),
  }));
  server.registerRoute("POST", "/api/_fixture/session", (event) => {
    event.session.write({ accessToken: "from-module", persistent: false, user: { name: "Grace" } });
    return null;
  });
});
`;

function setCookies(response: ServerResponse): string[] {
  const header = response.getHeader("set-cookie");
  return (Array.isArray(header) ? header : [header]).filter(isText);
}

function cookiePairs(response: ServerResponse): string[] {
  return setCookies(response).map((cookie) => cookie.split(";", 1)[0]);
}

function registerSessionRouteTests(frontendUrl: () => string): void {
  void it("hands the module owning sign-in the session and its own dms_* cookies", async () => {
    const jar = responseOf();
    const session = {
      accessToken: "a",
      refreshToken: "r",
      accountId: ACCOUNT_ID,
      user: { _id: "u1", name: "Ada" },
      persistent: false,
    };
    sessions.writeSession(jar, session);
    sessions.writeSealedCookie(
      jar,
      `dms_account_${ACCOUNT_ID.replaceAll("-", "")}`,
      { refreshToken: "r", accountId: ACCOUNT_ID },
      undefined,
    );
    const response = await fetch(`${frontendUrl()}/api/_fixture/session`, {
      headers: { cookie: cookiePairs(jar).join("; ") },
    });
    const body = await responseJson(response);
    assert.equal(jsonAt(body, "read", "accessToken"), "a");
    assert.deepEqual(jsonAt(body, "view", "user"), {
      _id: "u1",
      name: "Ada",
      viaHook: true,
    });
    assert.equal(jsonAt(body, "account", "refreshToken"), "r");
    assert.equal(jsonAt(body, "account", "accountId"), ACCOUNT_ID);
  });

  void it("keeps only a session written persistent for 30 days", () => {
    const persistent = responseOf();
    const session = responseOf();
    sessions.writeSession(persistent, { accessToken: "a", persistent: true });
    sessions.writeSession(session, { accessToken: "b", persistent: false });
    assert.match(setCookies(persistent)[0] ?? "", /; Max-Age=2592000/);
    assert.doesNotMatch(setCookies(session)[0] ?? "", /Max-Age/);
  });

  void it("writes the session cookie, ending with the browser when not persistent", async () => {
    const response = await fetch(`${frontendUrl()}/api/_fixture/session`, {
      method: "POST",
      headers: { origin: frontendUrl() },
    });
    assert.equal(response.status, 204);
    const [cookie] = response.headers.getSetCookie();
    assert.match(
      cookie,
      /^dms_session_[0-9a-f]{12}=[^;]+; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const written = sessions.readSession(
      requestOf({ headers: { cookie: cookie.split(";", 1)[0] } }),
    );
    assert.equal(written?.accessToken, "from-module");
    assert.ok(isNumber(written?.updatedAt));
  });
}

void describe("Auth hooks in the production server", () => {
  let server: AuthServer | undefined;
  let frontendUrl = "";

  before(async () => {
    server = await startAuthServer(
      ".server-auth-hooks-",
      [{ packageName: "@acme/auth-frontend", entry: FIXTURE_ENTRY }],
      (request, response) => {
        const authorization = request.headers.authorization ?? "";
        const signedIn = authorization.startsWith("Bearer renewed-");
        response.writeHead(signedIn ? 200 : 401, {
          "content-type": "application/json",
        });
        response.end(
          signedIn
            ? JSON.stringify({ route: { hasAccess: true }, layout: {} })
            : '{"message":"error.401"}',
        );
      },
      SESSION_SECRET,
    );
    frontendUrl = server.url;
  });

  after(() => server?.close());

  const visit = (path: string, cookie?: string) => {
    const headers = new Headers({ "x-inertia": "true" });
    if (cookie) headers.set("cookie", cookie);
    return fetch(`${frontendUrl}${path}`, { redirect: "manual", headers });
  };

  void it("sends a signed-out visit the backend refuses to the provider's sign-in page", async () => {
    const response = await visit("/private?tab=1");
    assert.equal(response.status, 302);
    assert.equal(
      response.headers.get("location"),
      "/login?redirect=%2Fprivate%3Ftab%3D1",
    );
  });

  void it("leaves the provider's exempt pages to the error page", async () => {
    const response = await visit("/login/reset");
    assert.equal(response.status, 401);
    assert.equal((await response.json()).props.error.statusCode, 401);
  });

  void it("renews a refused session through the provider's hook and retries the visit with it", async () => {
    const jar = responseOf();
    sessions.writeSession(jar, {
      accessToken: "expired",
      refreshToken: "refresh",
      accountId: "account-1",
      activeTenantId: "default",
      user: { name: "Ada", language: "fr" },
      persistent: false,
    });
    const response = await visit("/private", cookiePairs(jar)[0]);
    assert.equal(response.status, 200);
    const page = await responseJson(response);
    assert.deepEqual(jsonAt(page, "props", "user"), {
      name: "Ada",
      language: "fr",
      viaHook: true,
    });
    assert.equal(jsonAt(page, "props", "session", "accountId"), "account-1");
    assert.ok(isNumber(jsonAt(page, "props", "session", "updatedAt")));
    const [cookie] = response.headers.getSetCookie();
    const renewed = sessions.readSession(
      requestOf({ headers: { cookie: cookie.split(";", 1)[0] } }),
    );
    assert.equal(renewed?.accessToken, "renewed-acme__auth-frontend");
    assert.equal(
      renewed?.updatedAt,
      jsonAt(page, "props", "session", "updatedAt"),
    );
  });

  registerSessionRouteTests(() => frontendUrl);
});
