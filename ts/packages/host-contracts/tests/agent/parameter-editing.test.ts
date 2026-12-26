import { expect, test } from "vite-plus/test";
import {
  canonicalTargetKey,
  cellEditRequestSchema,
  cellEditVersion,
  cellTargetId,
  documentKeySchema,
  parameterValuesDocSchema,
  parameterValuesWork,
  scheduleGridSnapshotSchema,
} from "../../src/agent/index.ts";
import { stateCells } from "../../src/agent/slots/sheet.ts";
import { sheetCommands } from "../../src/agent/slots/sheet-command.ts";
import { nativeRequestSchema, nativeResponseSchema } from "../../src/native-schemas.ts";
import { latestWritten } from "../../src/put-back.ts";

const target = {
  ownerKind: "element-type",
  stableTargetId: "fan-type",
  parameterId: 900,
  scope: "type",
} as const;
const key = canonicalTargetKey(target);
const observed = {
  elementId: 42,
  uniqueId: target.stableTargetId,
  parameterId: target.parameterId,
  scope: target.scope,
  documentKey: "project-a",
  identity: {
    key: "parameter-element:900",
    kind: "ParameterElement",
    name: "Flow",
    parameterElementId: 900,
  },
  storageType: "Double",
  isReadOnly: false,
  hasValue: true,
  rawValue: "500",
  specTypeId: "flow",
  displayUnit: { specTypeId: "flow", typeId: "cfm" },
} as const;
const work = {
  key: parameterValuesWork(documentKeySchema.parse(observed.documentKey)),
  revision: 1,
};

test("one canonical Work cell carries native evidence and exactly one value or clear", () => {
  const doc = (edit: unknown, id = key, basis: unknown = observed) => ({
    targets: { [id]: { target, name: "Flow", observed: basis, edit } },
  });
  const binding = scheduleGridSnapshotSchema.shape.rows.element.shape.bindings.unwrap().element;
  const read = binding.parse({ columnNumber: 1, storageType: "Double", targets: [observed] });
  expect(read.targets).toEqual([observed]);
  expect(binding.safeParse({ ...read, targets: [{ ...observed, scope: "row" }] }).success).toBe(
    false,
  );
  const value = { value: { value: "450", unit: "cfm" }, by: "pea" };
  const clear = { delete: true, by: "human" };
  for (const edit of [value, clear, null])
    expect(parameterValuesDocSchema.parse(doc(edit))).toEqual(doc(edit));
  const mismatch = doc(value, key, { ...observed, uniqueId: "other" });
  expect(parameterValuesDocSchema.safeParse(mismatch).success).toBe(false);
  for (const invalid of [doc({ ...value, ...clear }), doc({ by: "pea" }), doc(clear, "wrong")])
    expect(parameterValuesDocSchema.safeParse(invalid).success).toBe(false);
});

test("a gesture distinguishes dropping, clearing and reviewing an exact suggestion", () => {
  const cell = { at: "parameter", canonical: target } as const;
  expect(cellTargetId(cell)).toBe(key);
  const edit = { by: "pea", value: 450, gesture: "a" } as const;
  const version = cellEditVersion(edit);
  const [served] = stateCells(
    {
      draft: true,
      bindings: {
        flow: {
          domain: { kind: "number" },
          home: { at: "parameter", parameter: "Flow" },
          per: "subject",
        },
      },
    },
    { rows: ["fan"], work: { flow: { fan: { edit } } } },
  );
  expect(served?.pending?.expectedVersion).toBe(version);
  expect(cellEditVersion({ gesture: "a", value: 450, by: "pea" })).toBe(version);
  expect(cellEditVersion({ gesture: "b", value: 450, by: "pea" })).not.toBe(version);
  const request = {
    seen: [work],
    into: { kind: "alternative", id: "12345678-4321-4123-a123-123456789012" },
    meta: { surface: { kind: "route", id: "sheet" }, gestureId: "gesture" },
  };
  for (const write of [
    { clear: true },
    { drop: true },
    { review: "accept", expectedVersion: version },
  ]) {
    const input = { ...request, edits: [{ target: cell, ...write }] };
    expect(cellEditRequestSchema.parse(input)).toEqual(input);
  }
  expect(
    cellEditRequestSchema.safeParse({
      ...request,
      edits: [{ target: cell, clear: true, drop: true }],
    }).success,
  ).toBe(false);
});

test("sheet selects the same keys for plan and apply and preserves zero versus unknown reach", () => {
  expect(sheetCommands["sheet.written"].input.parse({})).toEqual({});
  for (const command of [sheetCommands["sheet.plan-put-back"], sheetCommands["sheet.put-back"]]) {
    expect(command.input.parse({ work })).toEqual({ work });
    expect(command.input.safeParse({ work, targets: [key] }).success).toBe(false);
  }
  for (const command of [sheetCommands["sheet.plan"], sheetCommands["sheet.apply"]]) {
    expect(command.input.parse({ work, targets: [key] }).targets).toEqual([key]);
    expect(command.input.safeParse({ work, targets: [] }).success).toBe(false);
    expect(command.input.parse({ work })).toEqual({ work });
  }
  const types = [
    { uniqueId: "unused", name: "A", affectedCount: 0, placedUniqueIds: [] },
    { uniqueId: "unknown", name: "B", affectedCount: null, uncounted: "Unavailable" },
  ];
  expect(sheetCommands["sheet.plan"].result.shape.types.parse(types)).toEqual(types);
  const request = {
    edits: [{ elementId: 42, expected: observed, clear: true }],
    atomic: true,
    expectedDocumentKey: observed.documentKey,
  };
  expect(nativeRequestSchema("revit.apply.parameter-values").parse(request)).toMatchObject(request);
  const data = {
    documentKey: observed.documentKey,
    applied: 0,
    dryRun: true,
    types,
    results: [{ index: 0, ok: false, code: "cannot-clear" }],
  };
  expect(nativeResponseSchema("revit.detail.parameter-values").parse(data)).toMatchObject(data);
});

test("latest written values stay distinct across documents and owner scopes", () => {
  const writes = [
    observed,
    { ...observed, documentKey: "project-b" },
    { ...observed, scope: "instance" },
    observed,
  ];
  const receipts = [{ id: "r", startedAt: "now", steps: [{ state: "succeeded" as const }] }];
  expect(
    latestWritten(receipts, () =>
      writes.map((wrote) => ({
        act: "write" as const,
        value: { was: wrote, wrote },
      })),
    ),
  ).toHaveLength(3);
});
