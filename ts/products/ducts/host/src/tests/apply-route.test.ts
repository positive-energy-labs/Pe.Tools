import { product as ductSystems } from "@pe/duct-systems-contract/product";
import { product as fans } from "@pe/fans-contract/product";
const fansTool = fans.tool;
import { Effect } from "effect";

const unused = (): never => {
  throw Error("This test reads no home file");
};
import { expect, test } from "vite-plus/test";
import type { CommandExecutor, RecordedOutcome } from "@pe/host-internal/command-executor";
import { ductActionBody } from "../action-runtime.ts";
import { fixtureDocumentKey } from "../../../../../packages/agent-contracts/tests/document-fixture.ts";

/*
 * Ruling D9 (2026-11-18; field map invariant 8): an apply stays in its route. Whatever the native owner
 * answers, an apply retires only the cells its own route owns, under that route. Red at 272c0120: a /fans
 * apply retired the /duct-systems `rules` and `assumptions` cells under "duct-systems".
 */
const role = "UniqueId:6d52156a-3876-4d76-b641-341454252f26-00000005";
const answer = {
  previewOnly: false,
  writes: [
    { kind: "verdict", key: "open-end:101:1", outcome: "written" },
    { kind: "fitting", id: 7, outcome: "written" },
    { kind: "role", id: 5, outcome: "written" },
  ],
};
const input = {
  terminals: [],
  components: [],
  equipment: [],
  terminalFlows: [],
  equipmentFlows: [],
  fittings: [{ id: 7, ruleKey: "elbow" }],
};

async function apply(executor: CommandExecutor, route: string) {
  const key = {
    binding: "document",
    route,
    target: fixtureDocumentKey({ session: "A", openId: "doc" }),
  };
  const outcomes: RecordedOutcome[] = [];
  const ctx = {
    admission: {
      target: { kind: "document", ref: { session: "A", openId: "doc" } },
      input: { work: { key, revision: 1 } },
    },
  };
  const execution = {
    prepared: {
      process: {},
      input,
      dependencies: null,
      subjects: { [role]: "5" },
      cells: [["roles", role]],
    },
    step: (kind: "native", stepKey: string, stepInput: unknown) =>
      Effect.sync(() => {
        outcomes.push({ kind, key: stepKey, input: stepInput, result: answer });
        return answer;
      }),
  };
  await Effect.runPromise(executor.run(ctx as never, execution as never) as Effect.Effect<unknown>);
  // The journal evaluates the declaration over the recorded answer, as recovery would.
  const declared = executor.retire!(
    executor.prepared.parse(execution.prepared),
    outcomes,
    ctx.admission.input,
  );
  return { key, calls: declared.map(({ work, route, paths }) => [work, route, paths]) };
}

// A fake action that asks to retire one cell of each route, so the runtime's own filter is what is tested.
const both = (owner: typeof fansTool | typeof ductSystems.tool) =>
  ductActionBody(
    {
      snapshot: async () => {
        throw Error("unused");
      },
      derive: async () => {
        throw Error("unused");
      },
      entry: {
        key: "ducts.heal",
        native: "ducts.heal.preview",
        refusePlan: null,
        retires: () => [
          ["assumptions", "open-end:101:1"],
          ["roles", role],
        ],
      },
    },
    owner,
    "heal",
  )("ducts.apply-heal", "apply")({} as never, { files: { firm: unused, home: unused } }) as never;

test("an apply executed on /fans never retires a /duct-systems cell, whatever its action asks", async () => {
  const { key, calls } = await apply(both(fansTool), "fans");
  expect(calls).toEqual([[key, "fans", [["roles", role]]]]);
});

test("a /duct-systems apply still retires its own verdict, under its own route", async () => {
  const { key, calls } = await apply(both(ductSystems.tool), "duct-systems");
  expect(calls).toEqual([[key, "duct-systems", [["assumptions", "open-end:101:1"]]]]);
});

test.each(["unregistered", "__proto__", "constructor"])(
  "refuses an apply from unknown route %s",
  async (route) => {
    await expect(apply(both(ductSystems.tool), route)).rejects.toThrow(
      "Expected duct-systems Work",
    );
  },
);
