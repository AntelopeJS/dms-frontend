import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type App, type Component, createRenderer, h } from "vue";
import { isFunction, isText } from "./helpers/guards";
import { inertiaPage } from "./helpers/inertia-page";

const SITE = new URL("https://dash.test/orders");

const requests: string[] = [];
const departures: string[] = [];

class RecordedRequest {
  upload = {};
  open(method: string, url: string): void {
    requests.push(`${method} ${new URL(url, SITE).href}`);
  }
  setRequestHeader(): void {}
  abort(): void {}
  send(): void {}
  getAllResponseHeaders(): string {
    return "";
  }
}

Reflect.set(
  globalThis,
  "window",
  Object.assign(new EventTarget(), {
    location: {
      href: SITE.href,
      origin: SITE.origin,
      pathname: SITE.pathname,
      search: SITE.search,
      hash: SITE.hash,
      toString: () => SITE.href,
      assign: (url: string) => departures.push(`assign ${url}`),
      replace: (url: string) => departures.push(`replace ${url}`),
    },
    history: { state: null, pushState() {}, replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: "node" },
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    scrollTo() {},
  }),
);
Reflect.set(
  globalThis,
  "document",
  Object.assign(new EventTarget(), {
    cookie: "",
    head: { appendChild() {} },
    createElement: () => ({ style: {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
  }),
);
Reflect.set(globalThis, "XMLHttpRequest", RecordedRequest);
Reflect.set(globalThis, "HTMLElement", class {});

const { router } = await import("@inertiajs/vue3");
const {
  DmsLink,
  createDmsFrontendRuntime,
  keepDmsRouterOnSite,
  provideDmsFrontendRuntime,
  useDmsRouter,
} = await import("../templates/vue/frontend-module.ts");

router.init({
  initialPage: inertiaPage(SITE.pathname),
  resolveComponent: () => ({}),
  swapComponent: async () => {},
});
keepDmsRouterOnSite();

const OFF_SITE = [
  ["an absolute URL", "https://other.test/a"],
  ["a protocol-relative URL", "//other.test/b"],
  ["a slash then a backslash", "/\\other.test/c"],
  ["two backslashes", "\\\\other.test/d"],
  ["a tab inside the scheme", "ht\ttps://other.test/e"],
  ["a newline between the slashes", "/\n/other.test/f"],
] as const;

const PAST_HOVER_PREFETCH_MS = 150;
const settle = () =>
  new Promise((resolve) => setTimeout(resolve, PAST_HOVER_PREFETCH_MS));

const offSiteRequests = () =>
  requests.filter((request) => !request.includes(SITE.origin));

interface Element {
  tag: string;
  href?: string;
  listeners: Map<string, Function[]>;
  children: Element[];
}

function mount(root: Component): Element {
  const element = (tag: string): Element => ({
    tag,
    listeners: new Map(),
    children: [],
  });
  const renderer = createRenderer<Element, Element>({
    createElement: element,
    createText: () => element("#text"),
    createComment: () => element("#comment"),
    setText() {},
    setElementText() {},
    patchProp(target, key, _previous, next) {
      if (key === "href") target.href = isText(next) ? next : undefined;
      else target.listeners.set(key, [next].flat().filter(isFunction));
    },
    parentNode: () => null,
    nextSibling: () => null,
    insert(child, parent) {
      parent.children.push(child);
    },
    remove() {},
  });
  const container = element("#root");
  const app: App = renderer.createApp(root);
  provideDmsFrontendRuntime(app, createDmsFrontendRuntime());
  app.mount(container);
  const [first] = container.children;
  assert.ok(first, "the component drew an element");
  return first;
}

function pointerEvent(target: Element) {
  return {
    button: 0,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
    currentTarget: { tagName: target.tag.toUpperCase(), target: "" },
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

async function isLeftToBrowserOnHoverAndClick(
  target: Element,
): Promise<boolean> {
  const handlers = ["onMouseenter", "onMousedown", "onMouseup", "onClick"];
  const events = handlers.map((name) => {
    const event = pointerEvent(target);
    for (const listener of target.listeners.get(name) ?? []) listener(event);
    return event;
  });
  await settle();
  return events.every((event) => !event.defaultPrevented);
}

function linkTo(to: string): Element {
  return mount({ render: () => h(DmsLink, { to }, () => "link") });
}

function routerOf(): ReturnType<typeof useDmsRouter> {
  let found: ReturnType<typeof useDmsRouter> | undefined;
  mount({
    setup() {
      found = useDmsRouter();
      return () => h("div");
    },
  });
  assert.ok(found, "the component set up");
  return found;
}

beforeEach(() => {
  requests.length = 0;
  departures.length = 0;
});

void describe("A DmsLink to another site", () => {
  for (const [form, href] of OFF_SITE)
    void it(`leaves ${form} to the browser, with no router request`, async () => {
      const link = linkTo(href);
      assert.equal(link.href, href);
      assert.equal(await isLeftToBrowserOnHoverAndClick(link), true);
      assert.deepEqual(offSiteRequests(), []);
    });

  void it("never draws a script URL as a link", async () => {
    const link = linkTo("javascript:alert(1)");
    assert.equal(link.href, undefined);
    await isLeftToBrowserOnHoverAndClick(link);
    assert.deepEqual(requests, []);
  });

  void it("leaves a blob URL of this site to the browser", async () => {
    const href = `blob:${SITE.origin}/0b1d`;
    const link = linkTo(href);
    assert.equal(link.href, href);
    assert.equal(await isLeftToBrowserOnHoverAndClick(link), true);
    assert.deepEqual(requests, []);
  });

  void it("still sends a link of this site through the router", async () => {
    const link = linkTo("/orders/2");
    assert.equal(await isLeftToBrowserOnHoverAndClick(link), false);
    assert.ok(
      requests.includes(`GET ${SITE.origin}/orders/2`),
      requests.join(),
    );
  });
});

void describe("A programmatic navigation to another site", () => {
  for (const [form, href] of OFF_SITE)
    void it(`hands ${form} to the browser, with no router request`, async () => {
      await routerOf().push(href);
      await settle();
      assert.deepEqual(departures, [`assign ${href}`]);
      assert.deepEqual(offSiteRequests(), []);
    });

  void it("replaces the history entry when asked to", async () => {
    await routerOf().replace("https://other.test/g");
    assert.deepEqual(departures, ["replace https://other.test/g"]);
  });

  void it("never follows a script URL", async () => {
    await routerOf().push("javascript:alert(1)");
    await settle();
    assert.deepEqual(departures, []);
    assert.deepEqual(requests, []);
  });

  void it("keeps a path that starts with // on this site", async () => {
    void routerOf().push({ path: "/.//other.test/h" });
    await settle();
    assert.deepEqual(departures, []);
    assert.deepEqual(offSiteRequests(), []);
    assert.ok(
      requests.includes(`GET ${SITE.origin}//other.test/h`),
      requests.join(),
    );
  });

  void it("settles when a visit is cancelled before it starts", async () => {
    const pending = delay(1_000, "pending", { ref: false });
    const navigation = routerOf();
    const refused = navigation.push("/refused", { onBefore: () => false });
    assert.equal(await Promise.race([refused, pending]), undefined);
    const stopListening = router.on("before", () => false);
    const prevented = navigation.push("/prevented");
    assert.equal(await Promise.race([prevented, pending]), undefined);
    stopListening();
    assert.deepEqual(requests, []);
  });

  void it("still navigates through the router on this site", async () => {
    void routerOf().push("/orders/3");
    await settle();
    assert.deepEqual(departures, []);
    assert.ok(
      requests.includes(`GET ${SITE.origin}/orders/3`),
      requests.join(),
    );
  });
});

void describe("The router, called directly", () => {
  for (const [form, href] of OFF_SITE)
    void it(`sends no request for ${form}`, async () => {
      router.prefetch(href);
      router.visit(href);
      await settle();
      assert.deepEqual(requests, []);
    });

  void it("still visits and prefetches this site", async () => {
    router.prefetch("/orders/4");
    await settle();
    router.visit("/orders/5");
    await settle();
    assert.deepEqual(requests, [
      `GET ${SITE.origin}/orders/4`,
      `GET ${SITE.origin}/orders/5`,
    ]);
  });
});
