import { runAction } from "./run-helpers.ts";
import { calc } from "@pe/ducts/product/fans";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { roomTerminalsKey } from "../../../products/ducts/domain/src/room-terminals.ts";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { DOC_FENCE, DOC_KEY, rawHttp, SESSION_ID, type TestWireReply } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { FAN, FAN_SCOPE, fanWalk, fanWorld, TERMINAL } from "./fans-put-back-world.ts";
import { bootRoomsToDucts } from "./rooms-to-ducts-world.ts";

type By = "person" | "pea";
const [unit, , terminal] = fanWalk.nodes;
const target = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };

async function world() {
  const { exchange } = fanWorld();
  const applied: unknown[] = [];
  const callExchange = (key: string, body: unknown) => {
    if (key === "ducts.apply") applied.push(body);
    const sent = JSON.stringify({ key, body });
    const reply = exchange({} as never, { body: sent } as never) as TestWireReply;
    return JSON.parse(new TextDecoder().decode(reply.body as Uint8Array)).result;
  };
  const rooms = await bootRoomsToDucts({
    fan: true,
    native: {
      "ducts.apply.plan": (body) => callExchange("ducts.apply.plan", body),
      "ducts.apply": (body) => callExchange("ducts.apply", body),
    },
  });
  const context = mintContext({ kind: "human", via: "local" });
  const headers = {
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: rooms.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(context),
  };
  const act = async (key: string, input: object) => {
    const id = randomUUID();
    const body = JSON.stringify({ id, key, target, input });
    const sent = await rawHttp(`${rooms.baseUrl}/actions`, { method: "POST", headers, body });
    if (sent.status !== 202) return { id, state: "refused", error: sent.text, result: null };
    const receipt = (await settle(rooms.journal.wait(id))) as {
      state: string;
      error?: string;
      result?: any;
      suggestionsWaiting?: number;
    };
    return {
      id,
      state: receipt.state,
      error: receipt.error ?? "",
      result: receipt.result,
      suggestionsWaiting: receipt.suggestionsWaiting,
    };
  };
  const pea = await rooms.pea();
  return {
    ...rooms,
    applied,
    async record(by: By, key: object, value: unknown, saw: string[] = []) {
      const input = {
        decision: { kind: "value", key, label: "A decision", value, why: "" },
        saw,
      };
      if (by === "person") return act("decisions.record", input);
      const said = await runAction(pea, "decisions.record", input);
      expect(said.parsed, said.text).toMatchObject({
        status: "succeeded",
        result: { state: "succeeded" },
      });
      return said.parsed;
    },
    async standing(key: { cell: string }) {
      const { result } = await act("decisions.read", {});
      const row = result.decisions.find((held: any) => held.key.cell === key.cell);
      return {
        inEffect: row.inEffect
          ? {
              proposedBy: row.inEffect.decision.proposedBy.kind,
              accepted: row.inEffect.decision.acceptedBy !== undefined,
              value: row.inEffect.decision.value,
            }
          : null,
        waiting: row.waiting
          ? {
              proposedBy: row.waiting.decision.proposedBy.kind,
              accepted: row.waiting.decision.acceptedBy !== undefined,
              value: row.waiting.decision.value,
            }
          : null,
        replaces: row.replaces as string[],
      };
    },
    async inputs() {
      const { calcView } = await rooms.value(calc.key, { fan: [`${FAN}#port:0`] });
      return {
        role: calcView.inputs?.units[unit!.id]?.role,
        flow: calcView.inputs?.terminals[terminal!.id]?.cfm,
      };
    },
    async writeFans() {
      await rooms.stage("fans", [
        { path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } },
        { path: ["equipmentFlows", FAN, "edit"], value: { value: 120 } },
      ]);
      const work = await rooms.work("fans");
      const plan = await act("sheet.plan", { work });
      const write = await act("sheet.apply", {
        work,
        ...(plan.state === "succeeded" && { previewRef: plan.id }),
      });
      return { plan, write };
    },
    close: async () => {
      retireContext(context);
      await rooms.close();
    },
  };
}

async function useRole(by: By) {
  const host = await world();
  const key = rulingDecision("roles", FAN);
  try {
    await host.record(by, key, "fan");
    if (by === "person")
      await expect.poll(async () => (await host.inputs()).role?.source).toBe("Work");
    const { role } = await host.inputs();
    const recorded = await host.standing(key);
    const fans = await host.writeFans();
    return { used: role, recorded, fans, applied: [...host.applied] };
  } finally {
    await host.close();
  }
}

async function useRoomTerminals(by: By) {
  const host = await world();
  try {
    expect(await host.acceptAirflow(120)).toMatchObject({ state: "succeeded" });
    const key = roomTerminalsKey((await host.kitchen()).subject);
    await host.record(by, key, [{ terminal: TERMINAL }]);
    if (by === "person") await expect.poll(async () => (await host.inputs()).flow?.value).toBe(120);
    const { flow } = await host.inputs();
    const recorded = await host.standing(key);
    const fans = await host.writeFans();
    return { used: flow, recorded, fans, applied: [...host.applied] };
  } finally {
    await host.close();
  }
}

test.each([
  ["role", useRole],
  ["terminals of a room", useRoomTerminals],
] as const)("a %s a person recorded counts as the person's in Fans", async (_name, use) => {
  const said = await use("person");
  const shown = JSON.stringify(said, null, 2);
  expect(said.recorded.inEffect, shown).toMatchObject({ proposedBy: "person", accepted: false });
  expect(said.recorded.waiting, shown).toBeNull();
  expect(said.used, shown).toMatchObject({ source: "Work", author: "human" });
});

test("a role Pea recorded and nobody accepted stays waiting, is not used by Fans calculation, and does not block Fans Write", async () => {
  const said = await useRole("pea");
  const shown = JSON.stringify(said, null, 2);
  expect(said.recorded.inEffect, shown).toBeNull();
  expect(said.recorded.waiting, shown).toMatchObject({
    proposedBy: "pea",
    accepted: false,
    value: "fan",
  });
  expect(said.used?.source, shown).not.toBe("Work");
  expect(said.fans.plan, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(said.fans.write, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(said.applied, shown).toHaveLength(1);
});

test("a room's terminals Pea recorded and nobody accepted stay waiting, are not used by Fans calculation, and do not block Fans Write", async () => {
  const said = await useRoomTerminals("pea");
  const shown = JSON.stringify(said, null, 2);
  expect(said.recorded.inEffect, shown).toBeNull();
  expect(said.recorded.waiting, shown).toMatchObject({ proposedBy: "pea", accepted: false });
  expect(said.used?.value, shown).not.toBe(120);
  expect(said.fans.plan, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(said.fans.write, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(said.applied, shown).toHaveLength(1);
});

test("a proposal naming the person's decision keeps it in effect until review", async () => {
  const host = await world();
  const key = rulingDecision("roles", FAN);
  try {
    await host.record("person", key, "fan");
    const person = await host.standing(key);
    await host.record("pea", key, "passive", person.replaces);
    const waiting = await host.standing(key);
    expect(waiting.inEffect).toEqual(person.inEffect);
    expect(waiting.waiting).toMatchObject({ value: "passive", proposedBy: "pea" });
    expect(waiting.replaces).toHaveLength(2);
    await expect
      .poll(async () => (await host.inputs()).role)
      .toMatchObject({ source: "Work", author: "human", value: "fan" });
    await host.record("person", key, "fan", waiting.replaces);
    expect(await host.standing(key)).toMatchObject({ inEffect: person.inEffect, waiting: null });
  } finally {
    await host.close();
  }
});
