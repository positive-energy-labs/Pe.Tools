import { expect, it } from "vite-plus/test";
import { address, here, superseded } from "../src/reading.ts";
import {
  callTargetSchema,
  executionTargetSchema,
  resolveCallTarget,
  targetInventorySchema,
  type DocumentRequest,
} from "../src/target.ts";
import { fixtureDocumentKey, fixtureFence } from "./document-fixture.ts";

const project = {
  kind: "document",
  key: fixtureDocumentKey("project:file:c:/fixtures/projecta.rvt"),
} satisfies DocumentRequest;
const family = {
  kind: "document",
  key: fixtureDocumentKey("family:unsaved:independent-draft"),
} satisfies DocumentRequest;
const projectRow = {
  openId: "project-1",
  key: project.key,
  fence: fixtureFence({ openId: "project-1" }),
  address: null,
  kind: "project",
} as const;
const familyRow = {
  openId: "family-1",
  key: family.key,
  fence: fixtureFence({ openId: "family-1" }),
  address: null,
  kind: "family",
} as const;
const ready = (
  ...values: (
    | typeof projectRow
    | typeof familyRow
    | (Omit<typeof projectRow, "openId"> & { openId: string })
  )[]
) => ({ kind: "ready", values }) as const;
const fleet = targetInventorySchema.parse({
  kind: "ready",
  sessions: { first: ready(projectRow, familyRow) },
});
const read = { needs: "document" } as const;

it.each([
  ["C:\\Fixtures\\projectA.rvt", "c:/fixtures/projectA.rvt"],
  ["\\\\server\\Models\\projectA.rvt", "\\\\SERVER\\models\\projectA.rvt"],
  ["f2933e8d-9e16-4bf4-b9ca-484f461e4563", "F2933E8D-9E16-4BF4-B9CA-484F461E4563"],
])("legacy native address metadata compares spelling consistently: %s", (first, second) => {
  const at = address(first);
  const requested = address(second);
  const value = { reading: { at, version: "1", observedAt: "2026-09-08T00:00:00.000Z" } };
  expect(here(value, requested)).toBe(value);
  expect(superseded(value.reading, { ...value.reading, at: requested, version: "2" })).toBe(true);
});

it("a saved key remains readable across restart and refuses duplicate live instances", () => {
  const reopened = ready({
    ...projectRow,
    openId: "reopened",
    fence: fixtureFence({ openId: "reopened" }),
  });
  expect(resolveCallTarget(read, [project], fleet)).toMatchObject({
    kind: "resolved",
    target: { key: project.key, ref: { session: "first", openId: "project-1" } },
  });
  expect(resolveCallTarget(read, [project], { kind: "ready", sessions: {} })).toEqual({
    kind: "choose",
    reason: "document-closed",
  });
  expect(
    resolveCallTarget(
      read,
      [project],
      targetInventorySchema.parse({
        kind: "ready",
        sessions: { restarted: reopened },
      }),
    ),
  ).toMatchObject({
    kind: "resolved",
    target: { key: project.key, ref: { session: "restarted", openId: "reopened" } },
  });
  expect(
    resolveCallTarget(
      read,
      [project],
      targetInventorySchema.parse({
        kind: "ready",
        sessions: { first: ready(projectRow), second: reopened },
      }),
    ),
  ).toEqual({ kind: "choose", reason: "ambiguous" });
});

it("an unresolved inventory never proves closure", () => {
  expect(
    resolveCallTarget(read, [project], {
      kind: "ready",
      sessions: {
        first: { kind: "checking" },
      },
    }),
  ).toEqual({ kind: "checking" });
  expect(resolveCallTarget(read, [project], { kind: "failed", message: "Disconnected" })).toEqual({
    kind: "failed",
    message: "Disconnected",
  });
});

it("an override picks one key and preserves the thread default", () => {
  expect(resolveCallTarget(read, [project, family], fleet)).toEqual({
    kind: "choose",
    reason: "several-targets",
  });
  expect(
    resolveCallTarget({ needs: "family-document", target: family }, [project], fleet),
  ).toMatchObject({
    kind: "resolved",
    target: { key: family.key, ref: { openId: "family-1" } },
  });
  expect(resolveCallTarget({ needs: "family-document" }, [project], fleet)).toEqual({
    kind: "choose",
    reason: "wrong-document-kind",
  });
  expect(resolveCallTarget(read, [project], fleet)).toMatchObject({
    kind: "resolved",
    target: { key: project.key },
  });
});

it("host work needs no Revit and bootstrap needs a session without a document", () => {
  expect(
    resolveCallTarget({ needs: "nothing" }, [], { kind: "failed", message: "offline" }),
  ).toEqual({
    kind: "resolved",
    target: { kind: "host" },
  });
  expect(callTargetSchema.parse({ needs: "session", target: { id: "4242" } })).toEqual({
    needs: "session",
    target: { id: "4242" },
  });
  expect(callTargetSchema.safeParse({ needs: "session" }).success).toBe(true);
  for (const target of ["session:dev", "4242", { id: "dev", pid: 42 }, { pid: 0 }])
    expect(callTargetSchema.safeParse({ needs: "session", target }).success).toBe(false);
  expect(callTargetSchema.safeParse({ needs: "nothing", target: family }).success).toBe(false);
  expect(
    callTargetSchema.safeParse({
      needs: "document",
      target: {
        kind: "open",
        ref: {
          session: "first",
          openId: "project-1",
        },
      },
    }).success,
  ).toBe(false);
});

it("a document execution target carries a complete act or only an open reference", () => {
  const ref = { session: "first", openId: "project-1" };
  const target = { kind: "document", ref };
  expect(executionTargetSchema.safeParse(target).success).toBe(true);
  expect(executionTargetSchema.safeParse({ ...target, key: project.key }).success).toBe(false);
  expect(executionTargetSchema.safeParse({ ...target, fence: projectRow.fence }).success).toBe(
    false,
  );
  expect(
    executionTargetSchema.safeParse({ ...target, key: project.key, fence: projectRow.fence })
      .success,
  ).toBe(true);
});
