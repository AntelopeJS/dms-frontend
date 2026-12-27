import {
  computed,
  getCurrentScope,
  type MaybeRefOrGetter,
  onScopeDispose,
  type Ref,
  readonly,
  ref,
  watch,
} from "vue";
import {
  type DmsAsyncData,
  type DmsAsyncDataContext,
  type DmsAsyncDataKey,
  type UseAsyncDataOptions,
} from "./types";
import { useDmsAsyncData } from "./async-data";
import { useDmsData } from "./data-access";

/** What a paged read keeps under its key: the pages loaded, in order. */
export interface DmsPagedDataValue<TPage, TCursor> {
  pages: TPage[];
  /** The cursor of the page after the last one; `null` once there is none. */
  next: TCursor | null;
}
/** What a paged read's handler receives. */
export interface DmsPagedDataContext<TCursor> extends DmsAsyncDataContext {
  /** The page to read: `initialCursor` for the first one. */
  cursor: TCursor | undefined;
  /** Its position, from `0`. */
  index: number;
}
export type DmsPagedDataHandler<TPage, TCursor> = (
  context: DmsPagedDataContext<TCursor>,
) => Promise<TPage>;
export interface UseDmsPagedDataOptions<TPage, TCursor> extends Omit<
  UseAsyncDataOptions<DmsPagedDataValue<TPage, TCursor>>,
  "default" | "transform" | "pick"
> {
  /** The cursor of the page after `page`, or `null` (or `undefined`) for none. */
  nextCursor: (page: TPage, pages: TPage[]) => TCursor | null | undefined;
  /** The first page's cursor; none by default. */
  initialCursor?: TCursor;
}
export interface DmsPagedData<TPage, TCursor> extends DmsAsyncData<
  DmsPagedDataValue<TPage, TCursor>
> {
  /** The pages loaded so far, in order; none before the first answer. */
  pages: Readonly<Ref<TPage[]>>;
  /** Whether `loadMore()` has a page to read. */
  hasMore: Readonly<Ref<boolean>>;
  /** `true` while `loadMore()` reads its page. */
  loadingMore: Readonly<Ref<boolean>>;
  /**
   * Reads the next page and appends it under the same key. It waits for a
   * read in flight first, does nothing once there is no next page, and puts
   * a failure in `error`, keeping the pages loaded.
   */
  loadMore(): Promise<void>;
}
export type DmsPagedDataResult<TPage, TCursor> = DmsPagedData<TPage, TCursor> &
  Promise<DmsPagedData<TPage, TCursor>>;

type PagedValue<TPage, TCursor> = DmsPagedDataValue<TPage, TCursor>;

/** How many pages a revalidation reads at once. */
const PAGES_AT_ONCE = 4;

/**
 * Whether two cursors read the same page: the same value, or arrays and
 * plain objects with the same data properties, holding the same cursors.
 * Any other object is the same only as itself.
 */
function sameCursor<T>(left: T, right: T): boolean {
  if (Object.is(left, right)) return true;
  if (!isPlainData(left) || !isPlainData(right)) return false;
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right))
    return false;
  const keys = Reflect.ownKeys(left);
  return (
    keys.length === Reflect.ownKeys(right).length &&
    keys.every((key) => {
      const own = Object.getOwnPropertyDescriptor(left, key);
      const other = Object.getOwnPropertyDescriptor(right, key);
      return (
        own !== undefined &&
        other !== undefined &&
        "value" in own &&
        "value" in other &&
        sameCursor(own.value, other.value)
      );
    })
  );
}

function isPlainData<T>(value: T): value is T & object {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    prototype === Object.prototype ||
    prototype === Array.prototype ||
    prototype === null
  );
}

/** The cursors `pages` were read with, as far as `nextCursor` gives them. */
function loadedCursors<TPage, TCursor>(
  options: UseDmsPagedDataOptions<TPage, TCursor>,
  pages: TPage[],
): (TCursor | undefined)[] {
  const cursors = [options.initialCursor];
  for (let index = 1; index < pages.length; index++) {
    let cursor: TCursor | null | undefined;
    try {
      cursor = options.nextCursor(pages[index - 1], pages.slice(0, index));
    } catch {
      break;
    }
    if (cursor == null) break;
    cursors.push(cursor);
  }
  return cursors;
}

/**
 * Reads `count` pages from the first, as long as each has a next one. Up to
 * `PAGES_AT_ONCE` of them are read at once, each ahead with its cursor in
 * `loaded`, and a page read ahead is kept only when the page before it gives
 * the same cursor; from the first one that gives another, the reads ahead
 * are aborted and the rest is read one after the other.
 */
async function readPages<TPage, TCursor>(
  handler: DmsPagedDataHandler<TPage, TCursor>,
  options: UseDmsPagedDataOptions<TPage, TCursor>,
  loaded: (TCursor | undefined)[],
  count: number,
  signal: AbortSignal,
): Promise<PagedValue<TPage, TCursor>> {
  const ahead = new AbortController();
  const stopAhead = () => ahead.abort();
  if (signal.aborted) stopAhead();
  signal.addEventListener("abort", stopAhead, { signal: ahead.signal });
  const reads: Array<Promise<TPage> | undefined> = [];
  const pages: TPage[] = [];
  let cursor: TCursor | undefined = options.initialCursor;
  try {
    for (let index = 0; index < count; index++) {
      const read = reads[index] ?? handler({ cursor, index, signal });
      const end = Math.min(loaded.length, count, index + PAGES_AT_ONCE);
      for (
        let at = Math.max(reads.length, index + 1);
        at < end && !ahead.signal.aborted;
        at++
      ) {
        const early = handler({
          cursor: loaded[at],
          index: at,
          signal: ahead.signal,
        });
        early.catch(() => {});
        reads[at] = early;
      }
      const page = await read;
      pages.push(page);
      const next = options.nextCursor(page, pages);
      if (next == null) return { pages, next: null };
      if (!sameCursor(next, loaded[index + 1])) {
        reads.length = index + 1;
        stopAhead();
      }
      cursor = next;
    }
    return { pages, next: cursor ?? null };
  } finally {
    stopAhead();
  }
}

/** Resolves once `result` has no run in flight. */
function untilSettled<T>(result: DmsAsyncData<T>): Promise<void> {
  if (!result.pending.value) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = watch(result.pending, (pending) => {
      if (pending) return;
      stop();
      resolve();
    });
  });
}

/**
 * A list read page by page under one key: "load more", an infinite list.
 * The first page loads as `useDmsAsyncData` loads its data (a server render
 * waits for it and transfers it), and `loadMore()` appends the next one to
 * the same key, so the pages a component loaded show at once on a return to
 * it. A revalidation (a mount, `refresh()`, `refreshDmsPageData()`, the
 * polling) reads every page loaded so far again, up to 4 at once, and
 * replaces them once all are in: the handler runs for several pages at the
 * same time. Put what filters the list in the key: a new key starts again
 * from its first page.
 *
 * @param key The key, or a ref or getter for it
 * @param handler Reads one page, from the cursor it receives
 * @param options `nextCursor`, `initialCursor` and the async data options
 */
export function useDmsPagedData<TPage, TCursor = unknown>(
  key: MaybeRefOrGetter<DmsAsyncDataKey>,
  handler: DmsPagedDataHandler<TPage, TCursor>,
  options: UseDmsPagedDataOptions<TPage, TCursor>,
): DmsPagedDataResult<TPage, TCursor> {
  const {
    nextCursor: _next,
    initialCursor: _initial,
    ...asyncOptions
  } = options;
  const loaded = useDmsData<PagedValue<TPage, TCursor>>(key);
  const call = useDmsAsyncData<PagedValue<TPage, TCursor>>(
    key,
    ({ signal }) => {
      const pages = loaded.data.value?.pages ?? [];
      return readPages(
        handler,
        options,
        loadedCursors(options, pages),
        Math.max(1, pages.length),
        signal,
      );
    },
    asyncOptions,
  );
  const result: DmsPagedData<TPage, TCursor> = Object.assign(
    {},
    call,
    pagedControls(call, handler, options),
  );
  return Object.assign(
    call.then(() => result),
    result,
  );
}

function pagedControls<TPage, TCursor>(
  call: DmsAsyncData<PagedValue<TPage, TCursor>>,
  handler: DmsPagedDataHandler<TPage, TCursor>,
  options: UseDmsPagedDataOptions<TPage, TCursor>,
) {
  const loadingMore = ref(false);
  let controller: AbortController | undefined;
  const abort = () => {
    controller?.abort();
    controller = undefined;
    loadingMore.value = false;
  };
  let disposed = false;
  watch(call.key, abort);
  if (getCurrentScope())
    onScopeDispose(() => {
      disposed = true;
      abort();
    });
  const hasMore = computed(
    () => !call.placeholder.value && (call.data.value?.next ?? null) !== null,
  );
  const loadMore = async (): Promise<void> => {
    if (call.pending.value) await untilSettled(call);
    if (disposed) return;
    const before = call.placeholder.value ? null : call.data.value;
    if (!before) return call.execute();
    if (before.next === null || controller) return;
    const current = new AbortController();
    controller = current;
    loadingMore.value = true;
    try {
      const page = await handler({
        cursor: before.next,
        index: before.pages.length,
        signal: current.signal,
      });
      if (controller !== current || call.data.value !== before) return;
      const pages = [...before.pages, page];
      call.data.value = {
        pages,
        next: options.nextCursor(page, pages) ?? null,
      };
      if (call.status.value !== "error") call.error.value = null;
    } catch (reason) {
      if (controller === current) call.error.value = reason;
    } finally {
      if (controller === current) abort();
    }
  };
  return {
    pages: computed(() => call.data.value?.pages ?? []),
    hasMore,
    loadingMore: readonly(loadingMore),
    loadMore,
  };
}
