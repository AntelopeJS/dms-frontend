import { renderToString } from "@vue/server-renderer";
import { type Component, createSSRApp } from "vue";
import * as runtimeModule from "../../templates/vue/frontend-module.ts";
import { headlessRenderer } from "../helpers/headless-renderer";

const { createDmsFrontendRuntime, provideDmsFrontendRuntime } = runtimeModule;

export type Runtime = ReturnType<typeof createDmsFrontendRuntime>;

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
export const settle = () => new Promise((resolve) => setImmediate(resolve));

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function serverRender(root: Component) {
  const runtime = createDmsFrontendRuntime(undefined, {}, true);
  const app = createSSRApp(root);
  provideDmsFrontendRuntime(app, runtime);
  return { runtime, render: () => renderToString(app) };
}

export function clientApp(runtime: Runtime = createDmsFrontendRuntime()) {
  const app = createSSRApp({ render: () => null });
  provideDmsFrontendRuntime(app, runtime);
  return { app, runtime };
}

/** Mounts components without a DOM, the way the browser runtime runs them. */
export function mountRuntime(runtime: Runtime, root: Component) {
  const app = headlessRenderer().createApp(root);
  provideDmsFrontendRuntime(app, runtime);
  app.mount({ parent: null, children: [] });
  return app;
}
