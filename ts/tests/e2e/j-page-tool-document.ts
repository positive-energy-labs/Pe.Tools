import assert from "node:assert/strict";
import { BOUND, DOCUMENT_CHOOSER, WEB, journey } from "./cdp.ts";

// Supply the Page link and document B's title/key independently of the browser under test.
// With E2E_PEA_URL, activate the matching rendered Pea link. Otherwise paste the raw Page URL.
await journey("page-tool-document", async (page, step, dir) => {
  const link = new URL(process.env.E2E_PAGE_LINK ?? "/pages/chadds-duct-readiness/", WEB);
  const slug = /^\/pages\/([a-z0-9-]+)\/$/.exec(link.pathname)?.[1];
  const first = link.searchParams.get("target");
  assert(slug && first, "PRECONDITION: E2E_PAGE_LINK must name a Page and document A");
  const second = process.env.E2E_TARGET_B;
  const title = process.env.E2E_DOC_B;
  assert(
    process.env.E2E_A_ONLY === "1" || (second && first !== second && title),
    "PRECONDITION: supply distinct E2E_TARGET_B and E2E_DOC_B, or set E2E_A_ONLY=1",
  );
  const artifacts = process.env.E2E_PAGE_ARTIFACT_DIR ?? dir;
  const frame = `iframe[title="Page ${slug}"]`;
  const src = () =>
    page.evaluate(
      (selector) => document.querySelector(selector)?.getAttribute("src") ?? null,
      frame,
    );
  const expectFrame = async (target: string) => {
    const expected = new URL(link);
    expected.searchParams.delete("target");
    expected.searchParams.set("target", target);
    const expectedSrc = expected.pathname + expected.search + expected.hash;
    await page.until(
      async () => (await page.count(frame)) === 1 && (await src()) === expectedSrc,
      `one visible Page iframe for ${target}`,
      20_000,
    );
    return src();
  };

  await page.send("Page.bringToFront");
  if (process.env.E2E_PEA_URL) {
    await page.open(new URL(process.env.E2E_PEA_URL, WEB).href);
    if (process.env.E2E_PEA_FIXTURE_PROMPT) {
      await page.clickAt('textarea[aria-label="Message"],input[aria-label="Message"]');
      await page.type(process.env.E2E_PEA_FIXTURE_PROMPT);
      await page.click(/^send$/i);
    }
    const label = process.env.E2E_PAGE_LINK_LABEL ?? "See the readiness breakdown";
    await page.click(label, "[data-chat-transcript]");
  } else {
    await page.open(link.href);
  }
  await page.until(
    async () => new URL(await page.url()).pathname === "/page",
    "the Page tool address",
    30_000,
  );
  assert.deepEqual(new URL(await page.url()).searchParams.getAll("target"), [first]);
  step(`1 PASS — opened Page Place at ${await page.url()}`);
  step(`2 PASS — iframe src = ${await expectFrame(first)}`);
  await page.dump(artifacts, "page-target-a");
  if (process.env.E2E_A_ONLY === "1") {
    step("3 and 4 NOT RUN — no second document supplied");
    return;
  }

  // Retain the actual DOM object across the trusted picker gesture.
  await page.evaluate((selector) => {
    Object.defineProperty(window, "__pageJourneyOriginal", {
      value: document.querySelector(selector),
      configurable: true,
    });
    return true;
  }, frame);
  await page.clickAt(`${BOUND}, ${DOCUMENT_CHOOSER}`);
  const chooser = '[role="listbox"][aria-label="Open documents, this window\'s first"]';
  const option = new RegExp(`^${title!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`);
  await page.click(option, chooser);
  await page.until(
    async () => new URL(await page.url()).searchParams.get("target") === second,
    "the Page address to name document B",
  );
  step(`3 PASS — document chooser selected ${title} at ${await page.url()}`);
  const next = await expectFrame(second!);
  assert.equal(
    await page.evaluate((selector) => {
      const old = (window as Window & { __pageJourneyOriginal?: Element }).__pageJourneyOriginal;
      const replacement = document.querySelector(selector);
      return !!old && !old.isConnected && !!replacement && replacement !== old;
    }, frame),
    true,
    "the original iframe must be detached and its replacement must be a different element",
  );
  step(`4 PASS — new iframe src = ${next} and the old iframe is detached`);
  await page.dump(artifacts, "page-target-b");
});
