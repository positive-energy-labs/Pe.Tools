import { expect, test } from "vite-plus/test";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
import { adoptionWorld } from "./takeoffs-adopt-world.ts";

test("Takeoffs adopt keeps the name the person typed, refuses while Pea's suggestion waits, and adopts the typed name after rejection", async () => {
  const { host, row, key, sent, VIEW } = await adoptionWorld();
  try {
    await host.stage("takeoffs", [
      { path: ["adopt", key, "edit"], value: { value: true } },
      { path: ["adoptName", key, "edit"], value: { value: "Guest wing" } },
      { path: ["adoptSystemTag", key, "edit"], value: { value: "S-2" } },
    ]);
    expect(await row()).toMatchObject({ checked: true, name: "Guest wing" });

    const pea = await host.pea();
    await pea.callTool("pe_do", {
      key: "route:takeoffs.edit",
      documentKey: DOC_KEY,
      session: SESSION_ID,
      expectedRevision: (await host.work("takeoffs")).revision,
      input: {
        edits: [
          {
            target: { at: "cell", product: "takeoffs", cell: "adoptName", subject: key },
            value: "Zone A",
          },
        ],
      },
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
    expect(preview, preview.error).toMatchObject({ state: "succeeded" });
    const refused = await host.act("takeoffs.adopt", {
      work: await host.work("takeoffs"),
      previewRef,
    });
    expect(refused).toMatchObject({
      state: "refused",
      error: expect.stringContaining("work.suggestions-waiting"),
    });
    expect(sent).toEqual([]);
    expect((await host.doc("takeoffs")).adoptName[key]).toMatchObject({
      edit: { value: "Guest wing", by: "human" },
      suggestion: { value: "Zone A", by: "pea" },
    });

    await host.stage("takeoffs", [
      { path: ["adoptName", key, "edit"], value: { value: "Guest wing" } },
    ]);
    expect((await host.doc("takeoffs")).adoptName[key]?.suggestion).toBeUndefined();
    const next = crypto.randomUUID();
    const afterPreview = await host.act(
      "takeoffs.adopt.preview",
      {
        work: await host.work("takeoffs"),
      },
      next,
    );
    expect(afterPreview, afterPreview.error).toMatchObject({ state: "succeeded" });
    const applied = await host.act("takeoffs.adopt", {
      work: await host.work("takeoffs"),
      previewRef: next,
    });
    expect(applied, applied.error).toMatchObject({ state: "succeeded" });
    expect(sent.flatMap((request) => request.items.map((item) => item.name))).toEqual([
      "Guest wing",
    ]);
  } finally {
    await host.close();
  }
}, 60_000);
