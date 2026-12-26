import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fillTemplate } from "../templates/vue/server/fill-template.mjs";

/** The renderer's own page template, with every marker it fills. */
const TEMPLATE = [
  "<!doctype html>",
  '<html lang="en">',
  "  <head>",
  "    <title>Antelope DMS</title>",
  "  </head>",
  "  <body>",
  '    <div class="isolate">__DMS_APP__</div>',
  '    <div id="dms-overlays" class="isolate"></div>',
  "  </body>",
  "</html>",
].join("\n");

/** The six markers the server fills, each paired with a plain value. */
function ordinaryFills(): { marker: string; with: string }[] {
  return [
    { marker: '<html lang="en">', with: '<html lang="en" data-scale="1">' },
    { marker: "<title>Antelope DMS</title>", with: "<title>Orders</title>" },
    { marker: "<body", with: '<body class="ready"' },
    { marker: "</head>", with: "<style>.x{}</style></head>" },
    {
      marker: '<div id="dms-overlays" class="isolate"></div>',
      with: '<div id="dms-overlays" class="isolate"><p>o</p></div>',
    },
    { marker: "__DMS_APP__", with: "<main>page</main>" },
  ];
}

/** The chain of `replace` calls used before, which the filler must match on an ordinary page. */
function chainedReplace(
  template: string,
  values: Record<string, string>,
): string {
  return template
    .replace("<title>Antelope DMS</title>", () => values.title)
    .replace(/<html([^>]*)>/, () => values.html)
    .replace("<body", `<body ${values.bodyAttrs}`)
    .replace("</head>", `${values.headEnd}</head>`)
    .replace(
      '<div id="dms-overlays" class="isolate"></div>',
      `<div id="dms-overlays" class="isolate">${values.overlays}</div>`,
    )
    .replace("__DMS_APP__", () => values.body);
}

void describe("filling the page template", () => {
  void it("replaces each marker once, at the position the template holds it", () => {
    const html = fillTemplate(TEMPLATE, ordinaryFills());
    assert.ok(html.includes('<html lang="en" data-scale="1">'));
    assert.ok(html.includes("<title>Orders</title>"));
    assert.ok(html.includes('<body class="ready">'));
    assert.ok(html.includes("<style>.x{}</style></head>"));
    assert.ok(html.includes('<div id="dms-overlays" class="isolate"><p>o</p>'));
    assert.ok(html.includes('<div class="isolate"><main>page</main></div>'));
    assert.equal(html.match(/__DMS_APP__/g), null);
    assert.equal(html.match(/Antelope DMS/g), null);
  });

  void it("gives an ordinary page the same bytes as the chain of replaces did", () => {
    const html = "<em>Orders</em> <strong>ready</strong>";
    const headTags = '<meta name="description" content="Orders">';
    const html1 = fillTemplate(TEMPLATE, [
      { marker: '<html lang="en">', with: '<html lang="en" data-x="1">' },
      { marker: "<title>Antelope DMS</title>", with: `<title>${html}</title>` },
      { marker: "<body", with: "<body data-y" },
      { marker: "</head>", with: `${headTags}</head>` },
      {
        marker: '<div id="dms-overlays" class="isolate"></div>',
        with: '<div id="dms-overlays" class="isolate"></div>',
      },
      { marker: "__DMS_APP__", with: `<main>${html}</main>` },
    ]);
    const html2 = chainedReplace(TEMPLATE, {
      title: `<title>${html}</title>`,
      html: '<html lang="en" data-x="1">',
      bodyAttrs: "data-y",
      headEnd: headTags,
      overlays: "",
      body: `<main>${html}</main>`,
    });
    assert.equal(html1, html2);
  });

  void it("fills each marker at its own position, not a marker a value contains", () => {
    const headEnd =
      '<meta name="description" content="About __DMS_APP__ and </head> here">';
    const html = fillTemplate(TEMPLATE, [
      { marker: "</head>", with: `${headEnd}</head>` },
      { marker: "__DMS_APP__", with: "<main>the real body</main>" },
    ]);
    assert.ok(
      html.includes('content="About __DMS_APP__ and </head> here">'),
      "the markers inside the head tag stay as written",
    );
    assert.ok(
      html.includes('<div class="isolate"><main>the real body</main></div>'),
      "the body fills the template's own marker, not the one in the head tag",
    );
  });

  void it("inserts a value that holds a replacement pattern verbatim", () => {
    const body = "price $& and $' and $` and $$ and $1";
    const html = fillTemplate(TEMPLATE, [
      { marker: "__DMS_APP__", with: body },
    ]);
    assert.ok(html.includes(`<div class="isolate">${body}</div>`));
  });

  void it("leaves a marker the template does not hold out", () => {
    assert.equal(
      fillTemplate("<p>plain</p>", [{ marker: "__DMS_APP__", with: "x" }]),
      "<p>plain</p>",
    );
  });
});
