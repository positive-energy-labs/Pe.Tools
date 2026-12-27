import type { DocumentActTarget } from "@pe/host-contracts/agent";
import { ActionJournal, AuthorityDb, type CoreDb } from "@pe/host-core";
import { sharedPeDb } from "@pe/host-internal/sqlite";
import { Effect } from "effect";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { createReceiptExport } from "../src/receipt-export.ts";
import {
  readJournalTurnElementNames,
  type TurnElementNamesNativeRead,
} from "../src/turn-element-names.ts";
import { effectTest } from "./effect-test.ts";
import { settle } from "./settle.ts";
import { basis, local1, local2 } from "./sync-spool-fixtures.ts";

const doc1: DocumentActTarget = { key: local1, fence: basis(1).fence };
const doc2: DocumentActTarget = { key: local2, fence: basis(2).fence };

const makeAuthorityDb = (db: CoreDb): AuthorityDb["Service"] => ({
  incarnation: "test-incarnation",
  fence: Effect.succeed({ open: true as const, discardedAt: null }),
  read: (run) => Effect.sync(() => run(db)),
  tx: (_name, run) => Effect.sync(() => run(db)),
});

const emptyJournal = {
  read: () => Effect.succeed([]),
} as unknown as ActionJournal["Service"];

const fakeNative =
  (
    byKey: Readonly<
      Record<string, ReadonlyArray<{ elementId: number; name: string; effectiveIdentity?: string }>>
    >,
  ): TurnElementNamesNativeRead<never, never> =>
  (_op, req, target) => {
    const requested = req.query?.kind === "ElementReferences" ? (req.query.elementIds ?? []) : [];
    const entries = (byKey[target.key] ?? [])
      .filter((entry) => requested.includes(entry.elementId))
      .map((entry) => ({
        elementId: entry.elementId,
        elementUniqueId: `uid-${entry.elementId}`,
        name: entry.name,
        ...(entry.effectiveIdentity ? { effectiveIdentity: entry.effectiveIdentity } : {}),
      }));
    return Effect.succeed({
      target: { ranOn: target },
      value: {
        queryKind: "ElementReferences",
        requestedElementCount: requested.length,
        resolvedElementCount: entries.length,
        entries,
        issues: [],
      },
    });
  };

effectTest("resolves element names from turn receipt, thread fallback, and live open docs", () =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "pe-turn-names-"));
    const peDb = sharedPeDb(join(dir, "pe.db"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        peDb.close();
        rmSync(dir, { recursive: true, force: true });
      }),
    );
    const authority = makeAuthorityDb(peDb.db);
    const receipts = createReceiptExport(authority, { host: null, web: null }, undefined, settle);
    yield* Effect.addFinalizer(() => Effect.promise(receipts.close));

    yield* receipts.recordEffect({
      kind: "document-read",
      target: doc1,
      run: { thread: "thread-a", turn: "turn-1" },
    });

    const native = fakeNative({
      [doc1.key]: [
        { elementId: 4831355, name: "PVA-A12AA7", effectiveIdentity: "IU-5" },
        { elementId: 5000001, name: "Shared-A" },
      ],
      [doc2.key]: [{ elementId: 5000001, name: "Shared-B" }],
    });

    const runResolve = (
      thread: string,
      turnId: string,
      ids: number[],
      liveDocs?: readonly DocumentActTarget[],
    ) =>
      readJournalTurnElementNames(
        { kind: "turn-element-names", thread, turnId, ids },
        native,
        liveDocs ? () => Effect.succeed(liveDocs) : undefined,
      ).pipe(
        Effect.provideService(AuthorityDb, authority),
        Effect.provideService(ActionJournal, emptyJournal),
      );

    const turn1 = yield* runResolve("thread-a", "turn-1", [4831355]);
    expect(turn1.entries).toEqual([
      {
        state: "resolved",
        elementId: 4831355,
        name: "IU-5",
        uniqueId: "uid-4831355",
        target: doc1,
      },
    ]);

    const turn2 = yield* runResolve("thread-a", "turn-2", [4831355]);
    expect(turn2.entries).toEqual([
      {
        state: "resolved",
        elementId: 4831355,
        name: "IU-5",
        uniqueId: "uid-4831355",
        target: doc1,
      },
    ]);

    const liveFallback = yield* runResolve("thread-b", "turn-1", [4831355, 5000001], [doc1, doc2]);
    expect(liveFallback.entries).toEqual([
      {
        state: "resolved",
        elementId: 4831355,
        name: "IU-5",
        uniqueId: "uid-4831355",
        target: doc1,
      },
      {
        state: "ambiguous",
        elementId: 5000001,
      },
    ]);
  }),
);
