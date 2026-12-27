import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToString } from "@vue/server-renderer";
import {
  type Component,
  createRenderer,
  createSSRApp,
  defineComponent,
  h,
  nextTick,
  ref,
} from "vue";
import * as runtimeModule from "../templates/vue/frontend-module.ts";

const {
  createDmsFrontendRuntime,
  provideDmsFrontendRuntime,
  useDmsAsyncData,
  useDmsFetch,
  useDmsPagedData,
  dmsRequestKey,
} = runtimeModule;

type Runtime = ReturnType<typeof createDmsFrontendRuntime>;

const settle = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `reached` holds, however slow the machine, and fails after 1 s. */
async function until(reached: () => boolean, message: () => string) {
  const deadline = Date.now() + 1_000;
  while (!reached()) {
    assert.ok(Date.now() < deadline, message());
    await sleep(5);
  }
}

function clientApp(runtime: Runtime = createDmsFrontendRuntime()) {
  const app = createSSRApp({ render: () => null });
  provideDmsFrontendRuntime(app, runtime);
  return { app, runtime };
}

function mountRuntime(runtime: Runtime, root: Component) {
  interface Node {
    parent: Node | null;
    children: Node[];
  }
  const node = (): Node => ({ parent: null, children: [] });
  const renderer = createRenderer<Node, Node>({
    createElement: node,
    createText: node,
    createComment: node,
    setText() {},
    setElementText() {},
    patchProp() {},
    parentNode: (child) => child.parent,
    nextSibling: () => null,
    insert(child, parent) {
      child.parent = parent;
      parent.children.push(child);
    },
    remove(child) {
      if (!child.parent) return;
      child.parent.children = child.parent.children.filter(
        (other) => other !== child,
      );
    },
  });
  const app = renderer.createApp(root);
  provideDmsFrontendRuntime(app, runtime);
  app.mount(node());
  return app;
}

function recordingApp() {
  const requests: string[] = [];
  const { app } = clientApp(
    createDmsFrontendRuntime(async (url: string) => {
      requests.push(url);
      return url;
    }),
  );
  return { app, requests };
}

interface Page {
  items: string[];
  next: number | null;
}

/** A list of `total` items served `size` at a time, recording each cursor read. */
function pagedBackend(total: number, size: number, prefix = "item") {
  const reads: Array<number | undefined> = [];
  const handler = async ({ cursor }: { cursor: number | undefined }) => {
    reads.push(cursor);
    const start = cursor ?? 0;
    const end = Math.min(total, start + size);
    const items = Array.from(
      { length: end - start },
      (_, index) => `${prefix}${start + index}`,
    );
    return { items, next: end < total ? end : null } satisfies Page;
  };
  return { reads, handler };
}

const pagedOptions = { nextCursor: (page: Page) => page.next };

function registerPagedRevalidationTests(): void {
  void it("drops a page a revalidation overtook", async () => {
    const { app } = clientApp();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const list = await app.runWithContext(() =>
      useDmsPagedData<Page, number>(
        "overtaken",
        async ({ cursor }) => {
          if (cursor === 2) await gate;
          return { items: [`at${cursor ?? 0}`], next: 2 };
        },
        pagedOptions,
      ),
    );
    const more = list.loadMore();
    await settle();
    await list.refresh();
    release();
    await more;
    assert.deepEqual(
      list.pages.value.map((page) => page.items[0]),
      ["at0"],
    );
  });

  void it("keeps the pages loaded and reports a failure of loadMore", async () => {
    const { app } = clientApp();
    const failure = new Error("offline");
    const list = await app.runWithContext(() =>
      useDmsPagedData<Page, number>(
        "failing",
        async ({ cursor }) => {
          if (cursor !== undefined) throw failure;
          return { items: ["first"], next: 1 };
        },
        pagedOptions,
      ),
    );
    await list.loadMore();
    assert.equal(list.error.value, failure);
    assert.equal(list.pages.value.length, 1);
    assert.equal(list.hasMore.value, true);
  });

  void it("starts a new key from its first page", async () => {
    const { app } = clientApp();
    const folder = ref("a");
    const backend = pagedBackend(4, 1);
    const list = app.runWithContext(() =>
      useDmsPagedData<Page, number>(
        () => `folder:${folder.value}`,
        backend.handler,
        pagedOptions,
      ),
    );
    await list;
    await list.loadMore();
    assert.equal(list.pages.value.length, 2);
    backend.reads.length = 0;

    folder.value = "b";
    await settle();
    await sleep(5);
    assert.deepEqual(backend.reads, [undefined]);
    assert.equal(list.pages.value.length, 1);
    assert.equal(list.key.value, "folder:b");
  });
}

void describe("Paged async data", () => {
  void it("appends each page under one key until there is no next one", async () => {
    const { app, runtime } = clientApp();
    const backend = pagedBackend(5, 2);
    const list = await app.runWithContext(() =>
      useDmsPagedData<Page, number>("files", backend.handler, pagedOptions),
    );
    assert.deepEqual(
      list.pages.value.flatMap((page) => page.items),
      ["item0", "item1"],
    );
    assert.equal(list.hasMore.value, true);

    const loading = list.loadMore();
    assert.equal(list.loadingMore.value, true);
    await loading;
    await list.loadMore();
    assert.deepEqual(
      list.pages.value.flatMap((page) => page.items),
      ["item0", "item1", "item2", "item3", "item4"],
    );
    assert.equal(list.hasMore.value, false);
    assert.equal(list.loadingMore.value, false);
    await list.loadMore();
    assert.deepEqual(backend.reads, [undefined, 2, 4], "no read past the end");
    assert.deepEqual([...runtime.asyncData.keys()], ["files"]);
    assert.equal(runtime.asyncData.get("files")?.data.value, list.data.value);
  });

  void it("reads every page loaded again on a revalidation, and replaces them at once", async () => {
    const { app } = clientApp();
    const backend = pagedBackend(6, 2);
    const list = await app.runWithContext(() =>
      useDmsPagedData<Page, number>("changes", backend.handler, pagedOptions),
    );
    await list.loadMore();
    backend.reads.length = 0;
    const shown = list.data.value;

    const refreshing = list.refresh();
    assert.equal(list.data.value, shown, "the pages stay until all are read");
    await refreshing;
    assert.deepEqual(backend.reads, [undefined, 2]);
    assert.equal(list.pages.value.length, 2);
    assert.notEqual(list.data.value, shown);
  });

  registerPagedRevalidationTests();

  void it("renders the first page on a server, and the browser takes it over", async () => {
    const backend = pagedBackend(3, 2);
    let browserList!: ReturnType<typeof useDmsPagedData<Page, number>>;
    const List = defineComponent({
      setup() {
        const list = useDmsPagedData<Page, number>(
          "media",
          backend.handler,
          pagedOptions,
        );
        browserList = list;
        return () =>
          h("p", list.pages.value.flatMap((page) => page.items).join(","));
      },
    });
    const server = createDmsFrontendRuntime(undefined, {}, true);
    const ssr = createSSRApp(List);
    provideDmsFrontendRuntime(ssr, server);
    assert.equal(await renderToString(ssr), "<p>item0,item1</p>");
    const payload = runtimeModule.serializeDmsPayload(server);
    assert.deepEqual(payload.data, {
      media: { pages: [{ items: ["item0", "item1"], next: 2 }], next: 2 },
    });
    backend.reads.length = 0;

    const browser = createDmsFrontendRuntime();
    runtimeModule.restoreDmsPayload(browser, payload);
    const app = mountRuntime(browser, List);
    await settle();
    assert.deepEqual(backend.reads, [], "hydration reads nothing again");
    assert.equal(browserList.hasMore.value, true);
    await browserList.loadMore();
    assert.deepEqual(backend.reads, [2]);
    assert.equal(browserList.hasMore.value, false);
    app.unmount();
  });
});

void describe("Paged async data over its life", () => {
  void it("reads every page loaded again when its component returns", async () => {
    const backend = pagedBackend(8, 2);
    const visible = ref(true);
    let list!: ReturnType<typeof useDmsPagedData<Page, number>>;
    const List = defineComponent({
      setup() {
        list = useDmsPagedData("returning", backend.handler, pagedOptions);
        return () => h("p");
      },
    });
    const app = mountRuntime(createDmsFrontendRuntime(), {
      render: () => (visible.value ? h(List) : null),
    });
    await settle();
    await list.loadMore();
    await list.loadMore();
    visible.value = false;
    await nextTick();
    backend.reads.length = 0;

    visible.value = true;
    await nextTick();
    assert.equal(list.pages.value.length, 3);
    await settle();
    assert.deepEqual(backend.reads, [undefined, 2, 4]);
    assert.equal(list.pages.value.length, 3);
    app.unmount();
  });

  void it("clears the failure of loadMore once a retry succeeds", async () => {
    const { app } = clientApp();
    let offline = true;
    const list = await app.runWithContext(() =>
      useDmsPagedData<Page, number>(
        "retried",
        async ({ cursor }) => {
          if (cursor === 1 && offline) throw new Error("offline");
          return { items: [`at${cursor ?? 0}`], next: (cursor ?? 0) + 1 };
        },
        pagedOptions,
      ),
    );
    await list.loadMore();
    offline = false;
    await list.loadMore();
    assert.equal(list.pages.value.length, 2);
    assert.equal(list.error.value, null);
  });

  void it("loads a key that does not load itself from its first page", async () => {
    const { app } = clientApp();
    const folder = ref("a");
    const list = await app.runWithContext(() =>
      useDmsPagedData<Page, number>(
        () => folder.value,
        async ({ cursor }) => ({
          items: [`${folder.value}${cursor ?? 0}`],
          next: (cursor ?? 0) + 1,
        }),
        { ...pagedOptions, watch: false },
      ),
    );
    folder.value = "b";
    await list.loadMore();
    assert.deepEqual(
      list.pages.value.flatMap((page) => page.items),
      ["b0"],
    );
  });

  void it("reads no page for a component that left while loadMore waited", async () => {
    const backend = pagedBackend(8, 2);
    const visible = ref(true);
    let list!: ReturnType<typeof useDmsPagedData<Page, number>>;
    const List = defineComponent({
      setup() {
        list = useDmsPagedData("leaving", backend.handler, pagedOptions);
        return () => h("p");
      },
    });
    const app = mountRuntime(createDmsFrontendRuntime(), {
      render: () => (visible.value ? h(List) : null),
    });
    await settle();
    void list.refresh();
    void list.loadMore();
    backend.reads.length = 0;
    visible.value = false;
    await settle();
    assert.deepEqual(backend.reads, []);
    app.unmount();
  });
});

void describe("Polling", () => {
  void it("follows a reactive interval, and stops at 0 or null", async (context) => {
    const interval = ref<number | null>(10);
    let calls = 0;
    const Poller = defineComponent({
      setup() {
        void useDmsAsyncData("reactive-poll", async () => ++calls, {
          refreshInterval: interval,
        });
        return () => h("p");
      },
    });
    const app = mountRuntime(createDmsFrontendRuntime(), Poller);
    context.after(() => app.unmount());
    await until(
      () => calls >= 3,
      () => `read ${calls} times`,
    );
    interval.value = 0;
    await nextTick();
    const stopped = calls;
    await sleep(30);
    assert.equal(calls, stopped, "no read at 0");
    interval.value = null;
    await nextTick();
    await sleep(20);
    assert.equal(calls, stopped, "no read at null");
    interval.value = 10;
    await nextTick();
    await until(
      () => calls > stopped,
      () => "polls again",
    );
  });

  void it("polls a call made outside any component or scope, for the application's life", async (context) => {
    const { app, runtime } = clientApp();
    context.after(() => runtime.scope.stop());
    let calls = 0;
    await sleep(0);
    const status = app.runWithContext(() =>
      useDmsAsyncData("sidecar-status", async () => ++calls, {
        refreshInterval: 10,
      }),
    );
    await status;
    await until(
      () => calls >= 3,
      () => `read ${calls} times`,
    );
    runtime.scope.stop();
    const stopped = calls;
    await sleep(30);
    assert.equal(calls, stopped, "the application's scope ends the polling");
  });

  void it("stops a getter interval over reactive state outside a component", async (context) => {
    const { app, runtime } = clientApp();
    context.after(() => runtime.scope.stop());
    const installed = ref(false);
    let calls = 0;
    const check = app.runWithContext(() =>
      useDmsAsyncData("install-check", async () => ++calls, {
        refreshInterval: () => (installed.value ? 0 : 10),
      }),
    );
    await check;
    await until(
      () => calls >= 2,
      () => `read ${calls} times`,
    );
    installed.value = true;
    await nextTick();
    const stopped = calls;
    await sleep(30);
    assert.equal(calls, stopped);
  });
});

void describe("useDmsFetch keys", () => {
  void it("follows a reactive key, and requests nothing while it is null", async () => {
    const requests: string[] = [];
    const runtime = createDmsFrontendRuntime(async (url: string) => {
      requests.push(url);
      return url;
    });
    const { app } = clientApp(runtime);
    const id = ref<string | null>(null);
    const result = app.runWithContext(() =>
      useDmsFetch<string>(() => `/api/items/${id.value ?? "none"}`, {
        key: () => (id.value ? `item:${id.value}` : null),
        transform: (value, { key }) => `${String(value)}@${key}`,
      }),
    );
    await settle();
    assert.deepEqual(requests, []);
    id.value = "7";
    await settle();
    await sleep(5);
    assert.deepEqual(requests, ["/api/items/7"]);
    assert.equal(result.key.value, "item:7");
    assert.equal(result.data.value, "/api/items/7@item:7");
  });

  void it("requests each body a key cannot hold, once there is something to request", async () => {
    const { app, requests } = recordingApp();
    const url = ref<string | null>(null);
    const body = ref<FormData | null>(new FormData());
    void app.runWithContext(() => useDmsFetch(url, { method: "POST", body }));
    await settle();
    assert.deepEqual(requests, []);
    url.value = "/api/upload";
    await settle();
    assert.deepEqual(requests, ["/api/upload"]);
    body.value = new FormData();
    await settle();
    url.value = "/api/import";
    await settle();
    assert.deepEqual(requests, ["/api/upload", "/api/upload", "/api/import"]);
  });

  void it("requests nothing once the URL of a FormData is null", async () => {
    const { app, requests } = recordingApp();
    const url = ref<string | null>("/api/upload");
    const query = ref({ page: 1 });
    void app.runWithContext(() =>
      useDmsFetch(url, { method: "POST", body: new FormData(), query }),
    );
    await settle();
    url.value = null;
    await settle();
    assert.deepEqual(requests, ["/api/upload"]);
    url.value = "/api/upload";
    await settle();
    query.value.page = 2;
    await settle();
    assert.equal(requests.length, 3);
  });

  void it("requests a named key again when its query changes in place", async () => {
    const { app, requests } = recordingApp();
    const query = ref({ page: 1 });
    void app.runWithContext(() =>
      useDmsFetch("/api/orders", { key: "orders", query }),
    );
    await settle();
    query.value.page = 2;
    await settle();
    assert.equal(requests.length, 2);
  });

  void it("gives tests and refreshDmsData the key of a request", async () => {
    const runtime = createDmsFrontendRuntime(async () => "ok");
    const { app } = clientApp(runtime);
    const result = await app.runWithContext(() =>
      useDmsFetch("/api/orders", { query: { page: 2, sort: "date" } }),
    );
    const key = dmsRequestKey("/api/orders", {
      query: { sort: "date", page: 2 },
    });
    assert.equal(result.key.value, key);
    assert.match(key ?? "", /^\$dmsfetch:[0-9a-z]{14}$/);
    assert.deepEqual([...runtime.asyncData.keys()], [key]);
    assert.notEqual(dmsRequestKey("/api/orders", { method: "POST" }), key);
    assert.equal(
      dmsRequestKey("/api/orders", { body: new FormData() }),
      undefined,
    );
  });
});
