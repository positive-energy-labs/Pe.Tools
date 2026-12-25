import type { ActionReceipt } from "@pe/host-contracts/agent";
import type { DuctsApply, DuctsPutBack } from "@pe/host-contracts/generated";
import { expect, test } from "vite-plus/test";
import { putBackLimits, writtenValues } from "@pe/ducts-contract/fans/put-back";
import { putBackWords } from "@pe/host-contracts/put-back";

type Write = DuctsApply.Res.Response["writes"][number];
type Value = DuctsPutBack.Req.Request["values"][number];

const target = (rawValue: string | null, uniqueId = "fan-1"): Value["wrote"] => ({
  elementId: 7,
  uniqueId,
  parameterId: 901,
  parameterName: "Fan Flow",
  storageType: "Double",
  isReadOnly: false,
  hasValue: rawValue !== null,
  rawValue,
  elementLabel: "EF-1",
  scope: "instance",
  displayValue: rawValue === null ? null : `${Number(rawValue).toFixed(0)} CFM`,
});
const value = (was: string | null, wrote: string, uniqueId?: string): Value => ({
  kind: "equipment-flow",
  was: target(was, uniqueId),
  wrote: target(wrote, uniqueId),
});
const write = (kind: string, changes?: Value): Write => ({
  id: 7,
  kind,
  outcome: "planned",
  ...(changes && {
    changes: [{ parameter: "Fan Flow", before: null, after: null, was: changes.was }],
  }),
});
const receipt = (id: string, key: string, input: unknown, result: unknown, state = "succeeded") =>
  ({
    id,
    startedAt: "2026-12-24T14:00:00Z",
    steps: [{ key, state, input, result }],
  }) as unknown as ActionReceipt;
const applied = (id: string, { kind, was, wrote }: Value, state?: string) =>
  receipt(
    id,
    "ducts.apply",
    {},
    {
      previewOnly: false,
      writes: [
        {
          id: 7,
          kind,
          outcome: "written",
          changes: [{ parameter: "Fan Flow", before: null, after: null, was, wrote }],
        },
      ],
      counts: { planned: 0, written: 1, refused: 0, unchanged: 0 },
      storeRevision: 1,
    },
    state,
  );
const putBack = (id: string, asked: Value, done: boolean) =>
  receipt(
    id,
    "ducts.put-back",
    { values: [asked] },
    { values: [{ putBack: done, current: asked.was }] },
  );

test("only the newest write of a parameter can be put back, until it was", () => {
  const [first, second] = [value("80", "120"), value("120", "150")];
  const rows = (...newestFirst: ActionReceipt[]) =>
    writtenValues(newestFirst).map((row) => [row.receipt, row.value.was.rawValue]);
  expect(rows(applied("b", second), applied("a", first))).toEqual([["b", "120"]]);
  expect(rows(putBack("c", second, true), applied("b", second), applied("a", first))).toEqual([]);
  expect(rows(putBack("c", second, false), applied("b", second))).toEqual([["b", "120"]]);
  expect(rows(applied("b", second, "failed"), applied("a", first))).toEqual([["a", "80"]]);
  expect(rows(applied("b", value(null, "120")))).toEqual([]);
  expect(rows(applied("b", value("5", "6", "fan-2")), applied("a", first))).toHaveLength(2);
});

test("before apply, the plan names what can and cannot be put back", () => {
  expect(
    putBackLimits([
      write("equipment-flow", value("80", "120")),
      write("equipment-flow", value(null, "120", "fan-2")),
      write("terminal"),
      write("fitting"),
      write("component"),
      write("store"),
    ]),
  ).toBe(
    "You can put back 1 parameter value later. Pe cannot put back: parameters that were empty, drops written on a connector, stored loss results.",
  );
  expect(putBackLimits([{ ...write("terminal"), outcome: "refused" }])).toBeNull();
});

test("a refusal says both values, even when they look the same on screen", () => {
  const asked = value("80", "120");
  const refused = (current: string) =>
    putBackWords(asked, { putBack: false, reason: "stale", current: target(current) });
  expect(putBackWords(asked, { putBack: true, current: asked.was })).toBe("Put back to 80 CFM.");
  expect(refused("95")).toBe(
    "Not put back. Pe wrote 120 CFM; Revit now has 95 CFM. Nothing was written.",
  );
  expect(refused("120.0000001")).toContain("They differ past the digits shown.");
  expect(refused("120")).toBe("Not put back: stale");
});
