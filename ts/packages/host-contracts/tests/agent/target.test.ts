import { expect, it } from "vite-plus/test";
import { address, here, superseded } from "../../src/agent/reading.ts";
import {
  callTargetSchema,
  executionTargetSchema,
  locateInventoryDocument,
  resolveCallTarget,
  resolveDocumentAct,
  targetInventorySchema,
  type DocumentRequest,
} from "../../src/agent/target.ts";
import { documentActTargetSchema } from "../../src/agent/document-key.ts";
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
const read = { needs: "document", target: project } as const;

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
  expect(resolveCallTarget(read, fleet)).toEqual({
    kind: "resolved",
    target: { kind: "document", key: project.key, fence: projectRow.fence },
  });
  expect(resolveCallTarget(read, { kind: "ready", sessions: {} })).toEqual({
    kind: "choose",
    reason: "document-closed",
  });
  expect(
    resolveCallTarget(
      read,
      targetInventorySchema.parse({
        kind: "ready",
        sessions: { restarted: reopened },
      }),
    ),
  ).toEqual({
    kind: "resolved",
    target: { kind: "document", key: project.key, fence: fixtureFence({ openId: "reopened" }) },
  });
  expect(
    resolveCallTarget(
      read,
      targetInventorySchema.parse({
        kind: "ready",
        sessions: { first: ready(projectRow), second: reopened },
      }),
    ),
  ).toEqual({ kind: "choose", reason: "ambiguous" });
});

it("an unresolved inventory never proves closure", () => {
  expect(
    resolveCallTarget(read, {
      kind: "ready",
      sessions: {
        first: { kind: "checking" },
      },
    }),
  ).toEqual({ kind: "checking" });
  expect(resolveCallTarget(read, { kind: "failed", message: "Disconnected" })).toEqual({
    kind: "failed",
    message: "Disconnected",
  });
});

it.each(["document", "family-document", "project-document"] as const)(
  "%s requires the caller to name its key",
  (needs) => {
    expect(resolveCallTarget({ needs }, fleet)).toEqual({ kind: "choose", reason: "missing" });
  },
);

it("only resolves a document of the required kind", () => {
  expect(resolveCallTarget({ needs: "family-document", target: family }, fleet)).toMatchObject({
    kind: "resolved",
    target: { key: family.key, fence: familyRow.fence },
  });
  expect(resolveCallTarget({ needs: "family-document", target: project }, fleet)).toEqual({
    kind: "choose",
    reason: "wrong-document-kind",
  });
  expect(resolveCallTarget(read, fleet)).toMatchObject({
    kind: "resolved",
    target: { key: project.key },
  });
});

it("host work needs no Revit and bootstrap needs a session without a document", () => {
  expect(resolveCallTarget({ needs: "nothing" }, { kind: "failed", message: "offline" })).toEqual({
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
      target: { kind: "open", key: project.key },
    }).success,
  ).toBe(false);
});

it("a document execution target is a key, or a key with its fence, with an optional session", () => {
  const address = { kind: "document", key: project.key };
  expect(executionTargetSchema.parse(address)).toEqual(address);
  expect(
    executionTargetSchema.parse({ ...address, session: "first", fence: projectRow.fence }),
  ).toEqual({
    ...address,
    session: "first",
    fence: projectRow.fence,
  });
  // ADR 0060: `ref {session, openId}` is gone, alone or beside the key.
  const ref = fixtureDocumentKey("first/project-1");
  expect(executionTargetSchema.safeParse({ kind: "document", ref }).success).toBe(false);
  expect(executionTargetSchema.safeParse({ ...address, ref }).success).toBe(false);
  expect(
    executionTargetSchema.safeParse({ ...address, fence: projectRow.fence, ref }).success,
  ).toBe(false);
  expect(
    executionTargetSchema.safeParse({ kind: "document", fence: projectRow.fence }).success,
  ).toBe(false);
});

it("a record keyed before a reopen still resolves after it, and its old fence is refused", () => {
  const before = resolveCallTarget(read, fleet);
  if (
    before.kind !== "resolved" ||
    before.target.kind !== "document" ||
    !("fence" in before.target)
  )
    throw Error("expected an act target");
  // What a stored record keeps: the key as its address, the fence as exact-lifetime evidence.
  const record = {
    address: before.target.key,
    act: { key: before.target.key, fence: before.target.fence },
  };
  const reopenedRow = {
    ...projectRow,
    openId: "reopened",
    fence: fixtureFence({ openId: "reopened" }),
  };
  const after = targetInventorySchema.parse({
    kind: "ready",
    sessions: { restarted: ready(reopenedRow) },
  });
  expect(locateInventoryDocument(record.address, after)).toEqual({
    session: "restarted",
    doc: reopenedRow,
  });
  expect(resolveDocumentAct(record.act, [reopenedRow])).toEqual({ kind: "stale-fence" });
  expect(resolveDocumentAct(record.act, [projectRow])).toMatchObject({ kind: "resolved" });
});

it("an act with a key but no fence refuses", () => {
  expect(documentActTargetSchema.safeParse({ key: project.key }).success).toBe(false);
  const unfenced = { ...projectRow, fence: null };
  // A row that has not published its fence resolves no act, and is never read as closed.
  expect(
    resolveCallTarget(
      read,
      targetInventorySchema.parse({
        kind: "ready",
        sessions: { first: { kind: "ready", values: [unfenced] } },
      }),
    ),
  ).toEqual({ kind: "checking" });
  expect(resolveDocumentAct({ key: project.key, fence: projectRow.fence }, [unfenced])).toEqual({
    kind: "stale-fence",
  });
});

it("a duplicate key refuses and never settles on the first match", () => {
  const twice = targetInventorySchema.parse({
    kind: "ready",
    sessions: {
      first: ready(projectRow),
      second: ready({ ...projectRow, openId: "other", fence: fixtureFence({ openId: "other" }) }),
    },
  });
  expect(locateInventoryDocument(project.key, twice)).toBeNull();
  expect(resolveCallTarget(read, twice)).toEqual({
    kind: "choose",
    reason: "ambiguous",
  });
  expect(
    resolveDocumentAct({ key: project.key, fence: projectRow.fence }, [projectRow, projectRow]),
  ).toEqual({
    kind: "ambiguous",
  });
});

it("a named session selects within its roster and never follows the key to a restarted session", () => {
  const request = { ...read, target: { ...project, session: "first" } };
  const resolve = (sessions: unknown) =>
    resolveCallTarget(request, targetInventorySchema.parse({ kind: "ready", sessions }));
  expect(resolve({ first: ready(projectRow), second: ready(projectRow) })).toEqual({
    kind: "resolved",
    target: { ...request.target, fence: projectRow.fence },
  });
  expect(resolve({ first: ready(projectRow, projectRow) })).toEqual({
    kind: "choose",
    reason: "ambiguous",
  });
  expect(resolve({ restarted: ready(projectRow) })).toEqual({
    kind: "choose",
    reason: "document-closed",
  });
});
