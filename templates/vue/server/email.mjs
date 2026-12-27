import { fork } from "node:child_process";
import { constants, setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { isObjectLike } from "./type-guards.mjs";

const EMAIL_RENDERER_URL = new URL(
  "../dist/server/email-renderer.js",
  import.meta.url,
);
const EMAIL_BUNDLE_WATCH_URL = new URL(
  "./email-bundle-watch.mjs",
  import.meta.url,
);
/** Bound the request's wait, but never read a bundle being replaced. */
const EMAIL_BUILD_WAIT_MS = 60_000;

/**
 * Settled whenever no email build is running. The version changes with each
 * finished build: Node caches an imported module by URL, so the renderer is
 * imported under a new one to pick up rebuilt templates.
 *
 * @type {Promise<void>}
 */
let emailBuild = Promise.resolve();
/** @type {(() => void) | undefined} */
let settleEmailBuild;
let emailBundleVersion = 0;
/**
 * A build empties dist/server before it writes the new bundle, so it never
 * starts while a render still imports from the previous one: the builder
 * asks first, and gets the go-ahead once the renders in progress have
 * finished.
 */
let rendersInProgress = 0;
/** @type {(() => void) | undefined} */
let startPendingBuild;

function emailBuildStarted() {
  if (settleEmailBuild) return;
  emailBuild = new Promise((settle) => {
    settleEmailBuild = settle;
  });
}

function emailBuildSettled() {
  emailBundleVersion += 1;
  startPendingBuild = undefined;
  settleEmailBuild?.();
  settleEmailBuild = undefined;
}

/** @param {() => void} start */
function startBuildOnceRendersFinish(start) {
  if (rendersInProgress) startPendingBuild = start;
  else start();
}

function renderFinished() {
  rendersInProgress -= 1;
  if (rendersInProgress || !startPendingBuild) return;
  const start = startPendingBuild;
  startPendingBuild = undefined;
  start();
}

/** @type {import("node:child_process").ChildProcess | undefined} */
let builder;

/**
 * Build the email bundle now and again on every template change, for
 * development: only the production build otherwise produces it. The builder
 * runs in a child process at low priority, so the dev server keeps answering
 * while it works. Lowering the priority is skipped where the platform does not
 * permit it: the build then runs at normal priority. A builder already started
 * is kept, and one that ended is replaced at the next render.
 */
export function watchEmailBundle() {
  builder ??= startEmailBuilder();
  return builder;
}

function startEmailBuilder() {
  emailBuildStarted();
  const child = fork(fileURLToPath(EMAIL_BUNDLE_WATCH_URL), {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  });
  try {
    if (child.pid !== undefined)
      setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {}
  child.on("message", (message) => {
    if (!isObjectLike(message) || message.state !== "building") {
      emailBuildSettled();
      return;
    }
    emailBuildStarted();
    startBuildOnceRendersFinish(() => {
      if (child.connected) child.send({ state: "build" });
    });
  });
  child.on("exit", (code, signal) => {
    builder = undefined;
    emailBuildSettled();
    if (code || signal)
      console.error(`DMS email bundle watcher exited with ${code ?? signal}`);
  });
  return child;
}

/** Another build may start while a render waits for the previous one. */
async function waitForEmailBuild() {
  const deadline = Date.now() + EMAIL_BUILD_WAIT_MS;
  while (settleEmailBuild && Date.now() < deadline) {
    let timer;
    await Promise.race([
      emailBuild,
      new Promise((settle) => {
        timer = setTimeout(settle, deadline - Date.now());
      }),
    ]);
    clearTimeout(timer);
  }
  if (settleEmailBuild) {
    throw new Error("Timed out waiting for the email bundle build");
  }
}

/** @returns {Promise<typeof import("../email-renderer.ts")>} */
function loadEmailRenderer() {
  const url = new URL(EMAIL_RENDERER_URL);
  if (emailBundleVersion) url.searchParams.set("v", String(emailBundleVersion));
  return import(url.href);
}

/**
 * Renders an email template of the application's email bundle. In development,
 * the first render starts the bundle's builder, and a render waits for a build
 * in progress.
 *
 * The render is counted with no await in between, so a build the builder asks
 * for now waits for this render, which imports templates and reads catalogs
 * from the bundle until it ends.
 *
 * @param {string} template The template's name
 * @param {Record<string, unknown>} props The template's props
 * @param {{ locale?: string }} [options] `locale`, the language to render in
 */
export async function renderEmailTemplate(template, props, options = {}) {
  if (process.env.DMS_DEV === "true") watchEmailBundle();
  await waitForEmailBuild();
  rendersInProgress += 1;
  try {
    const { renderEmail } = await loadEmailRenderer();
    return await renderEmail(template, props, options);
  } finally {
    renderFinished();
  }
}
