import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type Component, defineAsyncComponent, defineComponent } from "vue";
import {
  createDmsFrontendRuntime,
  lacksDmsErrorPage,
  setupFrontendModules,
} from "../templates/vue/frontend-module.ts";
import {
  isFailedChunk,
  recordFailedChunks,
} from "../templates/vue/frontend-runtime/failed-chunks.ts";
import { failPage } from "../templates/vue/frontend-runtime/ui.ts";
import {
  type DmsNetworkErrorToast,
  networkErrorMessage,
  showNetworkErrors,
} from "../templates/vue/network-error.ts";

/**
 * What Inertia dispatches when a visit never got a response: a cancelable
 * event whose default is to reject the visit, an uncaught error in the page.
 */
function failVisit(): CustomEvent {
  const event = new CustomEvent("inertia:networkError", {
    cancelable: true,
    detail: { error: new Error("Network error") },
  });
  document.dispatchEvent(event);
  return event;
}

function translator(locale: string, messages: Record<string, string> = {}) {
  const known = new Map(Object.entries(messages));
  return {
    locale: { value: locale },
    t: (key: string) => known.get(key) ?? key,
    te: (key: string) => known.has(key),
  };
}

void describe("network error feedback", () => {
  let removeListener: (() => void) | undefined;

  beforeEach(() => {
    Reflect.set(globalThis, "window", globalThis);
    Reflect.set(globalThis, "document", new EventTarget());
  });

  afterEach(() => {
    removeListener?.();
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  });

  void it("shows a toast and keeps the failed visit from rejecting", () => {
    const toasts: DmsNetworkErrorToast[] = [];
    removeListener = showNetworkErrors(
      (toast) => toasts.push(toast),
      translator("en-GB"),
    );
    const event = failVisit();
    assert.equal(
      event.defaultPrevented,
      true,
      "Inertia rejects the visit unless the event is canceled",
    );
    assert.deepEqual(toasts, [
      {
        id: "dms-network-error",
        title: "Connection lost",
        description:
          "The server could not be reached. Check your connection and try again.",
        color: "error",
      },
    ]);
    failVisit();
    assert.equal(
      new Set(toasts.map((toast) => toast.id)).size,
      1,
      "repeated failures update one toast instead of stacking",
    );
  });

  void it("speaks the visitor's language, preferring the modules' wording", () => {
    const toasts: DmsNetworkErrorToast[] = [];
    removeListener = showNetworkErrors(
      (toast) => toasts.push(toast),
      translator("fr-FR", { "error.network.title": "Hors ligne" }),
    );
    failVisit();
    assert.equal(toasts[0].title, "Hors ligne");
    assert.equal(
      toasts[0].description,
      "Le serveur est injoignable. Vérifiez votre connexion et réessayez.",
    );
  });

  void it("falls back to English for a language the renderer does not ship", () => {
    const toasts: DmsNetworkErrorToast[] = [];
    removeListener = showNetworkErrors(
      (toast) => toasts.push(toast),
      translator("de"),
    );
    failVisit();
    assert.equal(toasts[0].title, "Connection lost");
  });
});

void describe("a file of the build that could not be loaded", () => {
  function failChunk(): Error {
    const payload = new TypeError(
      "Failed to fetch dynamically imported module",
    );
    const window = new EventTarget();
    Reflect.set(globalThis, "window", window);
    try {
      recordFailedChunks();
    } finally {
      Reflect.deleteProperty(globalThis, "window");
    }
    window.dispatchEvent(
      Object.assign(new Event("vite:preloadError"), { payload }),
    );
    return payload;
  }

  async function registerErrorPage(component: Component): Promise<void> {
    await setupFrontendModules([
      {
        options: { public: {} },
        module: { setup: (sdk) => sdk.registerErrorPage(component) },
      },
    ]);
  }

  afterEach(() => setupFrontendModules([]));

  void it("replaces an earlier failure whose error page may be the file that failed", async () => {
    await registerErrorPage(defineAsyncComponent(() => Promise.reject()));
    const runtime = createDmsFrontendRuntime();
    failPage(runtime, new Error("the page's data could not be read"));
    const chunk = failChunk();
    failPage(runtime, chunk);
    assert.equal(runtime.currentError.value, chunk);
    assert.equal(lacksDmsErrorPage(chunk), true);
    failPage(runtime, new Error("later"));
    assert.equal(runtime.currentError.value, chunk);
  });

  void it("is left to an error page that came with the application", async () => {
    await registerErrorPage(defineComponent({ render: () => null }));
    const runtime = createDmsFrontendRuntime();
    const earlier = new Error("the page's data could not be read");
    failPage(runtime, earlier);
    const chunk = failChunk();
    failPage(runtime, chunk);
    assert.equal(runtime.currentError.value, earlier);
    assert.equal(lacksDmsErrorPage(chunk), false);
  });

  void it("is told apart from an error of the same type and message", () => {
    const chunk = failChunk();
    assert.equal(isFailedChunk(chunk), true);
    assert.equal(isFailedChunk(new TypeError(chunk.message)), false);
  });

  void it("is explained in the visitor's language, preferring the modules' wording", () => {
    const french = translator("fr-FR", { "error.network.retry": "Recharger" });
    assert.equal(
      networkErrorMessage(french, "pageTitle"),
      "Cette page n'a pas pu être chargée",
    );
    assert.equal(networkErrorMessage(french, "retry"), "Recharger");
  });
});
