const VARIABLE = "DMS_CLIENT_BASE_URL";
const HTTP_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * The public URL of the dashboard the deployment configures in
 * `DMS_CLIENT_BASE_URL`, undefined when it is unset or blank. E-mails build
 * their links on it, and the development server accepts its host.
 *
 * @param {NodeJS.ProcessEnv} [env] The server's environment
 * @returns {string | undefined}
 */
export function configuredClientBaseUrl(env = process.env) {
  return env[VARIABLE]?.trim() || undefined;
}

/**
 * The hosts the development server's Vite accepts on top of its defaults
 * (`localhost`, `*.localhost` and IP addresses): the host of the configured
 * public URL, without its port, so a dashboard reached on that host gets its
 * client scripts instead of a 403. Nothing when the URL is unset; nothing and
 * a warning when it is not an http(s) URL with a host. The value is left out
 * of the warning: a URL can carry credentials.
 *
 * It is never `true`: that answers any host, which lets any website read the
 * dev server through DNS rebinding. See
 * https://vite.dev/config/server-options#server-allowedhosts and
 * GHSA-vg6x-rcgg-rjx6 (https://github.com/vitejs/vite/security/advisories/GHSA-vg6x-rcgg-rjx6),
 * which introduced the host check in Vite 6.0.9, 5.4.12 and 4.5.6. Vite
 * concatenates `server.allowedHosts` across configs, and keeps `true` when a
 * Vite config or plugin sets it, so these hosts add to theirs.
 *
 * @param {NodeJS.ProcessEnv} [env] The server's environment
 * @param {(message: string) => void} [warn]
 * @returns {string[]}
 */
export function clientAllowedHosts(env = process.env, warn = console.warn) {
  const raw = configuredClientBaseUrl(env);
  if (!raw) return [];
  const url = parseUrl(raw);
  if (!url?.hostname || !HTTP_PROTOCOLS.has(url.protocol)) {
    warn(
      `${VARIABLE} is not an http(s) URL with a host: the development server accepts localhost and IP addresses only`,
    );
    return [];
  }
  return [url.hostname];
}

/**
 * `URL.parse` needs Node 22.1; the package supports Node 20.19.
 *
 * @param {string} raw
 * @returns {URL | undefined}
 */
function parseUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}
