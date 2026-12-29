import { router } from "@inertiajs/vue3";

export interface DmsNetworkErrorToast {
  id: string;
  title: string;
  description: string;
  color: "error";
}

export interface DmsNetworkErrorTranslator {
  locale: { value: string };
  t: (key: string) => string;
  te: (key: string) => boolean;
}

/** One toast however many visits fail while the server is away. */
const NETWORK_ERROR_TOAST_ID = "dms-network-error";
const NETWORK_ERROR_KEY = "error.network";
const ENGLISH_MESSAGES = {
  title: "Connection lost",
  description:
    "The server could not be reached. Check your connection and try again.",
  pageTitle: "This page could not be loaded",
  pageDescription: "Check your connection and try again.",
  retry: "Try again",
};

type NetworkErrorMessages = typeof ENGLISH_MESSAGES;

/** The messages a module overrides the built-in texts with. */
export const NETWORK_ERROR_KEYS = Object.keys(ENGLISH_MESSAGES).map(
  (name) => `${NETWORK_ERROR_KEY}.${name}`,
);

/**
 * Shipped with the renderer, since no module is guaranteed to translate the
 * case; a module overrides them with `error.network.title` and the other names
 * under `error.network` in its own locale files. `te()` reads the visitor's
 * locale alone, and the generated catalogs leave these keys out of their
 * English fill, so only that locale's own message replaces them.
 */
const NETWORK_ERROR_MESSAGES = new Map<string, NetworkErrorMessages>([
  ["en", ENGLISH_MESSAGES],
  [
    "fr",
    {
      title: "Connexion perdue",
      description:
        "Le serveur est injoignable. Vérifiez votre connexion et réessayez.",
      pageTitle: "Cette page n'a pas pu être chargée",
      pageDescription: "Vérifiez votre connexion et réessayez.",
      retry: "Réessayer",
    },
  ],
]);

export function networkErrorMessage(
  i18n: DmsNetworkErrorTranslator,
  name: keyof NetworkErrorMessages,
): string {
  const key = `${NETWORK_ERROR_KEY}.${name}`;
  if (i18n.te(key)) return i18n.t(key);
  const locale = i18n.locale.value.slice(0, 2);
  return (NETWORK_ERROR_MESSAGES.get(locale) ?? ENGLISH_MESSAGES)[name];
}

/**
 * Tell the visitor when an Inertia visit never reached the server, instead of
 * leaving the click without effect and the failure as an uncaught rejection.
 * The current page stays as it was, so they can retry once back online.
 *
 * @returns A function removing the listener
 */
export function showNetworkErrors(
  notify: (toast: DmsNetworkErrorToast) => void,
  i18n: DmsNetworkErrorTranslator,
): () => void {
  return router.on("networkError", (event) => {
    event.preventDefault();
    notify({
      id: NETWORK_ERROR_TOAST_ID,
      title: networkErrorMessage(i18n, "title"),
      description: networkErrorMessage(i18n, "description"),
      color: "error",
    });
  });
}

const failedChunks = new WeakSet<Error>();

/**
 * Remembers the error of every file of the build the browser could not load,
 * which Vite announces before the `import()` rejects with it.
 */
export function recordFailedChunks(): void {
  window.addEventListener("vite:preloadError", ({ payload }) => {
    failedChunks.add(payload);
  });
}

/** Whether `error` says that a file of the build could not be loaded. */
export function isFailedChunk(error: unknown): error is Error {
  return error instanceof Error && failedChunks.has(error);
}
