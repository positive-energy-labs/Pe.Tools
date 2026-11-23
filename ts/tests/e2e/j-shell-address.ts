import assert from "node:assert/strict";
import { BOUND, WEB, journey } from "./cdp.ts";

const route = process.argv[2];
assert(route && /^[a-z][a-z0-9-]*$/.test(route), "Supply one route slug");

await journey(`shell-${route}-address`, async (page, step) => {
  // Supply the expected address from the independent roster, never from this page.
  const key = process.env.E2E_TARGET;
  if (!key) throw new Error("PRECONDITION: E2E_TARGET must name a key from the owned roster");
  const builds = new Set<string>();
  page.onEvent((event) => {
    if (event.method !== "Network.requestWillBeSent") return;
    for (const [name, value] of Object.entries(event.params.request.headers ?? {}))
      if (name.toLowerCase() === "x-pe-web-build") builds.add(String(value));
  });

  const expectBinding = async () => {
    await page.until(
      () =>
        page.evaluate(
          ({ selector, key }) =>
            [...document.querySelectorAll(selector)].some(
              (chip) =>
                chip.getClientRects().length > 0 &&
                chip.closest("[data-bound-document]")?.getAttribute("data-bound-document") === key,
            ),
          { selector: BOUND, key },
        ),
      "the visible document chip to bind the roster key",
      60_000,
    );
    assert.deepEqual(new URL(await page.url()).searchParams.getAll("target"), [key]);
  };

  const address = new URL(`/${route}`, WEB);
  address.searchParams.set("target", key);
  await page.send("Page.bringToFront");
  await page.open(address.href);
  await expectBinding();
  step("The address binds the roster key and includes it once.");

  const copied = await page.url();
  await page.open(new URL("/settings", WEB).href);
  await page.open(copied);
  await expectBinding();
  step("The pasted address binds the same document.");

  await page.reload();
  await expectBinding();
  step("Reload preserves both the address and the rendered binding.");
  step(`Observed web build headers: ${[...builds].join(", ") || "none"}`);
});
