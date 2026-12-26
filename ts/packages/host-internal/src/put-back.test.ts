import type { ActionReceipt } from "@pe/host-contracts/agent";
import {
  latestWritten,
  putBackWords,
  type StepCell,
  type WrittenCell,
} from "@pe/host-contracts/put-back";
import type { StepDispatched } from "@pe/host-core";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { stepResult } from "./product-command.ts";
import { takeWritten } from "./put-back.ts";
import { runEffect } from "./tests/effect-test.ts";

type Model = Record<string, string | null>;
const target = (uniqueId: string, rawValue: string | null): WrittenCell["wrote"] => ({
  elementId: 7,
  uniqueId,
  parameterId: 901,
  parameterName: "Made-up value",
  storageType: "Double",
  isReadOnly: false,
  hasValue: rawValue !== null,
  rawValue,
});
const cell = (uniqueId: string, was: string | null, wrote: string): WrittenCell => ({
  was: target(uniqueId, was),
  wrote: target(uniqueId, wrote),
});
const receipt = (id: string, cells: readonly StepCell<WrittenCell>[], state = "succeeded") =>
  ({
    id,
    startedAt: "2026-12-24T14:00:00Z",
    steps: [{ key: "made-up", state, input: null, result: cells }],
  }) as unknown as ActionReceipt;
const write = (id: string, cells: readonly WrittenCell[], state?: string) =>
  receipt(
    id,
    cells.map((value) => ({ act: "write", value })),
    state,
  );
const cellsOf = (step: { readonly result: unknown }) =>
  step.result as readonly StepCell<WrittenCell>[];
const listed = (receipts: readonly ActionReceipt[]) =>
  latestWritten(receipts, cellsOf).map(({ receipt, value }) => [receipt, value.wrote.uniqueId]);
const take = (receipts: readonly ActionReceipt[], receipt: string, ids: readonly string[]) =>
  runEffect(
    Effect.result(
      takeWritten(
        "made-up",
        receipts,
        cellsOf,
        ids.map((uniqueId) => ({ receipt, uniqueId, parameterId: 901 })),
      ),
    ),
  );

const restoreIn = (model: Model, { was, wrote }: WrittenCell) => {
  const putBack = model[wrote.uniqueId] === wrote.rawValue;
  if (putBack) model[wrote.uniqueId] = was.rawValue;
  return { putBack, current: target(wrote.uniqueId, model[wrote.uniqueId]!) };
};

test.each<{
  name: string;
  model: Model;
  state?: string;
  silent?: true;
  after: Model;
  current?: readonly string[];
  left: readonly string[];
}>([
  {
    name: "every untouched value goes back",
    model: { a: "2", b: "20" },
    after: { a: "1", b: "10" },
    current: ["1", "10"],
    left: [],
  },
  {
    name: "a value changed since stays, is named with what Revit has, and the rest go back",
    model: { a: "3", b: "20" },
    after: { a: "3", b: "10" },
    current: ["3", "10"],
    left: ["a"],
  },
  {
    name: "a step with an unclear outcome counts as nothing put back",
    model: { a: "2", b: "20" },
    state: "unknown",
    after: { a: "1", b: "10" },
    left: ["a", "b"],
  },
  {
    name: "a finished step without an answer for a value counts as not put back",
    model: { a: "2", b: "20" },
    silent: true,
    after: { a: "1", b: "10" },
    left: ["a", "b"],
  },
])("put back: $name", async ({ model, state, silent, after, current, left }) => {
  const history = [write("w1", [cell("a", "1", "2"), cell("b", "10", "20")])];
  const taken = await take(history, "w1", ["a", "b"]);
  if (taken._tag === "Failure") throw taken.failure;
  const answers = taken.success.map((value) => restoreIn(model, value));
  expect(model).toEqual(after);
  if (current) expect(answers.map((answer) => answer.current?.rawValue)).toEqual(current);
  const then = [
    receipt(
      "p1",
      taken.success.map((value, index) => ({
        act: "put-back",
        value,
        answer: silent ? undefined : answers[index],
      })),
      state,
    ),
    ...history,
  ];
  expect(listed(then)).toEqual(left.map((id) => ["w1", id]));
  for (const id of ["a", "b"].filter((id) => !left.includes(id)))
    expect(await take(then, "w1", [id])).toMatchObject({
      failure: {
        problem: "made-up.put-back-superseded",
        message: expect.stringContaining("already put back or written again"),
      },
    });
  expect(model).toEqual(after);
});

test.each<[string, readonly ActionReceipt[], readonly (readonly string[])[]]>([
  [
    "only the newest write of a value counts",
    [write("w2", [cell("a", "2", "3")]), write("w1", [cell("a", "1", "2")])],
    [["w2", "a"]],
  ],
  [
    "a write that failed changes nothing",
    [write("w2", [cell("a", "2", "3")], "failed"), write("w1", [cell("a", "1", "2")])],
    [["w1", "a"]],
  ],
  ["a value that was blank is listed", [write("w1", [cell("a", null, "2")])], [["w1", "a"]]],
  [
    "a newer write Revit could not read back hides the older one",
    [
      receipt("w2", [{ act: "unread", value: cell("a", "2", "2") }]),
      write("w1", [cell("a", "1", "2")]),
    ],
    [],
  ],
  [
    "a value written again after a put-back is listed again",
    [
      write("w2", [cell("a", "1", "4")]),
      receipt("p1", [{ act: "put-back", value: cell("a", "1", "2"), answer: { putBack: true } }]),
      write("w1", [cell("a", "1", "2")]),
    ],
    [["w2", "a"]],
  ],
])("history: %s", (_, receipts, expected) => {
  expect(listed(receipts)).toEqual(expected);
});

test("a receipt from another computer is refused, and one refusal sends nothing", async () => {
  const history = [write("w1", [cell("a", "1", "2")])];
  expect(await take(history, "elsewhere", ["a"])).toMatchObject({
    failure: {
      problem: "made-up.receipt-elsewhere",
      message: expect.stringContaining("Receipts stay on the computer that wrote them"),
    },
  });
  expect(await take(history, "w1", ["a", "never-written"])).toMatchObject({
    failure: { problem: "made-up.put-back-superseded" },
  });
});

test("a blank value goes back only when Revit said before the write that it can", async () => {
  const history = (canPutBack?: boolean) => [
    receipt("w1", [{ act: "write", value: cell("a", null, "2"), canPutBack }]),
  ];
  expect(await take(history(true), "w1", ["a"])).toMatchObject({ _tag: "Success" });
  for (const canPutBack of [false, undefined])
    expect(await take(history(canPutBack), "w1", ["a"])).toMatchObject({
      failure: {
        problem: "made-up.put-back-blank",
        message: expect.stringContaining("was blank; can't be put back"),
      },
    });
});

test("a put-back claims only what Revit holds afterwards", () => {
  const value = cell("a", "1", "2");
  const said = (current: WrittenCell["was"] | null) =>
    putBackWords(value, { putBack: true, current });
  expect(said(target("a", "1"))).toBe("Put back to 1.");
  expect(said(target("a", "1.5"))).toBe("Put back, but Revit kept 1.5 instead of 1.");
  expect(said(null)).toBe("Put back, but Revit could not read it back.");
});

test("an unclear answer from Revit is reported as unknown, never as done", async () => {
  const unclear = {
    stepId: "s1",
    outcome: { kind: "unknown", message: "Revit stopped answering." },
  } as unknown as StepDispatched;
  expect(await runEffect(Effect.result(stepResult(unclear)))).toMatchObject({
    failure: { problem: "step.unknown", message: "Revit stopped answering.", status: 503 },
  });
});

test("recovered steps, including an incomplete command, supersede only the proved put-backs", () => {
  const past = write("before", [cell("a", "1", "2"), cell("b", "3", "4")]);
  const late = receipt("restore", [
    { act: "put-back", value: cell("a", "1", "2"), answer: { putBack: true } },
    { act: "put-back", value: cell("b", "3", "4"), answer: { putBack: false } },
  ]);
  expect(
    listed([
      { ...late, state: "incomplete", result: null, error: "interrupted", status: 503 },
      past,
    ]),
  ).toEqual([["before", "b"]]);
});
