import {
  type App,
  effectScope,
  getCurrentInstance,
  hasInjectionContext,
  type InjectionKey,
  inject,
  onScopeDispose,
  reactive,
  ref,
  shallowReactive,
} from "vue";
import { mergeLayerAppConfigs } from "../layer-app-config";
import {
  type DmsFrontendRegistry,
  type DmsFrontendRuntime,
  type DmsRuntimeHooks,
} from "./module-registration";
import {
  type DmsAppContext,
  type DmsErrorData,
  type DmsPayload,
  type DmsRoute,
  type DmsServerFetch,
  type DmsRuntimeConfig,
} from "./types";

/** Creates the empty registry one setup of the frontend modules fills. */
export function createDmsFrontendRegistry(): DmsFrontendRegistry {
  return {
    components: new Map(),
    pages: new Map(),
    dynamicPages: new Map(),
    layouts: new Map(),
    appWrappers: [],
    plugins: [],
    pluginSetups: [],
    middleware: [],
    namedMiddleware: new Map(),
    parallelMiddleware: new WeakSet(),
    accessRedirects: new Map(),
    injections: new Map(),
  };
}

/**
 * Replaced, never refilled, by each setup of the modules: see
 * `setupFrontendModules`.
 */
export let registry = createDmsFrontendRegistry();
// SAFETY: The public runtime config starts empty and the layers and modules fill its keys during setup, so the empty object stands for DmsRuntimeConfig until then.
export const runtimeConfig = ref<DmsRuntimeConfig>({
  public: {},
} as DmsRuntimeConfig);
export const appConfig = ref(mergeLayerAppConfigs([]));
const DMS_RUNTIME_KEY: InjectionKey<DmsFrontendRuntime> = Symbol("dms-runtime");
type DmsRuntimeContext = DmsAppContext["runWithContext"];
export const runtimeContexts = new WeakMap<
  DmsFrontendRuntime,
  DmsRuntimeContext
>();
let serverRuntimeResolver: (() => DmsFrontendRuntime | undefined) | undefined;
let browserRuntime: DmsFrontendRuntime | undefined;

export function replaceRegistry(next: DmsFrontendRegistry): void {
  registry = next;
}

export function forgetBrowserRuntime(runtime: DmsFrontendRuntime): void {
  if (browserRuntime === runtime) browserRuntime = undefined;
}

/**
 * Creates mutable runtime state owned by one Vue application. A browser handed
 * the server's data, even none, hydrates its HTML. A server render stops the
 * runtime's scope once it has answered: whatever it still fetches then would
 * reach nobody.
 */
export function createDmsFrontendRuntime(
  serverFetch?: DmsServerFetch,
  hydratedAsyncData?: DmsPayload["data"],
  isServer = false,
  requestCookies?: string,
): DmsFrontendRuntime {
  const runtime: DmsFrontendRuntime = {
    requestCookies,
    sharedState: new Map(),
    asyncData: shallowReactive(new Map()),
    hydratedAsyncData: new Map(Object.entries(hydratedAsyncData ?? {})),
    hydratedAsyncErrors: new Map(),
    transferredState: new Set(),
    hydrating: !isServer && hydratedAsyncData !== undefined,
    serverPrefetches: new Set(),
    asyncDataRuns: new Set(),
    boundAsyncData: new Set(),
    carriedAsyncData: new Set(),
    navigations: 0,
    asyncDataClock: 0,
    runtimeHooks: new Map(),
    serverFetch,
    isServer,
    currentError: ref<(Error & DmsErrorData) | null>(null),
    route: reactive<DmsRoute>({
      fullPath: "/",
      path: "/",
      query: {},
      params: {},
      meta: {},
      matched: [],
    }),
    hasNavigationListener: false,
    pageLoading: ref(false),
    scope: effectScope(true),
  };
  runtime.scope.run(() =>
    onScopeDispose(() => {
      for (const run of runtime.asyncDataRuns) run.abort();
    }),
  );
  return runtime;
}

/** Makes a runtime available before application plugins are installed. */
export function provideDmsFrontendRuntime(
  app: App,
  runtime: DmsFrontendRuntime,
): void {
  app.provide(DMS_RUNTIME_KEY, runtime);
  runtimeContexts.set(runtime, (callback) => app.runWithContext(callback));
  if (typeof window !== "undefined") browserRuntime = runtime;
}

/** Registers the request-local runtime resolver used by the SSR entry point. */
export function setDmsServerRuntimeResolver(
  resolver: () => DmsFrontendRuntime | undefined,
): void {
  serverRuntimeResolver = resolver;
}

/**
 * The runtime of the current application, if any. During a server render it is
 * the request's own: Vue's current instance belongs to the whole process, and
 * can be another request's after an `await`.
 */
export function currentDmsRuntime(): DmsFrontendRuntime | undefined {
  const serverRuntime = serverRuntimeResolver?.();
  if (serverRuntime) return serverRuntime;
  const instance = getCurrentInstance();
  // SAFETY: The provides map is keyed by the symbol `DMS_RUNTIME_KEY`, and the runtime plugin stores only a DmsFrontendRuntime under it, so the lookup returns that runtime or undefined.
  const provided = instance?.appContext.provides[DMS_RUNTIME_KEY as symbol] as
    | DmsFrontendRuntime
    | undefined;
  if (provided) return provided;
  const contextual = hasInjectionContext()
    ? inject(DMS_RUNTIME_KEY, undefined)
    : undefined;
  if (contextual) return contextual;
  return typeof window === "undefined" ? undefined : browserRuntime;
}

/** {@link currentDmsRuntime}, which throws outside a Vue application. */
export function useDmsRuntime(): DmsFrontendRuntime {
  const runtime = currentDmsRuntime();
  if (runtime) return runtime;
  throw new Error("DMS runtime is unavailable outside a Vue application");
}

/** Returns lifecycle hooks isolated to the current application runtime. */
export function useDmsRuntimeHooks(): DmsRuntimeHooks {
  const runtime = useDmsRuntime();
  return {
    hook(name, handler) {
      const callback: typeof handler = (...args) => handler(...args);
      runtime.runtimeHooks.set(name, [
        ...(runtime.runtimeHooks.get(name) ?? []),
        callback,
      ]);
      return () =>
        runtime.runtimeHooks.set(
          name,
          (runtime.runtimeHooks.get(name) ?? []).filter(
            (entry) => entry !== callback,
          ),
        );
    },
    async callHook(name, ...args) {
      for (const callback of runtime.runtimeHooks.get(name) ?? [])
        await callback(...args);
    },
  };
}
