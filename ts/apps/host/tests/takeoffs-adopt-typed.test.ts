import { runCells } from "./run-helpers.ts";
import { expect, test } from "vite-plus/test";

import { adoptionWorld } from "./takeoffs-adopt-world.ts";

test("Takeoffs adopt keeps the name the person typed, adopts it while Pea's suggestion waits, and leaves Pea's suggestion untouched", async () => {
  const { host, row, key, sent, VIEW } = await adoptionWorld();
  try {
    await host.stage("takeoffs", [
      { path: ["adopt", key, "edit"], value: { value: true } },
      { path: ["adoptName", key, "edit"], value: { value: "Guest wing" } },
      { path: ["adoptSystemTag", key, "edit"], value: { value: "S-2" } },
    ]);
    expect(await row()).toMatchObject({ checked: true, name: "Guest wing" });

    const pea = await host.pea();
    await runCells(pea, "takeoffs", (await host.work("takeoffs")).revision, {
      edits: [
        {
          target: { at: "cell", product: "takeoffs", cell: "adoptName", subject: key },
          value: "Zone A",
        },
      ],
    });
    expect((await host.doc("takeoffs")).adoptName[key]).toMatchObject({
      edit: { value: "Guest wing", by: "human" },
      suggestion: { value: "Zone A", by: "pea" },
    });
    const { uniqueId, name, systemTag } = await row();
    expect(name).toBe("Guest wing");

    const items = [{ uniqueId, name, systemTag, elementId: 11 }];
    await host.stage("takeoffs", [
      {
        path: ["writeIntent", "takeoffs.adopt", "edit"],
        value: { value: { views: [{ view: VIEW, items }] } },
      },
    ]);
    const previewRef = crypto.randomUUID();
    const preview = await host.act(
      "takeoffs.adopt.preview",
      { work: await host.work("takeoffs") },
      previewRef,
    );
    expect(preview, preview.error).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    const applied = await host.act("takeoffs.adopt", {
      work: await host.work("takeoffs"),
      previewRef,
    });
    expect(applied, applied.error).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    expect(sent.flatMap((request) => request.items.map((item) => item.name))).toEqual([
      "Guest wing",
    ]);
    expect((await host.doc("takeoffs")).adoptName[key]?.edit).toBeUndefined();
    expect((await host.doc("takeoffs")).adoptName[key]?.suggestion).toMatchObject({
      value: "Zone A",
      by: "pea",
    });
  } finally {
    await host.close();
  }
}, 60_000);
