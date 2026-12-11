import {
  documentKeySchema,
  documentLineageEventSchema,
  shellActSchema,
  shellTransferSchema,
  type DocumentKey,
  type ShellTransfer,
} from "@pe/host-contracts/agent";
import { describe, expect, test } from "vite-plus/test";
import { createShellState } from "../src/shell-state.ts";

const A = documentKeySchema.parse("project:file:A");
const A2 = documentKeySchema.parse("project:file:A2");
const B = documentKeySchema.parse("project:file:B");
const P = "94605661-b0f5-4b6c-9169-ade6c9a4e928";
const at = "2026-12-09T12:00:00.000Z";
const fence = (key: string, keyEpoch = 0) => ({ incarnationId: "revit", openId: key, keyEpoch });

const roster = (
  docs: readonly { key: DocumentKey; fence: ReturnType<typeof fence> }[],
  lineage: unknown[] = [],
  sessions: unknown = { sessions: [] },
) => ({
  documents: docs,
  sessions,
  lineage: lineage.map((e) => documentLineageEventSchema.parse(e)),
});

const saveAs = (seq: number, fromKey: DocumentKey, toKey: DocumentKey) => ({
  lineageId: `save-${seq}`,
  seq,
  incarnationId: "revit",
  kind: "save-as",
  fromKey,
  toKey,
  fromFence: fence(fromKey, 0),
  toFence: fence(toKey, 1),
});

function makeShell() {
  let persists = 0;
  const transfers: ShellTransfer[] = [];
  const shell = createShellState({
    incarnation: 7,
    now: () => at,
    initial: { places: { places: [] }, lineage: {}, seen: {} },
    persist: () => {
      persists += 1;
    },
  });
  shell.subscribe((t) => transfers.push(t));
  return { shell, transfers, persists: () => persists };
}

describe("ShellCut collapsed onto seq + all 3 safety fences", () => {
  test("ShellFrame omits per-domain vector and stamps monotonic seq", async () => {
    const { shell, transfers } = makeShell();
    expect(transfers[0]!.sequence).toBe(0);
    for (const frame of transfers[0]!.frames) {
      expect(frame).not.toHaveProperty("vector");
      expect(frame.basis).toEqual({ incarnation: 7, epoch: 0, rev: 0 });
    }
    expect(shellTransferSchema.safeParse(transfers[0]).success).toBe(true);

    await shell.ingest(roster([{ key: A, fence: fence(A) }]));
    const delta = transfers.at(-1)!;
    expect(delta.kind).toBe("delta");
    expect(delta.sequence).toBe(1);
    expect(delta.frames.every((f) => f.basis.rev === 1 && !("vector" in f))).toBe(true);

    // Strict schema rejects legacy vector field on ShellFrame
    expect(
      shellTransferSchema.safeParse({
        ...delta,
        frames: delta.frames.map((f) => ({ ...f, vector: {} })),
      }).success,
    ).toBe(false);
  });

  test("Fence #1 (native-write fence): holds across sessions/Places, rejects on identity/fence/lineage", async () => {
    const { shell } = makeShell();
    await shell.ingest(roster([{ key: A, fence: fence(A, 0) }]));
    const captured = shell.captureDispatch({ key: A, fence: fence(A, 0) });

    // Unrelated Places commit does NOT invalidate captured native fence
    shell.act(
      shellActSchema.parse({
        kind: "open-place",
        reads: {},
        requestId: P,
        ...shell.issuePlaceTicket(),
        destination: { route: "ops", document: null, work: null },
      }),
    );
    expect(shell.dispatch(captured, () => "sent")).toBe("sent");

    // Sessions-only Inventory sample update does NOT advance inventoryFloor
    await shell.ingest(
      roster([{ key: A, fence: fence(A, 0) }], [], { sessions: [{ id: "sample-2" }] }),
    );
    expect(shell.dispatch(captured, () => "sent-after-sample")).toBe("sent-after-sample");

    // Wrong OpenFence is refused with stale-fence
    const wrongFence = shell.captureDispatch({ key: A, fence: fence(A, 99) });
    expect(shell.dispatch(wrongFence, () => "nope")).toEqual({
      kind: "refused",
      reason: "stale-fence",
    });

    // Save As in flight (applyingLineage) refuses dispatch with stale-basis
    let release!: () => void;
    const moving = shell.ingest(
      roster([{ key: A2, fence: fence(A2, 1) }], [saveAs(1, A, A2)]),
      (_moves, install) =>
        new Promise<void>((done) => {
          release = () => {
            install();
            done();
          };
        }),
    );
    expect(shell.dispatch(captured, () => "nope")).toEqual({
      kind: "refused",
      reason: "stale-basis",
    });
    release();
    await moving;

    // After Save As commits, inventoryFloor advanced -> old captured fence is refused stale-basis
    expect(shell.dispatch(captured, () => "nope")).toEqual({
      kind: "refused",
      reason: "stale-basis",
    });

    // Fresh capture on A2 succeeds, then a roll invalidates it
    const freshA2 = shell.captureDispatch({ key: A2, fence: fence(A2, 1) });
    expect(shell.dispatch(freshA2, () => "ok-a2")).toBe("ok-a2");
    await shell.ingest(
      roster([{ key: A2, fence: fence(A2, 1) }], [saveAs(1, A, A2)]),
      undefined,
      true,
    );
    expect(shell.dispatch(freshA2, () => "nope")).toEqual({
      kind: "refused",
      reason: "stale-basis",
    });
  });

  test("Fence #2 (Save As hold): answer() waits for commit or abort, then re-checks and commits", async () => {
    const { shell } = makeShell();
    await shell.ingest(
      roster([
        { key: A, fence: fence(A) },
        { key: B, fence: fence(B) },
      ]),
    );
    shell.act(
      shellActSchema.parse({
        kind: "open-place",
        reads: {},
        requestId: P,
        ...shell.issuePlaceTicket(),
        destination: { route: "space", document: A, work: null },
      }),
    );

    // Abort case: relocate throws, held answer() still wakes and applies on A
    let abortMove!: () => void;
    const failingMove = shell.ingest(
      roster(
        [
          { key: A2, fence: fence(A2, 1) },
          { key: B, fence: fence(B) },
        ],
        [saveAs(1, A, A2)],
      ),
      () =>
        new Promise<void>((_resolve, reject) => {
          abortMove = () => reject(new Error("store move failed"));
        }),
    );
    const heldAnswer = shell.answer(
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
    abortMove();
    await expect(failingMove).rejects.toThrow("store move failed");
    expect(await heldAnswer).toMatchObject({
      kind: "place-saved",
      place: { id: P, document: A, fields: { mode: "north" } },
    });
  });

  test("Fence #3 (idempotent tab & unread): open replay, unchanged skip, and see refusal", () => {
    const { shell, transfers, persists } = makeShell();
    const openReq = shellActSchema.parse({
      kind: "open-place",
      reads: {},
      requestId: P,
      ...shell.issuePlaceTicket(),
      destination: { route: "ops", document: null, work: null },
    });
    const first = shell.act(openReq);
    expect(first).toMatchObject({ kind: "place-saved", place: { id: P } });
    const seqAfterFirst = transfers.at(-1)!.sequence;
    const persistsAfterFirst = persists();

    // Exact replay returns saved result without committing again
    expect(shell.act(openReq)).toEqual(first);
    expect(transfers.at(-1)!.sequence).toBe(seqAfterFirst);
    expect(persists()).toBe(persistsAfterFirst);

    // Unchanged Place (re-opening same binding with no field changes) skips commit
    const noopOpen = shell.act(
      shellActSchema.parse({
        kind: "open-place",
        reads: {},
        requestId: "11111111-1111-4111-8111-111111111111",
        ...shell.issuePlaceTicket(),
        destination: { route: "ops", document: null, work: null },
      }),
    );
    expect(noopOpen).toMatchObject({ kind: "place-saved", place: { id: P } });
    expect(transfers.at(-1)!.sequence).toBe(seqAfterFirst);
    expect(persists()).toBe(persistsAfterFirst);

    // `see` refuses already-seen revision and stale Runs basis, but tolerates unrelated Places commit
    const row = {
      key: "n1",
      revision: 1,
      group: "waits",
      verb: "held",
      what: "Work",
      where: "",
      says: null,
      at: null,
      url: null,
      act: null,
      author: null,
      basis: null,
      target: null,
      threadId: null,
      delivery: "ask",
    } as const;
    shell.project({ delivery: { tray: false, looking: [] }, rows: [row] });
    const runsBasis = shell.read().Runs.basis;

    // Unrelated Places commit does NOT make runsBasis stale
    shell.act(shellActSchema.parse({ kind: "close-place", reads: {}, id: P }));
    expect(
      shell.act({ kind: "see", reads: { Runs: runsBasis }, items: [{ id: "n1", revision: 1 }] }),
    ).toMatchObject({ kind: "committed" });

    // Re-using old runsBasis is refused stale-basis
    expect(
      shell.act({ kind: "see", reads: { Runs: runsBasis }, items: [{ id: "n1", revision: 1 }] }),
    ).toEqual({ kind: "refused", reason: "stale-basis" });

    // Current runsBasis with already-seen revision is refused stale-revision
    expect(
      shell.act({
        kind: "see",
        reads: { Runs: shell.read().Runs.basis },
        items: [{ id: "n1", revision: 1 }],
      }),
    ).toEqual({ kind: "refused", reason: "stale-revision" });
  });

  test("persist runs strictly before publish and a persist failure publishes nothing", () => {
    const events: string[] = [];
    const transfers: ShellTransfer[] = [];
    let failNextPersist = false;
    const shell = createShellState({
      incarnation: 7,
      now: () => at,
      initial: { places: { places: [] }, lineage: {}, seen: {} },
      persist: () => {
        if (failNextPersist) {
          events.push("persist-throw");
          throw new Error("disk full");
        }
        events.push("persist");
      },
    });
    shell.subscribe((t) => {
      transfers.push(t);
      events.push(`publish:${t.sequence}`);
    });
    events.length = 0;

    shell.act(
      shellActSchema.parse({
        kind: "open-place",
        reads: {},
        requestId: P,
        ...shell.issuePlaceTicket(),
        destination: { route: "ops", document: null, work: null },
      }),
    );
    expect(events).toEqual(["persist", "publish:1"]);

    events.length = 0;
    const transfersBeforeFailure = transfers.length;
    const basisBeforeFailure = shell.read().Places.basis;
    failNextPersist = true;

    expect(() =>
      shell.act(shellActSchema.parse({ kind: "close-place", reads: {}, id: P })),
    ).toThrow("disk full");
    expect(events).toEqual(["persist-throw"]);
    expect(transfers).toHaveLength(transfersBeforeFailure);
    expect(shell.read().Places.basis).toEqual(basisBeforeFailure);
  });

  test("unchanged open-place returns Places basis after other domains advance (P14)", async () => {
    const { shell, transfers } = makeShell();
    const first = shell.act(
      shellActSchema.parse({
        kind: "open-place",
        reads: {},
        requestId: P,
        ...shell.issuePlaceTicket(),
        destination: { route: "ops", document: null, work: null },
      }),
    );
    expect(first.kind).toBe("place-saved");
    if (first.kind !== "place-saved") throw new Error("expected place-saved");
    const placesBasis = shell.read().Places.basis;
    expect(first.bases).toEqual(placesBasis);

    // Advance Inventory and Runs so global cutBasis() moves ahead of cut.Places.basis.
    await shell.ingest(roster([{ key: A, fence: fence(A) }]));
    shell.project({
      Machine: { kind: "failure", error: "none" },
      Work: { kind: "failure", error: "none" },
      rows: [{ key: "run:1", revision: 1, kind: "action", state: "running" } as never],
      delivery: { tray: false, looking: [] },
    });
    expect(shell.read().Places.basis).toEqual(placesBasis);
    expect(shell.read().Runs.basis.rev).toBeGreaterThan(placesBasis.rev);

    const transfersBefore = transfers.length;
    const second = shell.act(
      shellActSchema.parse({
        kind: "open-place",
        reads: {},
        requestId: "94605661-b0f5-4b6c-9169-ade6c9a4e929",
        ...shell.issuePlaceTicket(),
        destination: { route: "ops", document: null, work: null },
      }),
    );
    expect(second.kind).toBe("place-saved");
    if (second.kind !== "place-saved") throw new Error("expected place-saved");
    expect(second.place.id).toBe(first.place.id);
    expect(second.bases).toEqual(placesBasis);
    expect(second.bases).not.toEqual(shell.read().Runs.basis);
    expect(shell.matches({ Places: second.bases })).toBe(true);
    expect(transfers).toHaveLength(transfersBefore);
  });
});
