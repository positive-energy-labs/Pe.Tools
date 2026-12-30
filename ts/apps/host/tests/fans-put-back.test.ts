import type { WrittenFanValue } from "@pe/ducts/contract/fans/put-back";
import { decisionBytes, personKeySchema } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { fanCells } from "../../../products/ducts/web/src/fans/cell-names.ts";
import { bundledPeaSkills } from "@pe/product-catalog/skills";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, FAN_SCOPE, fanWorld, TERMINAL } from "./fans-put-back-world.ts";

test("two written fan values: the untouched one goes back, the one changed by hand stays and both values come back", async () => {
  const world = fanWorld();
  const host = await bootFans(world);
  try {
    const receipt = await host.write(120);
    const values = await host.written();
    expect(values.map((row) => [row.receipt, row.value.kind, row.value.was.rawValue])).toEqual([
      [receipt, "equipment", "0.1"],
      [receipt, "equipment-flow", "80"],
    ]);
    const wroteStatic = world.held.equipment;
    world.held["equipment-flow"] = 95;

    const both = await host.putBack(values);
    expect(both.state, both.error).toBe("succeeded");
    expect(both.result.value.values).toMatchObject([
      { putBack: true, current: { rawValue: "0.1" } },
      { putBack: false, current: { rawValue: "95" } },
    ]);
    expect(values[1]!.value.wrote.rawValue).toBe("120");
    expect(wroteStatic).not.toBe(0.1);
    expect(world.held).toEqual({ equipment: 0.1, "equipment-flow": 95 });

    expect((await host.written()).map((row) => row.value.kind)).toEqual(["equipment-flow"]);
    const twice = await host.putBack([values[0]!]);
    expect(twice.error).toContain("already put back or written again");

    world.held["equipment-flow"] = 120;
    const later = await host.putBack([values[1]!]);
    expect(later.result.value.values).toMatchObject([
      { putBack: true, current: { rawValue: "80" } },
    ]);
    expect(await host.written()).toEqual([]);
  } finally {
    await host.close();
  }
});

test("a Fans value that writes nothing is named by its element and label", async () => {
  const host = await bootFans(fanWorld());
  try {
    await host.stageFlow(120);
    const target = { at: "cell" as const, product: "fans", cell: "componentDrops", subject: FAN };
    const staged = await host.edit("person", [{ target, value: { inWg: 0.2 } }], "Part drop");
    expect(staged).toMatchObject({ ok: true });
    const { error } = await host.plan();
    expect(error).toContain("write nothing to Revit from this fan: FC-1 · Part drop (staged, but");
    expect(error).not.toMatch(/UniqueId:|componentDrops/);
  } finally {
    await host.close();
  }
});

const ROLE = { at: "cell", product: "fans", cell: "roles" } as const;
test("a unit's role before review is the one a teammate recorded, also while the folder is offline", async () => {
  const set = "a".repeat(32);
  const host = await bootFans(fanWorld(set));
  const before = async () => fanCells(await host.calc()).current(["roles", FAN]);
  try {
    const files = join(host.project, "Pe.Tools", ".pe", "decisions", set);
    mkdirSync(files, { recursive: true });
    await expect.poll(before).toEqual({ role: "fan" });
    const ben = { kind: "person", key: personKeySchema.parse("ben@firm") } as const;
    const bytes = decisionBytes({
      v: 1,
      kind: "value",
      key: rulingDecision("roles", FAN),
      label: "FC-1",
      value: "fan",
      why: "Transfer fan.",
      proposedBy: ben,
      recordedBy: ben.key,
      recordedAt: "2026-12-24T12:00:00.000Z",
      replaces: [],
    });
    writeFileSync(join(files, `${sha256Hex(bytes)}.json`), bytes);
    const proposal = [{ target: { ...ROLE, subject: FAN }, value: { role: "passive" } }];
    expect(await host.edit("pea", proposal, "Make it passive")).toMatchObject({ ok: true });
    await expect.poll(async () => (await host.calc()).rulings.roles).toEqual({ [FAN]: "fan" });
    expect(await before()).toEqual({ role: "fan" });
    renameSync(host.project, `${host.project}-away`);
    await expect
      .poll(async () => (await host.calc()).rulings)
      .toEqual({
        note: expect.stringContaining("the last rulings"),
        roles: { [FAN]: "fan" },
        saw: {},
      });
  } finally {
    await host.close();
  }
});

test("another computer lists nothing and says where the receipt is", async () => {
  const world = fanWorld();
  const writer = await bootFans(world);
  let values: WrittenFanValue[];
  try {
    await writer.write(120);
    values = await writer.written();
  } finally {
    await writer.close();
  }
  const other = await bootFans(world);
  try {
    expect(await other.written()).toEqual([]);
    const refused = await other.putBack([values[0]!]);
    expect(refused.error).toContain("Receipts stay on the computer that wrote them");
    expect(world.held["equipment-flow"]).toBe(120);
  } finally {
    await other.close();
  }
});

const detailOf = (host: Awaited<ReturnType<typeof bootFans>>, more = {}) =>
  host
    .read("fans.calc-detail", { target: DOC_KEY, mode: "fan", ...FAN_SCOPE.walk, ...more })
    .then((text) => JSON.parse(text).value);

test.each([
  ["missing", "has no parameter", "Add 'PE_M_Fan_ExternalStaticPressure' to family 'Fan Coil'"],
  ["read-only", "is read-only", "Remove the formula"],
] as const)(
  "a fan whose pressure parameter is %s says so in the calc, and Write says the same",
  async (state, says, fix) => {
    const world = fanWorld(null, { target: state });
    const host = await bootFans(world);
    try {
      const sheet = await detailOf(host);
      expect(sheet.claim.kind).toBe("complete");
      expect(sheet.totals.requiredEspInWg).toBeGreaterThan(0);
      const { blockers } = await detailOf(host, {
        basis: sheet.basis,
        detail: { kind: "inputs" },
      });
      const [blocker] = blockers.filter((b: { kind: string }) => b.kind === "write-target");
      expect(blocker).toMatchObject({ label: "FC-1", elementId: 100, subject: FAN });
      expect(blocker.detail).toContain(says);
      expect(blocker.closer.note).toContain(fix);
      expect(blocker.closer.note).toContain("in Settings");
      await host.stageFlow(120);
      const plan = await host.plan();
      expect(plan.state).not.toBe("succeeded");
      expect(plan.error).toContain(fix);
      expect(world.held.equipment).toBe(0.1);
    } finally {
      await host.close();
    }
  },
);

test("every element of a fan calc carries its label, id and subject, and a refusal cites them", async () => {
  const host = await bootFans(fanWorld(null, { terminals: [40, 41, 42] }));
  try {
    const sheet = await detailOf(host);
    const inputs = await detailOf(host, { basis: sheet.basis, detail: { kind: "inputs" } });
    const legs = await detailOf(host, { basis: sheet.basis, detail: sheet.next.legs[0] });
    const shown = [
      sheet.fan,
      ...sheet.blockers,
      ...sheet.paths.supply.paths.map((path: { end: unknown }) => path.end),
      ...inputs.blockers,
      ...inputs.ends,
      ...Object.values(inputs.inputs.terminals),
      ...Object.values(inputs.inputs.units),
      ...legs.legs,
    ];
    expect(shown.length).toBeGreaterThan(8);
    for (const row of shown)
      expect(row).toMatchObject({
        label: expect.stringMatching(/./),
        elementId: expect.any(Number),
        subject: expect.stringMatching(/^UniqueId:/),
      });
    await host.stage("Scope", [{ path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } }]);
    const { error } = await host.plan();
    expect(error).toMatch(/ · #40: /);
    expect(error).not.toMatch(/element \d|UniqueId:/);
  } finally {
    await host.close();
  }
});

test("every row of the Pea cell table is an edit the Host takes", async () => {
  const host = await bootFans(fanWorld());
  const subjects: Record<string, string> = {
    "the terminal's subject": TERMINAL,
    "the part's subject": TERMINAL,
    "the unit's subject": FAN,
    "join:<uniqueId>:<connector>|<uniqueId>:<connector>, lower uniqueId first":
      "join:fixture-1:0|fixture-3:0",
    "open-end:<uniqueId>:<connector>": "open-end:fixture-1:0",
    "component-drop:<fitting key>": "component-drop:proposed:fixture-1:0|fixture-3:0>straight",
    '["<family>","<type>"]': '["Fan Coil","A"]',
    "the rule key": "elbow",
    "the family name": "Own Fitting",
  };
  try {
    const rows = bundledPeaSkills
      .find((skill) => skill.name === "calc-duct-pressure-drop")!
      .content.split("\n")
      .filter((line) => line.startsWith("| ") && !/^\| (To set|---|Project)/.test(line))
      .map((line) =>
        line
          .slice(2, -2)
          .split(/(?<!\\) \| |(?<=\S) \| /)
          .map((part) => part.replace("\\|", "|")),
      );
    expect(rows).toHaveLength(12);
    for (const [name, product, cell, subject, value] of rows) {
      const said = value!.replace(/ or "ignore"$/, "").replace(/<[^>]+>/, "elbow");
      const target = {
        at: "cell" as const,
        product: product!,
        cell: cell!,
        subject: subjects[subject!]!,
      };
      const answer = await host.edit("pea", [{ target, value: JSON.parse(said) }], name!, product);
      expect(answer, `${name}: ${JSON.stringify(answer)}`).toMatchObject({ ok: true });
    }
  } finally {
    await host.close();
  }
});

test("one edit over several fan cells is one step to undo", async () => {
  const host = await bootFans(fanWorld());
  try {
    const at = (cell: string, subject: string) => ({
      at: "cell" as const,
      product: "fans",
      cell,
      subject,
    });
    const before = await host.work();
    const edits = [
      { target: at("terminalDrops", TERMINAL), value: { inWg: 0.03, source: "default" } },
      { target: at("equipmentFlows", FAN), value: 120 },
    ];
    expect(await host.edit("person", edits, "Close all")).toMatchObject({ ok: true });
    expect((await host.work()).revision).toBe(before.revision + 1);
    const { undo } = await host.timeline("person");
    expect(undo).toMatchObject({ label: "Close all" });
    expect(await host.undo("person", undo)).toMatchObject({ ok: true });
    const { terminalDrops, equipmentFlows } = await host.doc();
    expect(JSON.stringify([terminalDrops, equipmentFlows])).not.toMatch(/0\.03|120/);
  } finally {
    await host.close();
  }
});
