import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { prove } from "../src/outcome.ts";
import * as sim from "./simulated-sdk.ts";

const revit = sim.revitOf("sdk-open", 4242);
const project = "11111111-2222-3333-4444-555555555555";
const model = "66666666-7777-8888-9999-000000000000";
const world = (shape: "userWithAddins" | "isolated"): sim.SdkWorld => ({
  replies: {
    "session list": sim.sessionCensus([sim.openRevit(revit, [], { shape })]),
    "doc list": { result: { documents: [] } },
    "op:cloud.list_recent": { result: { entries: [] } },
    "op:docs.open": sim.committedOp(sim.openModel({ title: "Riverside plant" })),
  },
});

test(
  "open plan and Desk activity on a simulated SDK",
  prove(
    (scope) =>
      sim.startSimulatedSdk(scope, (paths) => {
        writeFileSync(join(paths.root, "Riverside plant.rvt"), "a model");
        writeFileSync(join(paths.root, "Pump.rfa"), "a family");
        const cloud = { isCloud: true, savedYear: null } as const;
        const path = `cld://US/{${project}}Riverside/{${model}}Cloud%20tower.rvt`;
        sim.writeRecents(paths, [
          { title: "Riverside plant", year: 2026 },
          {
            ...cloud,
            title: "Cloud tower",
            year: 2026,
            path,
            region: "US",
            projectGuid: project,
            modelGuid: model,
          },
          { ...cloud, title: "Nameless cloud", year: 2026, path: "cld://US/lost" },
        ]);
        return world("userWithAddins");
      }),
    async ({ host, sdk, ui }) => {
      const { page } = ui;
      const plant = join(host.paths.root, "Riverside plant.rvt");
      const family = join(host.paths.root, "Pump.rfa");
      const opens = () =>
        sdk.calls().filter((c) => c.method === "ops.invoke" && c.params?.opName === "docs.open");
      const openAt = (i: number) => JSON.stringify(opens()[i]);
      const click = (name: string, role: "button" | "radio" | "switch" = "button") =>
        ui.click({ role, name });
      const ask = (title: string) => click(`Open ${title} in Revit 2026 · ${revit.id}`);
      const done = () => expect.poll(ui.text).toContain("Revit finished the request");
      const search = 'input[aria-label="Find a Revit model"]';
      const dialog = () =>
        page.evaluate(() => {
          const el = [...document.querySelectorAll("[data-open-plan]")].at(-1);
          const p = el?.parentElement;
          return {
            id: el?.getAttribute("data-open-plan") ?? "",
            says: el?.textContent ?? "",
            all: p?.innerText ?? "",
            chosen: p?.querySelector("label:has(:checked)")?.textContent ?? "",
          };
        });
      const planned = async (says: RegExp) => {
        await expect.poll(() => dialog().then((d) => !!d.id && says.test(d.all))).toBe(true);
        return dialog();
      };
      await expect.poll(ui.text).toContain("Riverside plant");
      await expect.poll(sim.has(page, "[data-event-mark]")).toBe(true);
      await page.evaluate(() => {
        const heard: string[] = [];
        Object.assign(window, { heard });
        const send = window.fetch;
        window.fetch = async (...args) => {
          const r = await send(...args);
          if (r.headers.get("content-type")?.includes("json")) heard.push(await r.clone().text());
          return r;
        };
        return true;
      });
      await click("Host");
      await ui.press("j");
      await ui.press("Enter");
      await expect.poll(sim.has(page, "[data-ledger-id][aria-expanded=true]")).toBe(true);
      await ui.press("/");
      expect(await page.evaluate(() => document.activeElement?.ariaLabel ?? null)).toBe(
        "Search activity",
      );
      await click("Cloud", "radio");
      await expect.poll(ui.text).not.toContain("Riverside plant");
      await expect.poll(ui.text).toContain("Cloud tower");
      await click("Recent", "radio");
      await ui.type(search, family);
      await ask("Pump.rfa");
      const original = await planned(/Pump.rfa in Revit 2026/);
      expect(original.all).not.toMatch(/Attached|Detached/);
      await click("Refuse if a link is missing", "switch");
      expect((await planned(/refused if a linked file is missing/)).id).not.toBe(original.id);
      await click("cancel");
      await ui.type(search, "");
      await ask("Riverside plant");
      const attached = await planned(/^Open Riverside plant/);
      expect(attached.chosen).toBe("Attached");
      expect(attached.says.startsWith(`Opens ${plant} in Revit 2026 (${revit.id});`)).toBe(true);
      expect(attached.says).toMatch(/opens the central directly and makes no local copy/);
      await click("Detached", "radio");
      const detached = await planned(/Opens a detached copy/);
      expect(detached.says).toMatch(/can be synchronized back/);
      expect(detached.id).not.toBe(attached.id);
      const heard = await page.evaluate(() =>
        (window as unknown as { heard: string[] }).heard.join(),
      );
      for (const s of [attached, detached])
        expect(heard).toContain(JSON.stringify(s.says).slice(1, -1));
      expect(opens()).toEqual([]);
      await click("Open");
      await done();
      expect(opens()).toHaveLength(1);
      expect(openAt(0)).toContain(JSON.stringify(plant));
      expect(openAt(0)).toContain('"detachFromCentral":true');
      await ask("Riverside plant");
      await planned(/in Revit 2026/);
      sdk.say(world("isolated"));
      await click("Open");
      const changed = await planned(/what opening would do has changed/);
      expect(changed.all).not.toMatch(/Action '/);
      expect(changed.all.split("in the background Revit 2026")).toHaveLength(2);
      expect(opens()).toHaveLength(1);
      await click("Open");
      await expect.poll(() => opens().length).toBe(2);
      expect(openAt(1)).not.toContain('"detachFromCentral":true');
      await done();
      await ui.type(search, "Cloud");
      await ask("Cloud tower");
      expect((await planned(/keeps any work in it/)).chosen).toBe("Keep unsynced work");
      await click("Discard unsynced work", "radio");
      await planned(/the dropped work cannot be recovered/);
      await click("Discard and open");
      await expect.poll(() => opens().length).toBe(3);
      expect(openAt(2)).toContain('"unsyncedPolicy":"discard"');
      await done();
      const disabled = await page.evaluate(
        () =>
          [...document.querySelectorAll("[data-desk-recent]")]
            .find((r) => r.textContent?.includes("Nameless cloud"))
            ?.querySelector("button")
            ?.getAttribute("aria-disabled") ?? null,
      );
      expect(disabled).toBe("true");
      await ui.press("Control+Shift+K");
      await ui.type('input[aria-label^="Find "]', "Riverside");
      await expect
        .poll(sim.texts(page, "#pe-find .pe-item"))
        .toEqual([expect.stringMatching(/Riverside plant · Revit 2026/)]);
      await ui.press("Enter");
      await planned(/Opens .* in the background Revit 2026/);
      await click("Open");
      await expect.poll(() => opens().length).toBe(4);
    },
  ),
);
