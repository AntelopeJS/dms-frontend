import { Link as InertiaLink } from "@inertiajs/vue3";
import {
  type App,
  camelize,
  type Component,
  type ComponentInternalInstance,
  type ComputedRef,
  defineComponent,
  getCurrentInstance,
  h,
  type InjectionKey,
  inject,
  onMounted,
  type Ref,
  ref,
  type SetupContext,
} from "vue";
import { useI18n as useVueI18n } from "vue-i18n";
import { isFailedChunk } from "../network-error";
import { type DmsFrontendRuntime } from "./module-registration";
import {
  type DmsAppContext,
  type DmsI18n,
  type DmsLinkPrefetch,
  type DmsNavigationOptions,
  type DmsPluginSetup,
} from "./types";
import { registry, useDmsRuntime } from "./state";
import { currentUrl, linkDestination, locationToUrl, visit } from "./route";

/**
 * What Vue's development build passes `errorHandler` for an error thrown by a
 * component's `setup`, sync or async (production passes a link instead; it has
 * no warnings to scope either).
 */
export const SETUP_FUNCTION_ERROR = "setup function";
/**
 * Whether a Vue warning comes from a component whose `setup` failed, or from
 * under it. Vue still renders such a component, against the setup state that
 * never came: in development, where a single-file component's template is
 * compiled apart from its setup, the template reads the missing bindings, and
 * every component it uses becomes `undefined` ("Invalid vnode type when
 * creating vnode: undefined", then "Component <Anonymous> is missing template
 * or render function" for the comment Vue renders in its place). The error
 * page replaces that output (a server renders the page again, the browser
 * swaps it), and the failure itself is already reported.
 *
 * Walks internal instances: a `<script setup>` component exposes itself, so
 * its children's `$parent` is an expose proxy, not the proxy `errorHandler`
 * received.
 */
export function withinFailedSetup(
  instance: ComponentInternalInstance | null,
  failedSetups: WeakSet<ComponentInternalInstance>,
): boolean {
  for (let current = instance; current; current = current.parent)
    if (failedSetups.has(current)) return true;
  return false;
}
/**
 * Whether `error` is a file that could not be loaded and no error page can be
 * counted on to show it: one that loads on demand is one more file to load.
 * The renderer then shows its own message (`DmsFailedLoad`).
 */
export function lacksDmsErrorPage(error: unknown): error is Error {
  const page = registry.errorPage?.component;
  return isFailedChunk(error) && (!page || "__asyncLoader" in page);
}
/**
 * Shows the error page in place of the page, keeping the first failure. A
 * file that could not be loaded replaces it when no error page can show it:
 * that file may be the page of the first failure.
 */
export function failPage(runtime: DmsFrontendRuntime, cause: unknown): void {
  if (lacksDmsErrorPage(cause)) runtime.currentError.value = cause;
  else
    runtime.currentError.value ??=
      cause instanceof Error ? cause : new Error(String(cause));
}
export function abortDmsNavigation(): false {
  return false;
}
export function useI18n(): DmsI18n {
  // SAFETY: vue-i18n's composer exposes the translation functions DmsI18n names, and the layer's i18n setup installs it.
  return useVueI18n() as DmsI18n;
}

function shouldNavigateDmsLink(event: MouseEvent): boolean {
  if (event.defaultPrevented) return false;
  const element = event.currentTarget;
  if (!(element instanceof HTMLAnchorElement)) return true;
  return !(
    event.button !== 0 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    (Boolean(element.target) && element.target !== "_self")
  );
}

/** Reads the options as a component's props: `preserve-scroll` alone is `true`. */
function dmsLinkNavigationOptions(
  attributes: SetupContext["attrs"],
): DmsNavigationOptions {
  // SAFETY: The link's attributes are the navigation options DmsNavigationOptions names, which the Link component passes along with its own.
  const options = Object.fromEntries(
    Object.entries(attributes).map(([name, value]) => [
      camelize(name),
      value === "" ? true : value,
    ]),
  ) as DmsNavigationOptions;
  return {
    async: options.async,
    component: options.component,
    data: options.data,
    except: options.except,
    headers: options.headers,
    method: options.method,
    onBefore: options.onBefore,
    onCancel: options.onCancel,
    onCancelToken: options.onCancelToken,
    onError: options.onError,
    onFinish: options.onFinish,
    onProgress: options.onProgress,
    onStart: options.onStart,
    onSuccess: options.onSuccess,
    only: options.only,
    preserveScroll: options.preserveScroll,
    preserveState: options.preserveState,
    preserveUrl: options.preserveUrl,
    queryStringArrayFormat: options.queryStringArrayFormat,
    replace: options.replace,
    viewTransition: options.viewTransition,
  };
}

function isLinkPrefetchMode(
  value: unknown,
): value is "mount" | "hover" | "click" {
  return value === "mount" || value === "hover" || value === "click";
}

function isLinkPrefetch(value: unknown): value is DmsLinkPrefetch {
  return (
    typeof value === "boolean" ||
    isLinkPrefetchMode(value) ||
    (Array.isArray(value) && value.every(isLinkPrefetchMode))
  );
}

function isClickHandler(value: unknown): value is (event: MouseEvent) => void {
  return typeof value === "function";
}

function isGetLink({ method }: SetupContext["attrs"]): boolean {
  return !method || String(method).toLowerCase() === "get";
}

function isTagName(value: unknown): value is string {
  return typeof value === "string";
}

function isComponent(value: unknown): value is Component {
  return typeof value === "function" || (typeof value === "object" && !!value);
}

interface DmsLinkElementProps {
  /** The attributes the link was written with. */
  link: SetupContext["attrs"];
  navigate: (event: MouseEvent) => void;
}

/**
 * The element Inertia's Link draws. Inertia's own handlers visit the page
 * without the DMS's middlewares: `navigate` runs before its click handler,
 * which leaves a handled click alone, and the link's own listeners replace
 * the ones that visit when the mouse button or the key goes up.
 */
const DmsLinkElement = defineComponent(
  (props: DmsLinkElementProps, { attrs, slots }: SetupContext) =>
    () => {
      const { as, onKeydown, onKeyup, onMouseup } = props.link;
      const { href, onClick, ...rest } = attrs;
      const element = {
        ...rest,
        onClick: [props.navigate, onClick].flat(),
        onKeydown,
        onKeyup,
        onMouseup,
      };
      if (isComponent(as)) return h(as, { ...element, href }, slots);
      if (isTagName(as) && as !== "a" && as !== "button")
        return h(as, element, slots);
      return as === "button" || !isGetLink(props.link)
        ? h("button", { ...element, type: "button" }, slots)
        : h("a", { ...element, href }, slots);
    },
  {
    name: "DmsLinkElement",
    inheritAttrs: false,
    props: ["link", "navigate"],
  },
);

/**
 * A link of the dashboard. A link of this site goes through the router; a
 * link to another site ({@link linkDestination}) is a plain anchor the
 * browser follows, and a link that leads nowhere has no `href`.
 */
export const DmsLink: Component = defineComponent({
  name: "DmsLink",
  inheritAttrs: false,
  props: {
    to: {
      type: [String, Object],
      required: true,
    },
  },
  setup(props, { attrs, slots }) {
    const runtime = useDmsRuntime();
    const prefetch = isLinkPrefetch(attrs.prefetch)
      ? attrs.prefetch
      : undefined;
    const onClick = (event: MouseEvent) => {
      for (const handler of [attrs.onClick].flat())
        if (isClickHandler(handler)) handler(event);
      if (!shouldNavigateDmsLink(event)) return;
      event.preventDefault();
      void visit(runtime, props.to, dmsLinkNavigationOptions(attrs));
    };
    return (): ReturnType<typeof h> => {
      const href = locationToUrl(runtime, props.to);
      const destination = linkDestination(href, currentUrl(runtime));
      if (destination !== "router")
        return h(
          "a",
          { ...attrs, href: destination === "browser" ? href : undefined },
          slots,
        );
      return h(
        InertiaLink,
        {
          ...attrs,
          href,
          as: DmsLinkElement,
          link: attrs,
          navigate: onClick,
          onClick: undefined,
          prefetch: isGetLink(attrs) && (prefetch ?? "hover"),
        },
        slots,
      );
    };
  },
});

/** How a keyboard hint prints its modifiers: macOS symbols, or PC key names. */
export type DmsKbdPlatform = "mac" | "other";
/**
 * Where Nuxt UI's key hints read the platform: called in the setup of each
 * component that prints one, it returns the platform that component renders.
 * It must read on the server the platform it renders there, and keep it while
 * its caller hydrates, so the browser's first render matches the server's.
 */
export type DmsKbdPlatformSource = () => Readonly<Ref<DmsKbdPlatform>>;

const KBD_PLATFORM_KEY: InjectionKey<DmsKbdPlatformSource> =
  Symbol("dms:kbd-platform");
const MODIFIER_KBD_KEYS: Record<
  DmsKbdPlatform,
  Record<"meta" | "ctrl" | "alt", string>
> = {
  mac: { meta: "⌘", ctrl: "⌃", alt: "⌥" },
  other: { meta: "Ctrl", ctrl: "Ctrl", alt: "Alt" },
};
const isModifierKbdKey = (value: string): value is "meta" | "ctrl" | "alt" =>
  value === "meta" || value === "ctrl" || value === "alt";

/**
 * Gives Nuxt UI's key hints (`UKbd`, the `kbds` of its menus, the dashboard
 * search button) the application's keyboard platform, so the server prints
 * `meta` as "⌘" or "Ctrl" from the first render instead of a blank the
 * browser fills in after mounting.
 */
export function provideDmsKbdPlatform(
  app: App,
  source: DmsKbdPlatformSource,
): void {
  app.provide(KBD_PLATFORM_KEY, source);
}

/** Whether a component's vnode is bound to its server node before setup: it hydrates. */
function isBoundToServerNode(
  instance: ComponentInternalInstance | null,
): boolean {
  return !!instance?.vnode.el;
}

interface NuxtUiKbd {
  macOS: ComputedRef<unknown>;
  getKbdKey: (value?: string) => string | undefined;
}

/**
 * Nuxt UI's `useKbd` as the DMS runs it (`ui-kbd.mjs` routes it here): a hint
 * renders the same on the server and in the hydrating browser. Nuxt UI prints
 * `meta`, `ctrl` and `alt` from a map shared by every hint and filled by the
 * first one's `onMounted`, so a hint hydrating after that (in an async
 * component) printed "⌘" over the server's blank. Each hint now keeps the
 * server's value until its own `onMounted`; with a platform provided
 * (`provideDmsKbdPlatform`), that value is the platform's from the start.
 *
 * @internal
 */
export function useDmsKbd(
  shared: () => NuxtUiKbd,
  keys: Readonly<Record<string, string>>,
): NuxtUiKbd {
  const { macOS } = shared();
  const instance = getCurrentInstance();
  const source = instance ? inject(KBD_PLATFORM_KEY, null) : null;
  const platform = source ? source() : null;
  const hydrating = ref(isBoundToServerNode(instance));
  if (hydrating.value) onMounted(() => (hydrating.value = false));
  return {
    macOS,
    getKbdKey(value) {
      if (!value) return undefined;
      if (!isModifierKbdKey(value))
        return (Object.hasOwn(keys, value) && keys[value]) || value;
      if (platform) return MODIFIER_KBD_KEYS[platform.value][value];
      if (typeof window === "undefined" || hydrating.value) return " ";
      return MODIFIER_KBD_KEYS[macOS.value ? "mac" : "other"][value];
    },
  };
}

export const DmsClientOnly = defineComponent({
  name: "DmsClientOnly",
  setup(_, { slots }) {
    const isMounted = ref(false);
    onMounted(() => {
      isMounted.value = true;
    });
    return () =>
      isMounted.value ? slots.default?.() : (slots.fallback?.() ?? null);
  },
});

export function defineDmsPlugin(setup: DmsPluginSetup): DmsPluginSetup {
  return setup;
}
export function useDmsApp(): DmsAppContext {
  const instance = getCurrentInstance();
  // SAFETY: setup stores the DmsAppContext under `$dms` on the app's global properties, which Vue types loosely; before setup it is undefined, which `??` hands on to the runtime's copy.
  const contextual = instance?.appContext.config.globalProperties
    .$dms as DmsAppContext;
  // SAFETY: setup gives the runtime its DmsAppContext before any component or plugin calls this; a call before setup gets undefined, which the declared return type has always hidden.
  return contextual ?? (useDmsRuntime().appContext as DmsAppContext);
}
