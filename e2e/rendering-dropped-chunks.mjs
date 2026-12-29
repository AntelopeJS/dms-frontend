import { HYDRATION_WAIT_MS, signedIn } from "./rendering-protocol.mjs";

/**
 * @typedef {import("./control.d.ts").JourneyContext} Ctx
 * @typedef {import("./control.d.ts").Tab} Tab
 * @typedef {import("./control.d.ts").Route} Route
 */

const TARGET = "/examples/overview";

/**
 * Drops the tab's connection the moment the next Inertia visit is answered, before the chunks its page needs are asked for.
 *
 * @param {Tab} tab The tab
 * @returns {Promise<{ dropped: string[], reconnect: () => void }>} The scripts the dropped connection refused, and what restores it
 */
async function dropAfterNextVisit(tab) {
  /** @type {string[]} */
  const dropped = [];
  let connection = "until the next visit";
  await tab.page.route("**/*", async (/** @type {Route} */ route) => {
    const request = route.request();
    if (connection === "dropped") {
      if (request.resourceType() === "script") dropped.push(new URL(request.url()).pathname);
      return route.abort("internetdisconnected");
    }
    if (connection === "back" || !request.headers()["x-inertia"]) return route.continue();
    const response = await route.fetch();
    connection = "dropped";
    return route.fulfill({ response });
  });
  return {
    dropped,
    reconnect: () => {
      connection = "back";
    },
  };
}

export const journeys = [
  {
    id: "a-visit-whose-chunks-never-arrive-offers-a-retry",
    title: "when the connection drops between a visit's answer and its chunks, the page says it could not be loaded, and Try again loads it once the connection is back",
    entryPoint: "the Examples overview link on /settings, with every request after the visit's answer refused",
    async run(/** @type {Ctx} */ ctx) {
      const { tab } = await signedIn(ctx);
      await tab.goto("/settings");
      await tab.page.waitForTimeout(HYDRATION_WAIT_MS);
      const { dropped, reconnect } = await dropAfterNextVisit(tab);
      await tab.page.locator(`a[href="${TARGET}"]`).first().click();
      await ctx.verify("the visit was answered, and the page says it could not be loaded", [
        tab.at(/^\/examples\/overview$/),
        tab.shows(/This page could not be loaded/),
        tab.visible({ role: "button", name: "Try again" }),
      ]);
      await tab.snapshot("page not loaded");
      await ctx.verify("the page needed chunks the dropped connection refused", [ctx.holds("scripts refused", dropped.length > 0, dropped)]);
      reconnect();
      await tab.click({ role: "button", name: "Try again" });
      await ctx.verify("Try again shows the page itself", [
        tab.at(/^\/examples\/overview$/),
        tab.visible({ role: "link", name: "Feature index" }),
        ctx.equal("no error is left", await tab.page.getByText("This page could not be loaded").count(), 0),
      ]);
    },
  },
];
