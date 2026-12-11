import { expect, expectTypeOf, test } from "vite-plus/test";
import { z } from "zod";
import type { OpRequestOf } from "../operation-types.ts";
import { contract, handle, native, type CommandHandle, type InputOf } from "./handle.ts";
import { minted } from "./command-handle.ts";

test("handle() mints a command from the generated table, with its plan when it is a sealed write", () => {
  const apply = handle("rooms.partition");
  expect(apply).toMatchObject({ key: "rooms.partition", effect: "ModelWrite", via: "command" });
  expect(apply.plan.key).toBe("rooms.partition.preview");
  expect(["Read", "TransactRead"]).toContain(apply.plan.effect);
  expect(handle("rooms.partition")).toBe(apply);
  expect(apply[minted]).toBe(true);
  expect(Object.isFrozen(apply)).toBe(true);
  expectTypeOf(apply.effect).toEqualTypeOf<"ModelWrite">();
  // A verb declaration demands `present` exactly when the handle carries a plan.
  expectTypeOf(apply).toExtend<{ plan: object }>();
  expectTypeOf(handle("rooms.partition.preview")).not.toExtend<{ plan: object }>();
  expect("plan" in handle("rooms.partition.preview")).toBe(false);
});

test("handle() mints a pe-api route key and a raw native key, and the door reads the transport from `via`", () => {
  const cancel = handle("action.cancel");
  expect(cancel).toMatchObject({
    key: "action.cancel",
    effect: "SessionWrite",
    via: { route: "action.cancel" },
  });
  expectTypeOf(cancel).toExtend<CommandHandle<"action.cancel">>();
  const raw = handle("ducts.apply");
  expect(raw).toMatchObject({ key: "ducts.apply", effect: "ModelWrite", via: "command" });
  expectTypeOf<InputOf<typeof raw>>().toEqualTypeOf<OpRequestOf<"ducts.apply">>();
  const local = handle("host.shell.open");
  expectTypeOf<InputOf<typeof local>>().toEqualTypeOf<OpRequestOf<"host.shell.open">>();
});

test("handle() refuses a key in neither table", () => {
  // @ts-expect-error not a command and not a route
  expect(() => handle("nope.never")).toThrow("No command or route: nope.never");
});

test("native() mints a catalog Read with its catalog axes and refuses a write", () => {
  const options = native("revit.catalog.field-options");
  expect(options.key).toBe("revit.catalog.field-options");
  expect(options.axes.effect).toBe("Read");
  // Its output is the stateless answer around its data; the retired publication envelope refuses.
  const answer = { seq: 0, deps: [], ranOn: { kind: "fixture", name: "t" }, evaluation: "e" };
  // Only the catalog's data can refuse: every envelope field is the stateless answer's.
  const refusal = options.output.safeParse({ ...answer, value: 7 });
  expect(refusal.error?.issues.map((issue) => issue.path[0])).toEqual(["value"]);
  expect(
    options.output.safeParse({ key: "k", generation: 0, version: 1, state: "current", value: null })
      .success,
  ).toBe(false);
  expect(native("revit.catalog.field-options")).toBe(options);
  // @ts-expect-error a ModelWrite leaf is not a catalog Read
  expect(() => native("ducts.apply")).toThrow("Not a catalog Read: ducts.apply");
});

test("contract() joins its axes from what it uses: effect max, cost max, touches union", () => {
  const data = z.object({ rows: z.array(z.string()) });
  const alone = contract("probe.alone", { input: z.null(), data, uses: [] });
  expect(alone.axes).toEqual({
    subject: "Document",
    touches: ["Metadata"],
    effect: "Read",
    cost: "Cheap",
    cardinality: "One",
  });
  expect(alone.keyedBy).toEqual({});
  const rehearsal = native("ducts.heal.preview");
  const read = native("revit.catalog.field-options");
  const joined = contract("probe.joined", {
    input: z.null(),
    data,
    uses: [alone, "revit.catalog.field-options", "ducts.heal.preview"],
    keyedBy: { rows: { kind: "UniqueId" } },
    demand: "explicit",
  });
  expect(joined.axes.effect).toBe("TransactRead");
  expect(joined.axes.rollsBack).toBe(true);
  const order = ["Cheap", "Bounded", "Expensive", "Mutation"];
  expect(order.indexOf(joined.axes.cost)).toBe(
    Math.max(...[rehearsal, read].map((use) => order.indexOf(use.axes.cost))),
  );
  expect(new Set(joined.axes.touches)).toEqual(
    new Set(["Metadata", ...rehearsal.axes.touches, ...read.axes.touches]),
  );
  expect(joined).toMatchObject({ keyedBy: { rows: { kind: "UniqueId" } }, demand: "explicit" });
  const answer = {
    value: { rows: ["a"] },
    seq: 0,
    deps: [],
    ranOn: { kind: "fixture", name: "t" },
    evaluation: "e",
  };
  expect(joined.output.parse(answer).value.rows).toEqual(["a"]);
  expect(
    joined.output.safeParse({
      ...answer,
      value: { rows: [1] },
    }).success,
  ).toBe(false);
});
