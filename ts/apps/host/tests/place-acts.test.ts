import {
  documentKeySchema,
  documentLineageEventSchema,
  PLACE_FIELDS_MAX,
  placesFileSchema,
  shellActSchema,
  type DocumentKey,
  type PlaceAct,
} from "@pe/agent-contracts";
import { DOCUMENT_KEY_MAX } from "../../../packages/agent-contracts/src/document-key.ts";
import { describe, expect, test } from "vite-plus/test";
import { createShellState, type ShellState } from "../src/shell-state.ts";

/**
 * The host's Place acts (`PlaceStore.tla`, HostApplies) and the review findings each rule closes.
 * Every act names a Place by id and carries no row; the row is the one store of its fields.
 */
const A = documentKeySchema.parse("project:file:A");
const B = documentKeySchema.parse("project:file:B");
const A2 = documentKeySchema.parse("project:file:A2");
const fence = (key: string) => ({ incarnationId: "revit", openId: key, keyEpoch: 0 });
const P = "94605661-b0f5-4b6c-9169-ade6c9a4e928";
const Q = "0b6e7a40-9f0e-4b55-8b1f-1f0b8a3f5e11";
const at = "2026-11-30T12:00:00.000Z";
const system = (id: string) => JSON.stringify({ kind: "ids", ids: [`system-name:${id}`] });

function host() {
  let persisted = 0;
  const shell = createShellState({
    incarnation: 1,
    initial: { places: { places: [] }, lineage: {}, selected: null, delivered: {}, seen: {} },
    persist: () => void persisted++,
    admittedRoutes: () => [{ key: "plans", address: "/plans" }],
  });
  return { shell, persisted: () => persisted };
}
const roster = (keys: readonly DocumentKey[], lineage: unknown[] = []) => ({
  documents: keys.map((key) => ({ key, fence: fence(key) })),
  sessions: { sessions: [] },
  lineage: lineage.map((event) => documentLineageEventSchema.parse(event)),
});
const saveAs = (seq: number, fromKey: DocumentKey, toKey: DocumentKey) => ({
  lineageId: `save-${seq}`,
  seq,
  incarnationId: "revit",
  kind: "save-as",
  fromKey,
  toKey,
  fromFence: fence(fromKey),
  toFence: fence(toKey),
});
type PlaceActBody<T = PlaceAct> = T extends PlaceAct ? Omit<T, "reads"> : never;
const act = (shell: ShellState, body: PlaceActBody) =>
  shell.act(shellActSchema.parse({ ...body, reads: {} }));
const rows = (shell: ShellState) => {
  const frame = shell.read().Places;
  return placesFileSchema.parse(frame.outcome.kind === "success" && frame.outcome.value).places;
};
const open = (shell: ShellState, fields?: Record<string, string>, id = P, document = A) =>
  act(shell, { kind: "open-place", id, route: "duct-systems", document, work: null, fields, at });
const patch = (
  shell: ShellState,
  on: DocumentKey | null,
  basis: number,
  fields: Record<string, string | null>,
) => act(shell, { kind: "patch-place", id: P, on, basis, patch: fields, at });

test("an opener stores fields by name, never a link, and finds its Place again", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  expect(open(shell, { system: system("S1") })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)).toEqual([
    {
      id: P,
      route: "duct-systems",
      document: A,
      work: null,
      fields: { system: system("S1") },
      at,
    },
  ]);
  // A bare opener on the same binding, or one naming fields that Place holds, shows that Place.
  expect(open(shell, undefined, Q)).toMatchObject({ place: { id: P } });
  expect(open(shell, { system: system("S1") }, Q)).toMatchObject({ place: { id: P } });
  // One naming other values seeds a new Place and never changes the one that stands.
  const R = "33333333-3333-4333-8333-333333333333";
  expect(open(shell, { system: system("S2") }, R)).toMatchObject({ place: { id: R } });
  expect(rows(shell).map(({ id, fields }) => [id, fields])).toEqual([
    [P, { system: system("S1") }],
    [R, { system: system("S2") }],
  ]);
  // Another document is another binding: another Place.
  expect(open(shell, undefined, Q, B)).toMatchObject({ place: { id: Q, document: B } });
});

test("review 5 finding 3: an opener names only a document the roster holds", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  expect(open(shell, undefined, P, B)).toEqual({ kind: "refused", reason: "closed" });
  // The key is bounded by its own schema; the fields by theirs (review 4 finding 5).
  const long = "x".repeat(DOCUMENT_KEY_MAX + 1);
  expect(documentKeySchema.safeParse(long).success).toBe(false);
  // An act whose fields exceed the bound never reaches the host's reducer.
  const big = { encoding: JSON.stringify("y".repeat(PLACE_FIELDS_MAX)) };
  expect(() => open(shell, big)).toThrow(/at most 8192/);
  expect(rows(shell)).toEqual([]);
});

test("a Place on no document keeps its fields until a move gives it one", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  // A fixture's Place has no host document; its document-owned fields are still its own.
  act(shell, {
    kind: "open-place",
    id: P,
    route: "duct-systems",
    document: null,
    work: null,
    fields: { system: system("S1"), contextRadiusFt: "15" },
    at,
  });
  expect(rows(shell)[0]!.fields).toEqual({ system: system("S1"), contextRadiusFt: "15" });
  expect(patch(shell, null, 0, { system: system("S2") })).toMatchObject({ kind: "place-saved" });
  // The move onto A resets what a document owns.
  act(shell, { kind: "retarget-place", id: P, document: A, at });
  expect(rows(shell)[0]).toMatchObject({ document: A, fields: { contextRadiusFt: "15" } });
});

test("a patch changes only the named fields, on the document the person saw", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { system: system("S1"), contextRadiusFt: "15" });
  expect(patch(shell, A, 0, { contextRadiusFt: "40" })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)[0]!.fields).toEqual({ system: system("S1"), contextRadiusFt: "40" });
  // A field at its default is absent; null resets it.
  expect(patch(shell, A, 0, { contextRadiusFt: null })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)[0]!.fields).toEqual({ system: system("S1") });
  // A window key is never a field.
  expect(patch(shell, A, 0, { facing: "settings" })).toMatchObject({
    reason: "invalid-place-link",
  });
});

test("cold read BlindPatch: a patch made on A is refused once the Place moved to B", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { system: system("S-A") });
  expect(act(shell, { kind: "retarget-place", id: P, document: B, at })).toMatchObject({
    kind: "place-saved",
  });
  expect(patch(shell, A, 0, { system: system("S-A2") })).toEqual({
    kind: "refused",
    reason: "moved",
  });
  expect(rows(shell)[0]).toMatchObject({ document: B, fields: {} });
});

test("ruling 5: a move resets the old document's fields and keeps the window's", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { system: system("S-A"), contextRadiusFt: "15", selected: "[]" });
  act(shell, { kind: "retarget-place", id: P, document: B, at });
  expect(rows(shell)[0]).toMatchObject({ document: B, fields: { contextRadiusFt: "15" } });
  // Back on A, nothing was remembered.
  act(shell, { kind: "retarget-place", id: P, document: A, at });
  expect(rows(shell)[0]).toMatchObject({ document: A, fields: { contextRadiusFt: "15" } });
  expect(act(shell, { kind: "retarget-place", id: P, document: A2, at })).toEqual({
    kind: "refused",
    reason: "closed",
  });
});

test("review 3 finding 10: Duplicate copies the row as the host holds it", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { system: system("S1") });
  act(shell, { kind: "retarget-place", id: P, document: B, at });
  expect(act(shell, { kind: "duplicate-place", id: P, copy: Q, at })).toMatchObject({
    place: { id: Q, document: B },
  });
});

test("a patch on a closed Place is refused, where the person sees it (review 5 finding 4)", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  open(shell);
  expect(act(shell, { kind: "close-place", id: P })).toMatchObject({ kind: "place-closed" });
  expect(patch(shell, A, 0, { contextRadiusFt: "40" })).toEqual({
    kind: "refused",
    reason: "missing",
  });
});

describe("Save As", () => {
  test("renames one column, and a patch made before it follows the rename", async () => {
    const { shell } = host();
    await shell.ingest(roster([A, B]));
    open(shell, { system: system("S1") });
    await shell.ingest(roster([A2, B], [saveAs(1, A, A2)]), async (_moves, install) => install());
    expect(rows(shell)[0]).toMatchObject({ document: A2, fields: { system: system("S1") } });
    // Made on A before the window saw the Save As (basis 0): saved on A2.
    expect(patch(shell, A, 0, { contextRadiusFt: "40" })).toMatchObject({ kind: "place-saved" });
  });

  test("review 5 finding 2: an edit on a reopened source path is not taken for a move", async () => {
    const { shell } = host();
    await shell.ingest(roster([A, B]));
    await shell.ingest(roster([A2, B], [saveAs(1, A, A2)]), async (_moves, install) => install());
    await shell.ingest(roster([A, A2, B], [saveAs(1, A, A2)]));
    open(shell, { system: system("S1") });
    // The window had seen the one Save As (basis 1): A is A.
    expect(patch(shell, A, 1, { system: system("S9") })).toMatchObject({ kind: "place-saved" });
    expect(rows(shell)[0]).toMatchObject({ document: A, fields: { system: system("S9") } });
  });

  test("review 4 finding 2: an act made during a Save As is held and then run", async () => {
    const { shell } = host();
    await shell.ingest(roster([A, B]));
    open(shell, { system: system("S1") });
    let finish!: () => void;
    const moving = shell.ingest(
      roster([A2, B], [saveAs(1, A, A2)]),
      (_moves, install) =>
        new Promise<void>((done) => {
          finish = () => {
            install();
            done();
          };
        }),
    );
    expect(patch(shell, A, 0, { contextRadiusFt: "40" })).toEqual({ kind: "held" });
    const answered = shell.answer(
      shellActSchema.parse({
        kind: "patch-place",
        reads: {},
        id: P,
        on: A,
        basis: 0,
        patch: { contextRadiusFt: "40" },
        at,
      }),
    );
    finish();
    await moving;
    expect(await answered).toMatchObject({ kind: "place-saved", place: { document: A2 } });
    expect(rows(shell)[0]!.fields).toEqual({ system: system("S1"), contextRadiusFt: "40" });
  });
});

test("review 3 finding 1: a commit the stored schema would reject is refused and not persisted", async () => {
  const { shell, persisted } = host();
  await shell.ingest(roster([A]));
  const before = persisted();
  // Thirteen Places: the twelfth is the limit, so the file never holds a list the reader rejects.
  for (let n = 0; n < 13; n++)
    act(shell, {
      kind: "open-place",
      id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      route: "plans",
      document: null,
      work: `w${n}`,
      at,
    });
  expect(rows(shell)).toHaveLength(12);
  expect(persisted() - before).toBe(12);
});
