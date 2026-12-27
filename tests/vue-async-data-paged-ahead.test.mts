import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSSRApp } from "vue";
import * as runtimeModule from "../templates/vue/frontend-module.ts";

const { createDmsFrontendRuntime, provideDmsFrontendRuntime, useDmsPagedData } =
  runtimeModule;

const settle = () => new Promise((resolve) => setImmediate(resolve));

interface KeysetPage {
  items: number[];
  next: { after: number } | null;
}

/**
 * Rows numbered from `top`, served `size` after the cursor's row, 5 ms a
 * read, a read rejecting once aborted. It records each read, whether an
 * abort cut it short, and how many run at once.
 */
function keysetBackend(total: number, size: number) {
  const state = { top: 0, total, failAt: Number.NaN, running: 0, most: 0 };
  const reads: Array<{ cursor?: { after: number }; cut: boolean }> = [];
  const handler = async ({
    cursor,
    signal,
  }: {
    cursor: { after: number } | undefined;
    signal: AbortSignal;
  }): Promise<KeysetPage> => {
    const read = { cursor, cut: false };
    reads.push(read);
    state.most = Math.max(state.most, ++state.running);
    try {
      await new Promise<void>((resolve, reject) => {
        const cut = () => {
          clearTimeout(timer);
          read.cut = true;
          reject(new Error("aborted"));
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", cut);
          resolve();
        }, 5);
        signal.addEventListener("abort", cut);
      });
      const start = cursor ? cursor.after + 1 : state.top;
      if (start === state.failAt) throw new Error(`failed at ${start}`);
      const end = Math.min(state.total, start + size);
      const items = Array.from({ length: end - start }, (_, i) => start + i);
      return { items, next: end < state.total ? { after: end - 1 } : null };
    } finally {
      state.running--;
    }
  };
  const nextCursor = (page: KeysetPage) =>
    page.next && { after: page.next.after };
  return { state, reads, handler, nextCursor };
}

/** A keyset list of 24 rows, 2 a page, with its first 6 pages loaded. */
async function loadedKeysetList(key: string) {
  const app = createSSRApp({ render: () => null });
  provideDmsFrontendRuntime(app, createDmsFrontendRuntime());
  const backend = keysetBackend(24, 2);
  const list = await app.runWithContext(() =>
    useDmsPagedData<KeysetPage, { after: number }>(key, backend.handler, {
      nextCursor: backend.nextCursor,
    }),
  );
  while (list.pages.value.length < 6) await list.loadMore();
  backend.reads.length = 0;
  backend.state.most = 0;
  return { list, backend };
}

const rows = (pages: KeysetPage[]) => pages.flatMap((page) => page.items);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);

void describe("Paged async data read again 4 pages at once", () => {
  void it("reads the loaded pages again 4 at once, keeping a page whose rebuilt object cursor is equal", async () => {
    const { list, backend } = await loadedKeysetList("ahead-unchanged");
    await list.refresh();
    assert.equal(backend.state.most, 4);
    assert.equal(backend.reads.length, 6, "each page read once");
    assert.deepEqual(rows(list.pages.value), range(0, 12));
    assert.deepEqual(list.data.value?.next, { after: 11 });
  });

  void it("aborts the reads ahead once a cursor moves, and keeps none of their pages", async (context) => {
    let unhandled = 0;
    const record = () => unhandled++;
    process.on("unhandledRejection", record);
    context.after(() => process.off("unhandledRejection", record));
    const { list, backend } = await loadedKeysetList("ahead-moved");
    backend.state.top = -3;
    await list.refresh();
    await settle();
    assert.equal(list.error.value, null);
    assert.deepEqual(rows(list.pages.value), range(-3, 9));
    assert.deepEqual(list.data.value?.next, { after: 8 });
    const stale = backend.reads.filter((read) => read.cut);
    assert.ok(stale.length > 0, "a read ahead with a moved cursor is aborted");
    assert.equal(backend.state.running, 0);
    assert.equal(unhandled, 0);
  });

  void it("stops a list that got shorter, and aborts the reads ahead past its end", async () => {
    const { list, backend } = await loadedKeysetList("ahead-shorter");
    backend.state.total = 5;
    await list.refresh();
    assert.deepEqual(rows(list.pages.value), range(0, 5));
    assert.equal(list.data.value?.next, null);
    assert.equal(list.hasMore.value, false);
    assert.ok(backend.reads.some((read) => read.cut));
  });

  void it("rejects with the failure of a page kept, and aborts the reads ahead", async () => {
    const { list, backend } = await loadedKeysetList("ahead-failing");
    const shown = list.data.value;
    backend.state.failAt = 4;
    await list.refresh();
    assert.ok(list.error.value instanceof Error);
    assert.equal(list.error.value.message, "failed at 4");
    assert.equal(list.data.value, shown, "the pages loaded stay");
    assert.ok(backend.reads.some((read) => read.cut));
    assert.equal(backend.state.running, 0);
  });

  void it("aborts every read of a revalidation that a newer one replaces", async () => {
    const { list, backend } = await loadedKeysetList("ahead-replaced");
    void list.refresh();
    await settle();
    const first = [...backend.reads];
    assert.equal(first.length, 4);
    await list.refresh();
    assert.ok(first.every((read) => read.cut));
    assert.deepEqual(rows(list.pages.value), range(0, 12));
  });
});
