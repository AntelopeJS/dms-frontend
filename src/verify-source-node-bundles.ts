import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getProcessUi, pluralize } from "@antelopejs/core/cli";
import { ensure } from "./internal/ensure";
import { isObjectLike, isText } from "./internal/guards";
import { parseViteManifest } from "./internal/vite-manifest";
import { formatSize } from "./output";

const EMAIL_BUILD_SIZE_CEILING_BYTES = 256 * 1024;
/** The heavy libraries, and the folders of the dashboard's tables, such as `components/table/` or `composables/table-view/`. */
const NON_EMAIL_RUNTIME_PATTERN =
  /DisplayRichText|ApexCharts|Tiptap|FlowCanvas|\/(?:components|composables)\/(?:[\w-]+-)?table(?:-view)?\//i;

function isFunction(value: unknown): value is Function {
  return typeof value === "function";
}

/**
 * Loads `file` with Node's own `import()`, as the server does. The CLI is
 * compiled to CommonJS, where an `import()` becomes a `require()`, which
 * refuses a module that awaits at its top level.
 */
async function importBundle(workspace: string, file: string): Promise<object> {
  const loader = join(workspace, "import-bundle.mjs");
  writeFileSync(loader, "export const load = (url) => import(url);\n");
  const loaded: unknown = await import(loader);
  ensure(
    isObjectLike(loaded) && "load" in loaded && isFunction(loaded.load),
    `${loader} exports no load function`,
  );
  const bundle: unknown = await loaded.load(pathToFileURL(file).href);
  ensure(isObjectLike(bundle), `${file} is not a module`);
  return bundle;
}

/**
 * The server modules bundle holds no application code and loads in Node.js.
 * Returns the line the task ends on.
 *
 * @internal
 */
export async function checkServerModulesBundle(
  workspace: string,
): Promise<string> {
  const root = join(workspace, "dist", "server-modules");
  const javascript = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(join(root, file), "utf8"))
    .join("\n");
  ensure(
    !/\.vue["'?]|createApp\(|DefaultLayout/.test(javascript),
    "The server modules bundle loads application code",
    "A dms.server.ts imports server code only, never .vue files or dms.frontend.ts.",
  );
  const bundle = await importBundle(
    workspace,
    join(root, "server-modules.generated.js"),
  );
  const serverModules =
    "serverModules" in bundle ? bundle.serverModules : undefined;
  ensure(
    Array.isArray(serverModules),
    "The server modules bundle exports none",
  );
  return `${pluralize(serverModules.length, "server module")}, ${formatSize(Buffer.byteLength(javascript))} JS`;
}

interface EmailCase {
  name: string;
  props: Record<string, string>;
  marker: string;
}

const EMAIL_CASES: EmailCase[] = [
  {
    name: "EmailAdminInvite",
    props: {
      userName: "Ada",
      signupLink: "https://example.test/join",
      expiresIn: "1 hour",
    },
    marker: "Ada",
  },
  {
    name: "EmailExportReady",
    props: {
      userName: "Ada",
      downloadLink: "https://example.test/export",
      fileName: "users.csv",
      fileSize: "1 KB",
      expiresIn: "1 hour",
    },
    marker: "users.csv",
  },
  {
    name: "EmailResetPassword",
    props: { userName: "Ada", resetCode: "123456", expiresIn: "1 hour" },
    marker: "123456",
  },
  {
    name: "EmailTwoFactor",
    props: { userName: "Ada", verificationCode: "654321" },
    marker: "654321",
  },
  {
    name: "EmailUserValidation",
    props: { userName: "Ada", validationCode: "112233", expiresIn: "1 hour" },
    marker: "112233",
  },
  {
    name: "EmailButton",
    props: { href: "https://example.test", expiresIn: "1 hour" },
    marker: "https://example.test",
  },
  {
    name: "EmailLayout",
    props: { title: "Contract title" },
    marker: "Contract title",
  },
  {
    name: "EmailOTP",
    props: { code: "445566", expiresIn: "1 hour" },
    marker: "445566",
  },
];

const BROWSER_ONLY_REASON =
  "It must not load rich text, charts, tables or flows.";

function checkLayoutEmail(html: string): void {
  ensure(
    /<meta charset="utf-8"/.test(html),
    "EmailLayout declares no UTF-8 charset",
  );
  ensure(
    /images\/antelope-logo\/light\.svg/.test(html),
    "EmailLayout renders no logo",
  );
  ensure(
    !/<h1[^>]*\bas=/.test(html),
    "EmailLayout leaks an `as` attribute onto its heading",
  );
}

/**
 * The e-mail bundle stays small and free of browser-only modules, and renders
 * every DMS template with the props the backend sends. Returns the line the
 * task ends on.
 *
 * @internal
 */
export async function checkEmailContracts(workspace: string): Promise<string> {
  const emailRoot = join(workspace, "dist", "server");
  const emailManifestContent = readFileSync(
    join(emailRoot, ".vite", "manifest.json"),
    "utf8",
  );
  ensure(
    !NON_EMAIL_RUNTIME_PATTERN.test(emailManifestContent),
    "The e-mail manifest references browser-only modules",
    BROWSER_ONLY_REASON,
  );
  const emailManifest = parseViteManifest(
    emailManifestContent,
    "e-mail build manifest",
  );
  const emailJavascriptFiles = [
    ...new Set([
      "email-renderer.js",
      ...emailManifest
        .map((entry) => entry.file)
        .filter((file) => file.endsWith(".js")),
    ]),
  ];
  const emailJavascript = emailJavascriptFiles
    .map((file) => readFileSync(join(emailRoot, file), "utf8"))
    .join("\n");
  ensure(
    !NON_EMAIL_RUNTIME_PATTERN.test(emailJavascript),
    "The e-mail bundle loads browser-only modules",
    BROWSER_ONLY_REASON,
  );
  const emailBuildSize = Buffer.byteLength(emailJavascript);
  const emailLocaleBytes = readdirSync(join(emailRoot, "locales")).reduce(
    (total, file) =>
      total + readFileSync(join(emailRoot, "locales", file)).byteLength,
    0,
  );
  const limit = formatSize(EMAIL_BUILD_SIZE_CEILING_BYTES);
  ensure(
    emailBuildSize <= EMAIL_BUILD_SIZE_CEILING_BYTES,
    `The e-mail bundle is ${formatSize(emailBuildSize)} of JavaScript`,
    `The limit is ${limit}.`,
  );
  const emailRenderer = await importBundle(
    workspace,
    join(emailRoot, "email-renderer.js"),
  );
  ensure(
    isObjectLike(emailRenderer) &&
      "renderEmail" in emailRenderer &&
      isFunction(emailRenderer.renderEmail),
    "The e-mail bundle exports no renderEmail function",
  );
  const { renderEmail } = emailRenderer;
  for (const emailCase of EMAIL_CASES) {
    const html: unknown = await renderEmail(emailCase.name, emailCase.props);
    ensure(
      isText(html) && html.startsWith("<!doctype html>"),
      `${emailCase.name} does not render a full HTML document`,
    );
    if (emailCase.name === "EmailLayout") checkLayoutEmail(html);
    ensure(
      html.includes(emailCase.marker),
      `${emailCase.name} does not render its props`,
      `Its HTML lacks ${emailCase.marker}.`,
    );
  }
  return [
    "E-mail contracts hold",
    pluralize(EMAIL_CASES.length, "template"),
    `${formatSize(emailBuildSize)} JS (limit ${limit})`,
    `${formatSize(emailLocaleBytes)} locale data`,
  ].join(getProcessUi().symbols.separator);
}
