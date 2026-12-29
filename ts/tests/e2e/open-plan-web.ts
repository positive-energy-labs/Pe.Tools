import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures } from "@pe/browser";
import { openModel, openRevit, sessionCensus } from "../isolated-home/fake-sdk.ts";
import { log } from "./crossing-page.ts";
import { sdkWorld, until } from "./sdk-page.ts";

const { root, sdk, recents, run } = await sdkWorld(
  "open-plan",
  process.env.OPEN_PLAN_OUT ?? join(process.cwd(), "../.artifacts/open-plan-web"),
);
const revit = { id: "sdk-open", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const plant = join(root, "Riverside plant.rvt");
writeFileSync(plant, "a model");
const project = "11111111-2222-3333-4444-555555555555";
const model = "66666666-7777-8888-9999-000000000000";
recents([
  { title: "Riverside plant", year: 2026 },
  {
    title: "Cloud tower",
    year: 2026,
    path: `cld://US/{${project}}Riverside/{${model}}Cloud%20tower.rvt`,
    isCloud: true,
    region: "US",
    projectGuid: project,
    modelGuid: model,
    savedYear: null,
  },
  { title: "Nameless cloud", year: 2026, path: "cld://US/lost", isCloud: true, savedYear: null },
]);
const say = (shape: "userWithAddins" | "isolated") => {
  const row = openRevit(revit, [], { shape });
  sdk.say({
    replies: {
      "session list": sessionCensus([row]),
      "doc list": { result: { documents: [] } },
      "op:cloud.list_recent": { result: { entries: [] } },
      "op:docs.open": {
        result: {
          requestId: "req-open",
          opName: "docs.open",
          productId: "Pe.Tools",
          verdict: "committed",
          effectKnowledge: "confirmed",
          responseAvailability: "available",
          admittedAtUtc: "2026-12-24T10:00:00.000Z",
          settledAtUtc: "2026-12-24T10:00:00.000Z",
          effectClass: "sessionMutating",
          result: openModel({ title: "Riverside plant" }),
        },
      },
    },
  });
};
say("userWithAddins");
const opens = () =>
  sdk.calls().filter((c) => c.method === "ops.invoke" && c.params?.opName === "docs.open");

await run(async ({ page, errors, origin, shot, body }) => {
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${(() => {
      const heard: string[] = [];
      Object.assign(window, { heard });
      const send = window.fetch;
      window.fetch = async (...args) => {
        const response = await send(...args);
        if (response.headers.get("content-type")?.includes("json"))
          heard.push(await response.clone().text());
        return response;
      };
    }).toString()})()`,
  });
  const visit = async (path: string) => {
    await page.send("Page.navigate", { url: origin + path });
    await until("the page's own Place", () =>
      page.evaluate(() => new URL(location.href).searchParams.has("place")),
    );
  };
  const dialog = () =>
    page.evaluate(() => {
      const shown = [...document.querySelectorAll("[data-open-plan]")].at(-1);
      return {
        id: shown?.getAttribute("data-open-plan") ?? "",
        says: shown?.textContent ?? "",
        all: shown?.parentElement?.innerText ?? "",
        chosen: shown?.parentElement?.querySelector("label:has(:checked)")?.textContent ?? "",
      };
    });
  const planned = (what: string, says: RegExp) =>
    until(what, async () => {
      const shown = await dialog();
      return !!shown.id && says.test(shown.all) && shown;
    });
  const input = gestures(page);
  const click = (name: string, role = "button") =>
    until(`available ${name}`, async () => {
      const result = await input.click({ role, name });
      if (result.outcome === "blocked") return false;
      assert.equal(result.outcome, "done");
      return true;
    });
  const choose = (name: string) => click(name, "radio");
  const ask = (title: string) => click(`Open ${title} in Revit 2026 · ${revit.id}`);
  const done = () =>
    until("the open to finish", async () => /Revit finished the request/.test(await body()));

  await visit("/settings?desk=whole");
  await until("the recent models", async () => /Riverside plant/.test(await body()));

  await until("Desk activity", () =>
    page.evaluate(() => !!document.querySelector("[data-event-mark]")),
  );
  await shot("0-desk.png");
  await click("Host");
  await input.press("j");
  await input.press("Enter");
  await until("inline details", () =>
    page.evaluate(() => !!document.querySelector("[data-ledger-id][aria-expanded=true]")),
  );
  await input.press("/");
  assert.equal(
    await page.evaluate(() => document.activeElement?.ariaLabel ?? null),
    "Search activity",
  );
  await choose("Cloud");
  await until("cloud models only", async () => {
    const text = await body();
    return text.includes("Cloud tower") && !text.includes("Riverside plant");
  });
  await choose("Recent");
  const search = 'input[aria-label="Find a Revit model"]';
  const family = join(root, "Pump.rfa");
  writeFileSync(family, "a family");
  await input.type(search, family);
  await ask("Pump.rfa");
  const original = await planned("pasted family", /Pump.rfa in Revit 2026/);
  assert.doesNotMatch(original.all, /Attached|Detached/);
  await click("Refuse if a link is missing", "switch");
  const strict = await planned("required links", /refused if a linked file is missing/);
  assert.notEqual(strict.id, original.id);
  await click("cancel");
  await until(
    "model search",
    async () => (await input.press("Control+A", { target: search })).outcome === "done",
  );
  await input.press("Backspace");
  await ask("Riverside plant");
  const attached = await planned("the attached sentence", /^Open Riverside plant/);
  await shot("1-attached.png");
  assert.equal(attached.chosen, "Attached");
  assert(attached.says.startsWith(`Opens ${plant} in Revit 2026 (${revit.id});`), attached.says);
  assert.match(attached.says, /opens the central directly and makes no local copy/);

  await choose("Detached");
  const detached = await planned("the detached sentence", /Opens a detached copy/);
  await shot("2-detached.png");
  assert.match(detached.says, /can be synchronized back/);
  assert.notEqual(detached.id, attached.id);
  const heard = await page.evaluate(() => (window as unknown as { heard: string[] }).heard.join());
  for (const shown of [attached, detached])
    assert(heard.includes(JSON.stringify(shown.says).slice(1, -1)), "the host wrote the sentence");
  assert.deepEqual(opens(), [], "asking opens nothing");
  await click("Open");
  await done();
  assert.equal(opens().length, 1);
  const firstOpen = JSON.stringify(opens()[0]);
  assert(
    firstOpen.includes(JSON.stringify(plant)) && firstOpen.includes('"detachFromCentral":true'),
    firstOpen,
  );

  await ask("Riverside plant");
  await planned("the sentence again", /in Revit 2026/);
  say("isolated");
  await click("Open");
  const changed = await planned("the refusal", /what opening would do has changed/);
  await shot("3-changed.png");
  assert.doesNotMatch(changed.all, /Action '/, "no internal id in the reason");
  assert.match(changed.all, /in the background Revit 2026/);
  assert.equal(changed.all.split("in the background Revit 2026").length, 2, "said once");
  assert.equal(opens().length, 1, "a changed plan opens nothing");
  await click("Open");
  await until("the open after reading it", async () => opens().length === 2);
  assert(!JSON.stringify(opens()[1]).includes('"detachFromCentral":true'));
  await done();

  await input.type(search, "Cloud");
  await ask("Cloud tower");
  const keep = await planned("the keep sentence", /keeps any work in it/);
  await shot("4-cloud-keep.png");
  assert.equal(keep.chosen, "Keep unsynced work");
  await choose("Discard unsynced work");
  await planned("the discard sentence", /the dropped work cannot be recovered/);
  await shot("5-cloud-discard.png");
  await click("Discard and open");
  await until("the cloud open", async () => opens().length === 3);
  const thirdOpen = JSON.stringify(opens()[2]);
  assert(thirdOpen.includes('"unsyncedPolicy":"discard"'), thirdOpen);
  await done();
  const refused = await page.evaluate(
    () =>
      [...document.querySelectorAll("[data-desk-recent]")]
        .find((row) => row.textContent?.includes("Nameless cloud"))
        ?.querySelector("button")
        ?.getAttribute("aria-disabled") ?? null,
  );
  assert.equal(refused, "true", "a cloud row without an identity stays refused");

  await input.press("Control+Shift+K");
  await until(
    "Find's box",
    async () => (await input.type('input[aria-label^="Find "]', "Riverside")).outcome === "done",
  );
  await until("the recent model alone in Find", () =>
    page.evaluate(() => {
      const rows = document.querySelectorAll("#pe-find .pe-item");
      return rows.length === 1 && /Riverside plant · Revit 2026/.test(rows[0]!.textContent ?? "");
    }),
  );
  await input.press("Enter");
  await planned("the sentence over Find", /Opens .* in the background Revit 2026/);
  await shot("6-find.png");
  await click("Open");
  await until("the open from Find", async () => opens().length === 4);

  assert.deepEqual(errors, [], "no page errors");
  log("Open plan web PASS");
});
