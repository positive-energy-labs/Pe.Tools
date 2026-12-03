import {
  documentKeySchema,
  documentLineageEventSchema,
  PLACE_FIELDS_MAX,
  placeField,
  placesFileSchema,
  shellActSchema,
  type DocumentKey,
  type JsonValue,
  type PlaceAct,
} from "@pe/agent-contracts";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { DOCUMENT_KEY_MAX } from "../../../packages/agent-contracts/src/document-key.ts";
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
// Space: `hidden` belongs to the document, `mode` to the window's Place.
const system = (id: string) => [id];

// A registered Pod: `pick` is its document's, `zoom` its own.
const plans = {
  pick: placeField({ schema: z.string().default(""), document: true }),
  zoom: placeField({ schema: z.number().default(1) }),
  face: placeField({ schema: z.enum(["plan", "section"]).default("plan") }),
};

function host() {
  let persisted = 0;
  const shell = createShellState({
    incarnation: 1,
    now: () => at,
    initial: {
      places: { places: [] },
      lineage: {},
      selected: null,
      seen: {},
      replies: {},
    },
    persist: () => void persisted++,
    admittedRoutes: () => [{ key: "plans", address: "/plans", place: plans }],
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
const open = (shell: ShellState, fields?: Record<string, JsonValue>, id = P, document = A) =>
  act(shell, {
    kind: "open-place",
    requestId: id,
    ...shell.issuePlaceTicket(),
    destination: {
      route: "space",
      document,
      work: null,
      fields,
    },
  });
const patch = (
  shell: ShellState,
  on: DocumentKey | null,
  basis: number,
  fields: Record<string, JsonValue>,
) => act(shell, { kind: "patch-place", id: P, on, basis, patch: fields, at });

test("an opener stores fields by name, never a link, and finds its Place again", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  expect(open(shell, { hidden: system("S1") })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)).toEqual([
    {
      id: P,
      route: "space",
      document: A,
      work: null,
      fields: { hidden: system("S1") },
      at,
    },
  ]);
  // A bare opener on the same binding, or one naming fields that Place holds, shows that Place.
  expect(open(shell, undefined, Q)).toMatchObject({ place: { id: P } });
  const R = "33333333-3333-4333-8333-333333333333";
  expect(open(shell, { hidden: system("S2") }, R)).toMatchObject({ place: { id: P } });
  expect(rows(shell).map(({ id, fields }) => [id, fields])).toEqual([
    [P, { hidden: system("S2") }],
  ]);
  const copy = "44444444-4444-4444-8444-444444444444";
  expect(
    act(shell, {
      kind: "open-place",
      requestId: copy,
      ...shell.issuePlaceTicket(),
      destination: { copyOf: P },
    }),
  ).toMatchObject({
    place: { id: copy },
  });
  expect(open(shell, undefined, "55555555-5555-4555-8555-555555555555", B)).toMatchObject({
    place: { document: B },
  });
});

test("an explicit default retargets the newest Place and a lost receipt cannot open it again", () => {
  const { shell } = host();
  const opener = {
    kind: "open-place",
    destination: {
      route: "plans",
      document: null,
      work: null,
    },
  } as const;
  expect(
    act(shell, {
      ...opener,
      ...shell.issuePlaceTicket(),
      requestId: P,
      destination: { ...opener.destination, fields: { face: "section" } },
    }),
  ).toMatchObject({
    place: { fields: { face: "section" } },
  });
  const defaultFace = {
    ...opener,
    ...shell.issuePlaceTicket(),
    requestId: Q,
    destination: { ...opener.destination, fields: { face: "plan" } },
  };
  const saved = act(shell, defaultFace);
  expect(saved).toMatchObject({ place: { id: P, fields: {} } });
  act(shell, { kind: "close-place", id: P });
  expect(act(shell, defaultFace)).toEqual({ kind: "refused", reason: "missing" });
  expect(rows(shell)).toEqual([]);
});

test("Duplicate cannot recreate a closed copy even after its receipt is evicted", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  open(shell);
  const duplicate = {
    kind: "open-place",
    requestId: Q,
    ...shell.issuePlaceTicket(),
    destination: { copyOf: P },
  } as const;
  const first = act(shell, duplicate);
  expect(first).toMatchObject({ kind: "place-saved", place: { id: Q } });
  expect(act(shell, duplicate)).toEqual(first);
  act(shell, { kind: "close-place", id: Q });
  expect(act(shell, duplicate)).toEqual({ kind: "refused", reason: "missing" });
  for (let i = 0; i < 512; i++) {
    // The open completes with the original Place, filling the receipt queue without saving rows.
    open(shell, undefined, crypto.randomUUID());
  }
  expect(act(shell, duplicate)).toEqual({ kind: "refused", reason: "open-forgotten" });
  expect(rows(shell).map(({ id }) => id)).toEqual([P]);
});

test("the host accepts concurrent tickets in reverse issuance order", async () => {
  const { shell } = host();
  const first = {
    kind: "open-place",
    reads: {},
    requestId: P,
    ...shell.issuePlaceTicket(),
    destination: { route: "settings", document: null, work: null },
  } as const;
  const second = {
    ...first,
    requestId: Q,
    ...shell.issuePlaceTicket(),
    destination: { ...first.destination, route: "ops" },
  };
  expect(second.ticket).toBeGreaterThan(first.ticket);
  const results = await Promise.all([shell.answer(second), shell.answer(first)]);
  expect(results).toMatchObject([{ place: { id: Q } }, { place: { id: P } }]);
  expect(rows(shell).map(({ id }) => id)).toEqual([Q, P]);
});

test("Settings retargets one Place and refuses explicit copies", () => {
  const { shell } = host();
  const opener = {
    kind: "open-place",
    destination: {
      route: "settings",
      document: null,
      work: null,
    },
  } as const;
  act(shell, {
    ...opener,
    ...shell.issuePlaceTicket(),
    requestId: P,
    destination: { ...opener.destination, fields: { section: "pea" } },
  });
  expect(
    act(shell, {
      ...opener,
      ...shell.issuePlaceTicket(),
      requestId: Q,
      destination: { ...opener.destination, fields: { section: "update" } },
    }),
  ).toMatchObject({
    place: { id: P, fields: { section: "update" } },
  });
  expect(
    act(shell, {
      kind: "open-place",
      requestId: crypto.randomUUID(),
      ...shell.issuePlaceTicket(),
      destination: { copyOf: P },
    }),
  ).toEqual({
    kind: "refused",
    reason: "singleton",
  });
  expect(rows(shell)).toHaveLength(1);
});

test.each(["home", "chat"])("%s opens outside the saved tab store", (route) => {
  const { shell } = host();
  expect(
    act(shell, {
      kind: "open-place",
      requestId: P,
      ...shell.issuePlaceTicket(),
      destination: {
        route,
        document: null,
        work: null,
      },
    }),
  ).toMatchObject({ kind: "refused", reason: "invalid-place-link" });
  expect(rows(shell)).toEqual([]);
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

test("a Place on no document holds nothing a document owns", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  const onNone = (fields: Record<string, JsonValue>, id = P) =>
    act(shell, {
      kind: "open-place",
      requestId: id,
      ...shell.issuePlaceTicket(),
      destination: {
        route: "space",
        document: null,
        work: null,
        fields,
      },
    });
  expect(onNone({ hidden: system("S1"), mode: "top" }, Q)).toMatchObject({
    kind: "refused",
    reason: "invalid-place-link",
    error: "a space Place on no document holds no 'hidden'",
  });
  expect(onNone({ mode: "top" })).toMatchObject({ kind: "place-saved" });
  expect(patch(shell, null, 0, { hidden: system("S2") })).toMatchObject({
    reason: "invalid-place-link",
  });
  // Once on a document, the Place holds what that document owns.
  act(shell, { kind: "retarget-place", id: P, document: A, at });
  expect(patch(shell, A, 0, { hidden: system("S2") })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)[0]).toMatchObject({ document: A, fields: { mode: "top", hidden: ["S2"] } });
});

test("a values-only row: a number is stored as a number, an enum as its bare text", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  act(shell, {
    kind: "open-place",
    requestId: P,
    ...shell.issuePlaceTicket(),
    destination: {
      route: "plans",
      document: A,
      work: null,
      fields: { zoom: 15, face: "section" },
    },
  });
  expect(rows(shell)[0]!.fields).toEqual({ zoom: 15, face: "section" });
  // Link text is no value: a quoted number is refused where it is stored.
  expect(patch(shell, A, 0, { zoom: "15" })).toMatchObject({
    reason: "invalid-place-link",
  });
});

test("item 4: a Pod's document-owned fields reset on a move, as a builtin's do", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  act(shell, {
    kind: "open-place",
    requestId: P,
    ...shell.issuePlaceTicket(),
    destination: {
      route: "plans",
      document: A,
      work: null,
      fields: { pick: "door-7", zoom: 3 },
    },
  });
  expect(rows(shell)[0]!.fields).toEqual({ pick: "door-7", zoom: 3 });
  act(shell, { kind: "retarget-place", id: P, document: B, at });
  expect(rows(shell)[0]).toMatchObject({ document: B, fields: { zoom: 3 } });
});

test("a patch changes only the named fields, on the document the person saw", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { hidden: system("S1"), mode: "top" });
  expect(patch(shell, A, 0, { mode: "north" })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)[0]!.fields).toEqual({ hidden: system("S1"), mode: "north" });
  // A field at its default is absent; null resets it.
  expect(patch(shell, A, 0, { mode: null })).toMatchObject({ kind: "place-saved" });
  expect(rows(shell)[0]!.fields).toEqual({ hidden: system("S1") });
  // A window key is never a field.
  expect(patch(shell, A, 0, { facing: "settings" })).toMatchObject({
    reason: "invalid-place-link",
  });
});

test("cold read BlindPatch: a patch made on A is refused once the Place moved to B", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { hidden: system("S-A") });
  expect(act(shell, { kind: "retarget-place", id: P, document: B, at })).toMatchObject({
    kind: "place-saved",
  });
  expect(patch(shell, A, 0, { hidden: system("S-A2") })).toEqual({
    kind: "refused",
    reason: "moved",
  });
  expect(rows(shell)[0]).toMatchObject({ document: B, fields: {} });
});

test("ruling 5: a move resets the old document's fields and keeps the window's", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { hidden: system("S-A"), mode: "top" });
  act(shell, { kind: "retarget-place", id: P, document: B, at });
  expect(rows(shell)[0]).toMatchObject({ document: B, fields: { mode: "top" } });
  // Back on A, nothing was remembered.
  act(shell, { kind: "retarget-place", id: P, document: A, at });
  expect(rows(shell)[0]).toMatchObject({ document: A, fields: { mode: "top" } });
  expect(act(shell, { kind: "retarget-place", id: P, document: A2, at })).toEqual({
    kind: "refused",
    reason: "closed",
  });
});

test("review 3 finding 10: Duplicate copies the row as the host holds it", async () => {
  const { shell } = host();
  await shell.ingest(roster([A, B]));
  open(shell, { hidden: system("S1") });
  act(shell, { kind: "retarget-place", id: P, document: B, at });
  expect(
    act(shell, {
      kind: "open-place",
      requestId: Q,
      ...shell.issuePlaceTicket(),
      destination: { copyOf: P },
    }),
  ).toMatchObject({
    place: { id: Q, document: B },
  });
});

test("a patch on a closed Place is refused, where the person sees it (review 5 finding 4)", async () => {
  const { shell } = host();
  await shell.ingest(roster([A]));
  open(shell);
  expect(act(shell, { kind: "close-place", id: P })).toMatchObject({ kind: "place-closed" });
  expect(patch(shell, A, 0, { mode: "north" })).toEqual({
    kind: "refused",
    reason: "missing",
  });
});

describe("Save As", () => {
  test("renames one column, and a patch made before it follows the rename", async () => {
    const { shell } = host();
    await shell.ingest(roster([A, B]));
    open(shell, { hidden: system("S1") });
    await shell.ingest(roster([A2, B], [saveAs(1, A, A2)]), async (_moves, install) => install());
    expect(rows(shell)[0]).toMatchObject({ document: A2, fields: { hidden: system("S1") } });
    // Made on A before the window saw the Save As (basis 0): saved on A2.
    expect(patch(shell, A, 0, { mode: "north" })).toMatchObject({ kind: "place-saved" });
  });

  test("review 5 finding 2: an edit on a reopened source path is not taken for a move", async () => {
    const { shell } = host();
    await shell.ingest(roster([A, B]));
    await shell.ingest(roster([A2, B], [saveAs(1, A, A2)]), async (_moves, install) => install());
    await shell.ingest(roster([A, A2, B], [saveAs(1, A, A2)]));
    open(shell, { hidden: system("S1") });
    // The window had seen the one Save As (basis 1): A is A.
    expect(patch(shell, A, 1, { hidden: system("S9") })).toMatchObject({ kind: "place-saved" });
    expect(rows(shell)[0]).toMatchObject({ document: A, fields: { hidden: system("S9") } });
  });

  test("review 4 finding 2: an act made during a Save As is held and then run", async () => {
    const { shell } = host();
    await shell.ingest(roster([A, B]));
    open(shell, { hidden: system("S1") });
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
    expect(patch(shell, A, 0, { mode: "north" })).toEqual({ kind: "held" });
    const answered = shell.answer(
      shellActSchema.parse({
        kind: "patch-place",
        reads: {},
        id: P,
        on: A,
        basis: 0,
        patch: { mode: "north" },
        at,
      }),
    );
    finish();
    await moving;
    expect(await answered).toMatchObject({ kind: "place-saved", place: { document: A2 } });
    expect(rows(shell)[0]!.fields).toEqual({ hidden: system("S1"), mode: "north" });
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
      requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      ...shell.issuePlaceTicket(),
      destination: {
        route: "plans",
        document: null,
        work: `w${n}`,
      },
    });
  expect(rows(shell)).toHaveLength(12);
  expect(persisted() - before).toBe(12);
});
