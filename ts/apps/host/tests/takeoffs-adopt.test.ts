import { bindWork } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { DOC_KEY } from "./action-host.ts";
import { adoptionWorld } from "./takeoffs-adopt-world.ts";
import { peopleOn } from "./typed-under-pea-world.ts";

test("Takeoffs adopts the accepted name and rejects the suggested tag. Neither caller can bypass review via the request.", async () => {
  const { host, row, key, sent, VIEW } = await adoptionWorld();
  try {
    const user = await peopleOn(host, bindWork("takeoffs", DOC_KEY));
    const name = ["adoptName", key],
      tag = ["adoptSystemTag", key],
      intent = ["writeIntent", "takeoffs.adopt"];
    const request = (name: string, systemTag: string) => ({
      views: [{ view: VIEW, items: [{ uniqueId: "region-0", elementId: 11, name, systemTag }] }],
    });
    await user.set("person", ["adopt", key], true);
    await user.set("person", name, "North wing");
    await user.set("pea", name, "Pea lobby");
    await user.set("pea", tag, "P-9");
    expect(await row()).toMatchObject({ name: "North wing", systemTag: "" });
    await user.set("person", intent, request("Pea lobby", "P-9"));
    for (const by of ["person", "pea"] as const) {
      const plan = await user.act(by, "takeoffs.adopt.preview");
      expect(await user.act(by, "takeoffs.adopt", { previewRef: plan.id })).toMatchObject({
        state: "refused",
        code: "work.suggestions-waiting",
      });
    }
    expect(sent).toEqual([]);
    await user.review("person", name, "accept");
    await user.review("person", tag, "reject");
    expect(await row()).toMatchObject({ name: "Pea lobby", systemTag: "" });
    await user.set("person", intent, request("Pea lobby", ""));
    await user.set("pea", intent, request("Another name", ""));
    expect(await user.act("person", "takeoffs.adopt")).toMatchObject({
      state: "refused",
      code: "work.suggestions-waiting",
    });
    await user.review("person", intent, "reject");
    const plan = await user.act("person", "takeoffs.adopt.preview");
    expect(await user.act("person", "takeoffs.adopt", { previewRef: plan.id })).toMatchObject({
      state: "succeeded",
    });
    const after = await host.doc("takeoffs");
    expect(after.adoptName[key]?.edit).toBeUndefined();
    expect(after.adopt[key]?.edit).toBeUndefined();
    expect(sent).toMatchObject([{ items: [{ name: "Pea lobby", systemTag: "" }] }]);
  } finally {
    await host.close();
  }
});
