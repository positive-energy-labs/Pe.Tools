import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { bootFans, FAN, fanWorld, TERMINAL } from "./fans-put-back-world.ts";

const airflow = { at: "cell", product: "fans", cell: "equipmentFlows", subject: FAN } as const;
const drop = { at: "cell", product: "fans", cell: "terminalDrops", subject: TERMINAL } as const;

type Door = "cells.edit" | "work.apply";

async function open(door: Door) {
  const world = fanWorld();
  const host = await bootFans(world);
  const flowCell = async () => (await host.doc()).equipmentFlows[FAN] ?? {};
  const dropCell = async () => (await host.doc()).terminalDrops[TERMINAL] ?? {};
  const peaSetFlow = async (value: number, asked?: true) => {
    if (door === "cells.edit") {
      const answer = await host.edit(
        "pea",
        [{ target: airflow, value }],
        asked ? "Pea asked flow" : "Pea suggests flow",
        "fans",
        asked ? { asked: true } : {},
      );
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      return;
    }
    const answer = await host.peaStages(
      asked ? "Pea asked flow" : "Pea suggests flow",
      [{ path: ["equipmentFlows", FAN, "edit"], value: { value } }],
      "fans",
      asked ? { asked: true } : {},
    );
    expect(answer.status, answer.text).toBe(200);
  };
  const peaSuggestDrop = async (inWg: number) => {
    if (door === "cells.edit") {
      const answer = await host.edit("pea", [{ target: drop, value: { inWg } }], "Pea drop");
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      return;
    }
    const answer = await host.peaStages(
      "Pea drop",
      [{ path: ["terminalDrops", TERMINAL, "edit"], value: { value: { inWg } } }],
      "fans",
    );
    expect(answer.status, answer.text).toBe(200);
  };
  const personSetFlow = async (value: number) =>
    expect(await host.edit("person", [{ target: airflow, value }], "Person flow")).toMatchObject({
      ok: true,
    });
  const personAcceptFlow = async () =>
    expect(
      await host.edit("person", [{ target: airflow, review: "accept" }], "Accept flow"),
    ).toMatchObject({ ok: true });
  return {
    host,
    flowCell,
    dropCell,
    peaSetFlow,
    peaSuggestDrop,
    personSetFlow,
    personAcceptFlow,
    setStandingApply: () => {
      const dir = join(host.root, "user-home", "Settings");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pea.json"), JSON.stringify({ standing: { fans: "apply" } }));
    },
  };
}

test.each(["cells.edit", "work.apply"] as const)(
  "%s: asked stages on an empty cell, over Pea's own value, and over Pea's own suggestion, while another waiting suggestion stays",
  async (door) => {
    const h = await open(door);
    try {
      await h.peaSuggestDrop(0.07);
      expect(await h.dropCell()).toMatchObject({
        suggestion: { value: { inWg: 0.07 }, by: "pea" },
      });
      expect((await h.dropCell()).edit ?? null).toBeNull();

      await h.peaSetFlow(150, true);
      expect(await h.flowCell()).toMatchObject({
        edit: { value: 150, by: "pea", asked: true },
      });
      expect((await h.flowCell()).suggestion).toBeUndefined();
      expect(await h.dropCell()).toMatchObject({
        suggestion: { value: { inWg: 0.07 }, by: "pea" },
      });

      const history = (await h.host.work()).history;
      const lastAck = history.acks.at(-1);
      expect(lastAck.patches).toContainEqual(
        expect.objectContaining({
          path: ["equipmentFlows", FAN, "edit"],
          value: expect.objectContaining({ value: 150, by: "pea", asked: true }),
        }),
      );

      await h.peaSetFlow(165, true);
      expect(await h.flowCell()).toMatchObject({
        edit: { value: 165, by: "pea", asked: true },
      });
      expect((await h.flowCell()).suggestion).toBeUndefined();
      expect(await h.dropCell()).toMatchObject({
        suggestion: { value: { inWg: 0.07 }, by: "pea" },
      });
    } finally {
      await h.host.close();
    }
  },
);

test.each(["cells.edit", "work.apply"] as const)(
  "%s: asked replaces Pea's own waiting suggestion on an empty cell, while another waiting suggestion stays",
  async (door) => {
    const h = await open(door);
    try {
      await h.peaSuggestDrop(0.08);
      await h.peaSetFlow(140);
      expect(await h.flowCell()).toMatchObject({
        suggestion: { value: 140, by: "pea" },
      });
      expect((await h.flowCell()).edit ?? null).toBeNull();

      await h.peaSetFlow(175, true);
      expect(await h.flowCell()).toMatchObject({
        edit: { value: 175, by: "pea", asked: true },
      });
      expect((await h.flowCell()).suggestion).toBeUndefined();
      expect(await h.dropCell()).toMatchObject({
        suggestion: { value: { inWg: 0.08 }, by: "pea" },
      });
    } finally {
      await h.host.close();
    }
  },
);

test.each(["cells.edit", "work.apply"] as const)(
  "%s: asked over a typed value stays a suggestion and leaves the typed edit untouched",
  async (door) => {
    const h = await open(door);
    try {
      await h.peaSuggestDrop(0.06);
      await h.personSetFlow(120);
      const typed = (await h.flowCell()).edit;

      await h.peaSetFlow(150, true);
      const after = await h.flowCell();
      expect(after.edit).toEqual(typed);
      expect(after.suggestion).toMatchObject({ value: 150, by: "pea" });
      expect(await h.dropCell()).toMatchObject({
        suggestion: { value: { inWg: 0.06 }, by: "pea" },
      });
    } finally {
      await h.host.close();
    }
  },
);

test.each(["cells.edit", "work.apply"] as const)(
  "%s: asked over an accepted value stays a suggestion and leaves the accepted edit untouched",
  async (door) => {
    const h = await open(door);
    try {
      await h.peaSuggestDrop(0.09);
      await h.peaSetFlow(130);
      await h.personAcceptFlow();
      const accepted = (await h.flowCell()).edit;
      expect(accepted).toMatchObject({ value: 130, by: "pea", acceptedBy: "human" });

      await h.peaSetFlow(190, true);
      const after = await h.flowCell();
      expect(after.edit).toEqual(accepted);
      expect(after.suggestion).toMatchObject({ value: 190, by: "pea" });
      expect(await h.dropCell()).toMatchObject({
        suggestion: { value: { inWg: 0.09 }, by: "pea" },
      });
    } finally {
      await h.host.close();
    }
  },
);

test.each(["cells.edit", "work.apply"] as const)(
  "%s: standing permission apply stages on empty, Pea's own value, and Pea's own suggestion, and stays a suggestion over typed or accepted",
  async (door) => {
    const h = await open(door);
    try {
      await h.peaSetFlow(115);
      expect(await h.flowCell()).toMatchObject({ suggestion: { value: 115, by: "pea" } });
      h.setStandingApply();

      await h.peaSetFlow(145);
      expect(await h.flowCell()).toMatchObject({ edit: { value: 145, by: "pea" } });
      expect((await h.flowCell()).edit?.asked).toBeUndefined();
      expect((await h.flowCell()).suggestion).toBeUndefined();

      await h.peaSetFlow(155);
      expect(await h.flowCell()).toMatchObject({ edit: { value: 155, by: "pea" } });
      expect((await h.flowCell()).suggestion).toBeUndefined();

      await h.personSetFlow(120);
      const typed = (await h.flowCell()).edit;
      await h.peaSetFlow(160);
      expect((await h.flowCell()).edit).toEqual(typed);
      expect((await h.flowCell()).suggestion).toMatchObject({ value: 160, by: "pea" });
    } finally {
      await h.host.close();
    }
  },
);
