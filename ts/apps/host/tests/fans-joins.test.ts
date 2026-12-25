import { expect, test } from "vite-plus/test";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { gapWalk, JOIN_SET, joinKey, RETURN, SUPPLY, writeJoin } from "./fans-joins-world.ts";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";
import { decisionBytes, personKeySchema } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { JOIN_KEY } from "../../../products/ducts/domain/src/calc/inputs.ts";

type Blocker = { kind: string; proposal?: { gapIn: number } };
async function boot(walk: ReturnType<typeof gapWalk>) {
  const host = await bootFans(fanWorld(JOIN_SET, { walk }));
  const calc = () => host.calc();
  const gaps = async () =>
    ((await calc()).calcView.blockers as Blocker[])
      .filter((b) => b.kind === "inferred-join")
      .map((b) => b.proposal?.gapIn)
      .sort();
  const role = async () => {
    const ben = { kind: "person", key: personKeySchema.parse("ben@firm") } as const;
    const bytes = decisionBytes({
      v: 1,
      kind: "value",
      key: rulingDecision("roles", FAN),
      label: "FC-1",
      value: "fan",
      why: "",
      proposedBy: ben,
      recordedBy: ben.key,
      recordedAt: "2026-12-25T12:30:00.000Z",
      replaces: [],
    });
    const files = join(host.project, "Pe.Tools", ".pe", "decisions", JOIN_SET);
    writeFileSync(join(files, `${sha256Hex(bytes)}.json`), bytes);
    await expect
      .poll(async () => (await calc()).rulings.roles[FAN], { timeout: 15_000 })
      .toBe("fan");
  };
  const ready = () =>
    gaps().then(
      () => true,
      () => false,
    );
  await expect.poll(ready, { timeout: 15_000 }).toBe(true);
  return { host, calc, gaps, role };
}

test("the world's two gaps are open before anyone rules: 3.2 in on supply, 35 in on return", async () => {
  const { host, gaps, calc } = await boot(gapWalk(3.2, 35));
  try {
    expect(await gaps()).toEqual([3.2, 35]);
    expect((await calc()).calcView.blockers.length).toBeGreaterThan(0);
  } finally {
    await host.close();
  }
});

test("a join a person recorded at 3.2 in counts in Fans", async () => {
  const walk = gapWalk(3.2, 35);
  const { host, gaps } = await boot(walk);
  try {
    writeJoin(host.project, walk, joinKey(walk, SUPPLY), "person");
    await expect.poll(gaps, { timeout: 15_000 }).toEqual([35]);
  } finally {
    await host.close();
  }
});

test("a join ruled at 35 in does not count in Fans, staged in Work or recorded, so it cannot change the fan's pressure", async () => {
  const walk = gapWalk(3.2, 35);
  const { host, gaps, calc, role } = await boot(walk);
  try {
    const elements = new Map([...walk.nodes, ...walk.segments].map((e) => [e.id, e]));
    const connect = (pair: readonly [string, string]) => ({
      path: ["assumptions", JOIN_KEY(elements, pair), "edit"],
      value: { value: { kind: "verdict", verdict: "connect" } },
    });
    await host.stage("Join both gaps", [connect(SUPPLY), connect(RETURN)], "duct-systems");
    writeJoin(host.project, walk, joinKey(walk, RETURN), "person");
    const staged = (await host.work("duct-systems")).revision;
    await role();
    await expect.poll(async () => (await calc()).ductSystemsRevision).toBe(staged);
    const esp = (await calc()).open.totals.requiredEspInWg;
    expect({ gaps: await gaps(), esp }).toEqual({ gaps: [35], esp: null });
  } finally {
    await host.close();
  }
});

test("a join Pea recorded and nobody accepted does not count in Fans", async () => {
  const walk = gapWalk(3.2, 35);
  const { host, gaps, role } = await boot(walk);
  try {
    writeJoin(host.project, walk, joinKey(walk, SUPPLY), "pea");
    await role();
    expect(await gaps()).toEqual([3.2, 35]);
  } finally {
    await host.close();
  }
});

test("a recorded join whose end moved stops counting, and Fans says so", async () => {
  const moved = gapWalk(3.5, 35);
  const { host, gaps, calc, role } = await boot(moved);
  try {
    const recorded = gapWalk(3.2, 35);
    writeJoin(host.project, recorded, joinKey(recorded, SUPPLY), "person");
    await role();
    expect(await gaps()).toEqual([3.5, 35]);
    expect((await calc()).rulings.note).toContain("stopped counting");
  } finally {
    await host.close();
  }
});
