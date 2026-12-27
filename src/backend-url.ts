import { UsageError } from "./config";

const BACKEND_URL_PROTOCOLS = ["http:", "https:"];

/** @returns `value` as a URL `fetch` can use, or undefined */
function httpUrl(value: string): URL | undefined {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url && BACKEND_URL_PROTOCOLS.includes(url.protocol) ? url : undefined;
}

/**
 * A backend URL as a message shows it: without its query string, and without
 * credentials a user may have put in it. Text that is no HTTP URL loses what
 * stands where they would be.
 */
export function displayUrl(value: string | URL): string {
  const text = String(value).trim();
  const url = httpUrl(text);
  if (url) return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  return text
    .replace(/^([a-z][\w+.-]*:\/\/)?.*@/is, "$1")
    .replace(/[?#].*$/s, "");
}

/** A backend URL as the user wrote it, unless it holds what `displayUrl` leaves out. */
export function writtenUrl(value: string): string {
  const url = httpUrl(value.trim());
  if (!url) return displayUrl(value);
  const { username, password, search, hash } = url;
  return username || password || search || hash ? displayUrl(value) : value;
}

/**
 * Reject a backend URL `fetch` could never reach, before any work starts.
 * `localhost:5010` parses as a URL with the scheme `localhost:`, so checking
 * that it parses is not enough.
 */
export function parseBackendUrl(value: string): string {
  const trimmed = value.trim();
  if (httpUrl(trimmed)) return trimmed;
  const shown = displayUrl(value);
  throw new UsageError({
    title: `Invalid backend URL '${shown}'`,
    fixes: [
      value.includes("://")
        ? "Use an http:// or https:// URL: -b http://localhost:5010"
        : `Include the scheme: -b http://${shown}`,
    ],
  });
}

/**
 * The backend URL of a command that cannot discover one, as given by `-b` or
 * `DMS_API_BASE_URL`.
 */
export function requireBackendUrl(value: string | undefined): string {
  if (value) return parseBackendUrl(value);
  throw new UsageError({
    title: "Backend URL is required",
    fixes: ["Pass -b <url> or set DMS_API_BASE_URL"],
  });
}
