import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { serverRenderedScript } from "../templates/vue/server-rendered-script";

function withDocument(body: string): void {
  const { window } = new JSDOM(`<!doctype html><body>${body}</body>`);
  Reflect.set(globalThis, "document", window.document);
}

void describe("the server's rendered script", () => {
  afterEach(() => Reflect.deleteProperty(globalThis, "document"));

  void it("reads the server's own script, not another element with the id", () => {
    withDocument(
      '<div class="prose">' +
        '<div id="dms-ssr-icons">{"other":1}</div>' +
        '<div id="dms-public-options">{"other":1}</div>' +
        "</div>" +
        '<script id="dms-ssr-icons" type="application/json">{"server":1}</script>' +
        '<script id="dms-public-options" type="application/json">{"server":2}</script>',
    );
    assert.equal(
      document.getElementById("dms-ssr-icons")?.textContent,
      '{"other":1}',
      "reading by id alone returns the page's own element",
    );
    assert.equal(
      serverRenderedScript("dms-ssr-icons")?.textContent,
      '{"server":1}',
    );
    assert.equal(
      serverRenderedScript("dms-public-options")?.textContent,
      '{"server":2}',
    );
  });

  void it("reads nothing from a non-script element with the id", () => {
    withDocument('<div id="dms-payload" class="prose">{"other":1}</div>');
    assert.equal(serverRenderedScript("dms-payload"), null);
  });

  void it("reads nothing before a document exists", () => {
    assert.equal(serverRenderedScript("dms-payload"), null);
  });
});
