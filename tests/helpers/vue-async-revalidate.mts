import assert from "node:assert/strict";
import { renderToString } from "@vue/server-renderer";
import { type Component, createSSRApp, defineComponent, h, ref } from "vue";
import * as runtimeModule from "../../templates/vue/frontend-module.ts";
import { type Runtime, sleep } from "../fixtures/vue-async-data.mts";

const { createDmsFrontendRuntime, provideDmsFrontendRuntime, useDmsAsyncData } =
  runtimeModule;

/** Waits until `reached` holds, however slow the machine, and fails after 1 s. */
export async function until(reached: () => boolean, message: () => string) {
  const deadline = Date.now() + 1_000;
  while (!reached()) {
    assert.ok(Date.now() < deadline, message());
    await sleep(5);
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function serverRender(
  root: Component,
  prepare?: (runtime: Runtime) => void,
) {
  const runtime = createDmsFrontendRuntime(undefined, {}, true);
  prepare?.(runtime);
  const app = createSSRApp(root);
  provideDmsFrontendRuntime(app, runtime);
  return { runtime, render: () => renderToString(app) };
}

/** A component showing `key`, which a ref mounts and unmounts. */
export function toggled(key: string, handler: () => Promise<string>) {
  const visible = ref(true);
  const shown: string[] = [];
  const Consumer = defineComponent({
    setup() {
      const { data, status } = useDmsAsyncData(key, handler);
      return () => {
        shown.push(`${status.value}:${String(data.value)}`);
        return h("p");
      };
    },
  });
  return {
    visible,
    shown,
    root: { render: () => (visible.value ? h(Consumer) : null) },
  };
}
