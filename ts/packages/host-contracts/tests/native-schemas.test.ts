import { registrations } from "../scripts/registrations.ts";
import { expect, test } from "vite-plus/test";
import { hostOpCatalog } from "../generated/host-catalog.generated.ts";
import {
  generatedJsonSchema,
  nativeRequestSchema,
  nativeResponseSchema,
} from "../src/native-schemas.ts";

const ROOM_UID = "12345678-1234-1234-1234-1234567890ab-00000001";

const foundryChanges = [
  { section: "parameters", key: "Width", kind: "add", before: null, after: "10" },
  { section: "parameters", key: "Legacy", kind: "delete", before: "10", after: null },
  { section: "parameters", key: "Note", kind: "update", before: null, after: "ready" },
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isNullBranch = (branch: unknown): boolean => isRecord(branch) && branch.type === "null";

test("families.plan response accepts added, deleted, and updated-from-null changes", () => {
  const schema = nativeResponseSchema("families.plan");
  const results = foundryChanges.map((change) => ({
    kind: change.kind,
    ok: schema.safeParse({
      families: [
        {
          familyId: 101,
          familyName: "Supply Diffuser",
          planHash: "abc123",
          changes: [change],
          runEffects: [],
          refusals: [],
          warnings: [],
        },
      ],
      diagnostics: [],
    }).success,
  }));
  expect(results).toEqual([
    { kind: "add", ok: true },
    { kind: "delete", ok: true },
    { kind: "update", ok: true },
  ]);
});

test("families.apply response accepts added, deleted, and updated-from-null residue changes", () => {
  const schema = nativeResponseSchema("families.apply");
  const results = foundryChanges.map((change) => ({
    kind: change.kind,
    ok: schema.safeParse({
      receipts: [
        {
          familyId: 101,
          familyName: "Supply Diffuser",
          success: true,
          converged: false,
          residue: [change],
          errors: [],
        },
      ],
      diagnostics: [],
    }).success,
  }));
  expect(results).toEqual([
    { kind: "add", ok: true },
    { kind: "delete", ok: true },
    { kind: "update", ok: true },
  ]);
});

test("rooms.write response accepts a cleared cell value", () => {
  const parsed = nativeResponseSchema("rooms.write").safeParse({
    cells: [{ uniqueId: ROOM_UID, field: "people", value: null }],
  });
  expect(parsed.success).toBe(true);
  if (parsed.success) expect(parsed.data.cells[0]?.value).toBeNull();
});

test("scripting.execute accepts null request input and null response data", () => {
  const req = nativeRequestSchema("scripting.execute").safeParse({ input: null });
  const res = nativeResponseSchema("scripting.execute").safeParse({
    status: "Succeeded",
    output: "",
    diagnostics: [],
    revitVersion: "2026",
    targetFramework: "net8.0-windows",
    executionId: "exec-1",
    data: null,
  });
  expect({ request: req.success, response: res.success }).toEqual({
    request: true,
    response: true,
  });
});

test("every nullable branch across all generated request and response schemas accepts null", () => {
  const failures: string[] = [];
  let checked = 0;

  for (const op of hostOpCatalog) {
    for (const [side, json] of [
      ["request", op.requestSchemaJson],
      ["response", op.responseSchemaJson],
    ] as const) {
      const root: unknown = JSON.parse(json);
      if (!isRecord(root)) continue;
      const base = {
        ...(typeof root.$schema === "string" ? { $schema: root.$schema } : {}),
        ...(isRecord(root.definitions) ? { definitions: root.definitions } : {}),
      };
      const walk = (node: unknown, path: string) => {
        if (!isRecord(node)) return;
        const offersNull =
          (Array.isArray(node.oneOf) && node.oneOf.some(isNullBranch)) ||
          (Array.isArray(node.anyOf) && node.anyOf.some(isNullBranch)) ||
          (Array.isArray(node.type) && node.type.includes("null"));
        if (offersNull) {
          checked += 1;
          const parsed = generatedJsonSchema({ ...base, ...node }).safeParse(null);
          if (!parsed.success) failures.push(`${op.key} (${side}) ${path}`);
        }
        for (const [key, value] of Object.entries(node)) {
          if (Array.isArray(value))
            value.forEach((item, index) => walk(item, `${path}.${key}[${index}]`));
          else if (isRecord(value)) walk(value, `${path}.${key}`);
        }
      };
      walk(root, "$");
    }
  }

  expect(checked).toBeGreaterThan(0);
  expect(failures).toEqual([]);
});

test("a nullable branch still refuses a value of the wrong type", () => {
  const stringOrNull = generatedJsonSchema({
    oneOf: [{ type: "string" }, { type: "null" }],
  });
  expect(stringOrNull.safeParse(null).success).toBe(true);
  expect(stringOrNull.safeParse("ok").success).toBe(true);
  expect(stringOrNull.safeParse(123).success).toBe(false);
  expect(stringOrNull.safeParse(true).success).toBe(false);
  expect(stringOrNull.safeParse({}).success).toBe(false);

  const refOrNull = generatedJsonSchema({
    $schema: "http://json-schema.org/draft-04/schema#",
    definitions: {
      Tag: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: { name: { type: "string" } },
      },
    },
    oneOf: [{ type: "null" }, { $ref: "#/definitions/Tag" }],
  });
  expect(refOrNull.safeParse(null).success).toBe(true);
  expect(refOrNull.safeParse({ name: "A" }).success).toBe(true);
  expect(refOrNull.safeParse(42).success).toBe(false);
  expect(refOrNull.safeParse("A").success).toBe(false);
  expect(refOrNull.safeParse({ name: 1 }).success).toBe(false);
  expect(refOrNull.safeParse({}).success).toBe(false);

  const roomsWriteReq = nativeRequestSchema("rooms.write");
  expect(roomsWriteReq.safeParse({ regions: [], replacing: null }).success).toBe(true);
  expect(roomsWriteReq.safeParse({ regions: [], replacing: 42 }).success).toBe(false);
  expect(roomsWriteReq.safeParse({ regions: [], replacing: { owner: 1 } }).success).toBe(false);
});

test("oneOf without a null branch still requires exactly one matching branch", () => {
  const exclusive = generatedJsonSchema({
    oneOf: [
      { type: "object", required: ["a"], properties: { a: { type: "number" } } },
      { type: "object", required: ["b"], properties: { b: { type: "number" } } },
    ],
  });
  expect(exclusive.safeParse({ a: 1 }).success).toBe(true);
  expect(exclusive.safeParse({ b: 2 }).success).toBe(true);
  expect(exclusive.safeParse({ a: 1, b: 2 }).success).toBe(false);
  expect(exclusive.safeParse({}).success).toBe(false);
});

test("every C# registration has exactly one matching operation and access level", () => {
  const add = 'members.Add(Ops.Apply, requiresVia: true, writes: ["projectHome"]);';
  const op = { key: "apply", member: "cs:Pe.Ops.Apply", internal: true };
  expect(registrations(add, [op]).get(op.key)).toEqual(["projectHome"]);
  expect(() => registrations(add + "\nmembers.Add(Ops.Retired);", [op])).toThrow("Ops.Retired");
  expect(() => registrations(add + add, [op])).toThrow("Duplicate");
  expect(() => registrations(add, [op, op])).toThrow(op.member);
  expect(() => registrations(add, [{ ...op, internal: false }])).toThrow(op.member);
});
