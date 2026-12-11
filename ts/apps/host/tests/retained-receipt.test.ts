import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { ActionJournal } from "../src/action-journal.ts";
import { journalRows } from "../src/journal-rows.ts";
import { readNativeReceipt } from "../src/native-receipts.ts";
import { peDbFixture, seedJournal } from "./storage.ts";
import { replay } from "./sdk-replay.ts";
import { withFakeSdkCli } from "./sdk-cli-fixture.ts";
import {
  actionAdmissionSchema,
  actionReceiptSchema,
  persistedActionReceiptSchema,
  persistedReceiptSchema,
  persistActionReceipt,
  persistReceipt,
  projectActionReceipt,
  projectReceipt,
  retainedWorkKeySchema,
  projectRetainedWork,
  sameReceiptWork,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { effectTest } from "./effect-test.ts";

const id = "retained-original";
for (const touched of [
  { kind: "wrote" as const, transactions: ["Family A"], added: 0, modified: 1, deleted: 0 },
  { kind: "unknown" as const, reason: "process-exit" as const },
]) {
  effectTest(
    `PUR-FFX-RECOVER-WITNESS-01: recovered failed native step with ${touched.kind} settles incomplete`,
    () =>
      Effect.gen(function* () {
        const original = action(exact, "unknown");
        const f = yield* Effect.acquireRelease(
          Effect.tryPromise(() => journal(original)),
          (f) => Effect.tryPromise(() => f.owner.close()).pipe(Effect.orDie),
        );
        f.owner.bindCommands({
          probe: async () => {
            throw Error("No current probe");
          },
          resolve: () => ({
            definition: {
              says: "held",
              needs: "document",
              effect: "command",
              dirties: [],
              input: z.record(z.string(), z.unknown()),
            },
            prepared: z.unknown(),
            bind: async () => {
              throw Error("No fresh bind");
            },
            run: () => Effect.die("No fresh effect"),
            // P29-CONTRACT.md A1/A3/A5/C5/D: recovered native terminals require wire-minted evidence.
            recover: async (step) => {
              const wireEnvelope = JSON.parse(replay("op-result")) as {
                result: Record<string, unknown>;
              };
              wireEnvelope.result = {
                requestId: step.id,
                state: "failed",
                receipt: {
                  requestId: step.id,
                  key: step.key,
                  pid: process.pid,
                  processStartUtc: process.processStartUtc,
                  verdict: "failed",
                },
                response: {
                  error: "family 3 threw",
                  statusCode: 500,
                  touched,
                },
              };
              const stdout = JSON.stringify(wireEnvelope);
              const decoded = await withFakeSdkCli(
                () => stdout,
                () => readNativeReceipt(step, process),
              );
              return {
                step: decoded.step,
                evidence: {},
                wireEvidence: decoded.wireEvidence,
              };
            },
          }),
        });
        const observed = yield* Effect.tryPromise(() => f.owner.recover(id));
        expect(observed.steps[0]).toMatchObject({ state: "failed", touched });
        expect(observed.state).toBe("incomplete");
      }),
  );
}
const uuid = (n: number) => `10000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
// A document target restores as itself: its key is the address it was admitted on (ADR 0060).
const broker = {
  kind: "document" as const,
  key: fixtureDocumentKey("original-document"),
};
const lifetime = { key: broker.key, fence: fixtureFence({ openId: "original-open" }) };
// Only a retained session incarnation is an unavailable original.
const exact = {
  kind: "session" as const,
  session: "pe.app-25",
  processIncarnation: { pid: 82836, startedAt: 1000 },
};
const caller = { kind: "human" as const, via: "local" as const };
const process = {
  pid: 82836,
  processStartUtc: "2026-11-16T17:00:00Z",
  executable: "C:\\Revit.exe",
};
const sdkProof = {
  opReceipt: {
    requestId: uuid(4),
    key: "original-native-key",
    pid: process.pid,
    processStartUtc: process.processStartUtc,
    verdict: "ok",
  },
  touched: { kind: "none" as const },
};
const action = (
  target: typeof broker | typeof exact = broker,
  state: "succeeded" | "unknown" = "succeeded",
) =>
  persistedActionReceiptSchema.parse({
    id,
    key: "families.apply",
    state,
    ...(state === "succeeded"
      ? { result: { confirmed: true } }
      : { error: "unanswered", status: 503 }),
    caller,
    basis: null,
    effects: [{ kind: "document", key: broker.key }],
    target,
    input: { originalWorkKey: "families/open:session-bfc14fe1f03e7233/original-open" },
    consumes: [
      {
        kind: "work",
        probe: {
          handle: {
            key: { binding: "document", route: "families", target: broker.key },
            revision: 7,
          },
          paths: [],
        },
        expected: {},
      },
    ],
    steps: [
      {
        id: uuid(4),
        key: "original-native-key",
        kind: "native",
        input: { original: 7 },
        process,
        transport: "sdk",
        state: state === "succeeded" ? "succeeded" : "unknown",
        ...(state === "succeeded"
          ? { result: { confirmed: true }, ...sdkProof }
          : { error: "unanswered", status: 503 }),
      },
    ],
    prepared: {
      state: "ready",
      value: { originalWorkKey: "families/open:session-bfc14fe1f03e7233/original-open" },
    },
    recovery: [],
    retirements: "none",
    startedAt: "2026-11-16T18:00:00Z",
  });
const envelope = (value: ReturnType<typeof action>) =>
  persistedReceiptSchema.parse({
    schema: 1,
    id: uuid(3),
    revision: 1,
    at: "2026-11-16T18:00:00Z",
    stamp: null,
    join: { actionId: uuid(1), requestId: uuid(2) },
    body: { kind: "action", value },
  });
/** Seed a `pe.db` with one stored receipt and its identity mappings, as a past host left it (P29-CONTRACT.md A1/A3/A5/D). */
const seed = (dir: string, stored: ReturnType<typeof envelope>[]) =>
  seedJournal(
    dir,
    stored,
    [
      [JSON.stringify(["action", id]), uuid(1)],
      [JSON.stringify(["action-request", id]), uuid(2)],
    ],
    Date.parse("2026-11-16T18:00:00Z"),
  );
const storedJson = (dir: string) =>
  (
    peDbFixture(dir).raw.prepare("SELECT receipt_json FROM command WHERE id = ?").get(id) as {
      receipt_json: string;
    }
  ).receipt_json;
async function journal(value: ReturnType<typeof action>) {
  const dir = await mkdtemp(join(tmpdir(), "retained-receipt-"));
  await seed(dir, [envelope(value)]);
  return {
    owner: new ActionJournal(
      () => peDbFixture(dir),
      stateFixture(dir),
      () => Date.parse("2026-11-16T18:01:00Z"),
    ),
    dir,
    original: storedJson(dir),
  };
}

test("v8 retained target and nested Work evidence roundtrip without an epoch change", () => {
  for (const target of [exact, broker]) {
    const base = action(target);
    const original = persistedActionReceiptSchema.parse({
      ...base,
      basis: {
        kind: "acquisition",
        id: "original-acquisition",
        scope: { kind: "document", lifetime },
      },
      effects: [{ kind: "document", key: broker.key }],
      consumes: [
        ...base.consumes,
        {
          kind: "document-mark",
          probe: { key: broker.key, takenAt: "original-mark" },
          expected: true,
        },
        { kind: "incarnation", probe: { target: broker, process }, expected: true },
      ],
      snapshots: [
        {
          id: "original-snapshot",
          address: {
            binding: "address",
            route: "families",
            target: "C:\\Original.rvt",
          },
          workRevision: 7,
          readingHashes: {},
        },
      ],
    });
    const row = projectReceipt(persistedReceiptSchema.parse(envelope(original)));
    expect(persistReceipt(row)).toEqual({
      ...envelope(original),
      body: {
        kind: "action",
        value: { ...original, outcome: projectActionReceipt(original).outcome },
      },
    });
    if (row.body.kind !== "action") throw Error("Missing action");
    expect(row.body.value).toMatchObject({ state: "succeeded", result: { confirmed: true } });
    expect(persistActionReceipt(row.body.value).target).toEqual(target);
    expect(row.body.value.consumes).toEqual(original.consumes);
    expect(row.body.value.prepared).toEqual(original.prepared);
    expect(row.body.value.steps).toEqual(original.steps);
    expect(row.body.value.basis).toEqual(original.basis);
    expect(row.body.value.effects).toEqual(original.effects);
    expect(row.body.value.snapshots).toEqual(original.snapshots);
  }
});

test("malformed receipt rows grant no authority and readable rows retain their identity", async () => {
  for (const target of [
    { kind: "document", key: { session: "pe.app-25" } },
    { kind: "session", session: "pe.app-25", processIncarnation: { pid: 82836 } },
    { kind: "unavailable-original", original: broker },
  ]) {
    const dir = await mkdtemp(join(tmpdir(), "retained-receipt-"));
    const db = await seed(dir, [envelope(action())]);
    const valid = journalRows(db).receipts;
    // A row an older host stored that today's decoder refuses: it is skipped, never admitted.
    const malformed = structuredClone(envelope(action())) as Record<string, any>;
    malformed.id = uuid(5);
    malformed.body.value = { ...malformed.body.value, id: "malformed-action", target };
    db.raw
      .prepare(
        `INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, receipt_json, first_seq, created_ms, updated_ms)
         VALUES ('malformed-action', ?, 1, 'k', ?, 'succeeded', ?, 0, 0, 0)`,
      )
      .run(uuid(5), "0".repeat(64), JSON.stringify(malformed));
    expect(journalRows(db).receipts.map((receipt) => receipt.id)).toEqual([uuid(3)]);
    expect(journalRows(db).receipts).toEqual(valid);
  }
});

test("unavailable-original is inspectable and never a fresh admission target", () => {
  const original = action();
  const view = actionReceiptSchema.parse({
    ...original,
    target: { kind: "unavailable-original", original: broker },
  });
  expect(persistActionReceipt(view).target).toEqual(broker);
  expect(
    actionAdmissionSchema.safeParse({
      id,
      key: original.key,
      input: original.input,
      target: view.target,
    }).success,
  ).toBe(false);
  expect(view.outcome).toEqual(projectActionReceipt(original).outcome);
});

test("a retained address Work key is never the document Work of the same model", () => {
  const address = retainedWorkKeySchema.parse({
    binding: "address",
    route: "families",
    target: "C:\\Original.rvt",
  });
  expect(projectRetainedWork(address)).toEqual({ kind: "unavailable-original", original: address });
  const key = documentKeySchema.parse("project:file:c:/original.rvt");
  expect(sameReceiptWork(address, { binding: "document", route: "families", target: key })).toBe(
    false,
  );
  const canonical = retainedWorkKeySchema.parse({
    binding: "document",
    route: "families",
    target: key,
  });
  expect(sameReceiptWork(canonical, { binding: "document", route: "families", target: key })).toBe(
    true,
  );
});

test("retained original-id observation and retry preserve disk identity and do not resolve a new label", async () => {
  // Before S2's cut the unsupported exact tuple exercises the same unavailable projection.
  // The archive compatibility check runs these tests against S2's actual live schema as well.
  const original = action(exact);
  const f = await journal(original);
  try {
    const observed = (await f.owner.readFor(caller, undefined, id))[0]!;
    expect(observed.target).toEqual({ kind: "unavailable-original", original: original.target });
    const retry = { id, key: original.key, target: original.target, input: original.input };
    expect(await f.owner.invoke(retry, { caller, basis: null })).toEqual(observed);
    await expect(
      f.owner.invoke({ ...retry, id: "fresh" }, { caller, basis: null }),
    ).rejects.toThrow();
    await expect(
      f.owner.invoke({ ...retry, input: {} }, { caller, basis: null }),
    ).rejects.toThrow();
    expect(storedJson(f.dir)).toEqual(f.original);
    expect((await f.owner.list(undefined, id))[0]?.steps[0]?.id).toBe(uuid(4));
  } finally {
    await f.owner.close();
  }
});

test("historical unknown recovery queries only original native evidence and cannot continue effects", async () => {
  const original = action(exact, "unknown");
  const f = await journal(original);
  let observations = 0;
  f.owner.bindCommands({
    probe: async () => {
      throw Error("No current probe");
    },
    resolve: () => ({
      definition: {
        says: "held",
        needs: "document",
        effect: "command",
        dirties: [],
        input: z.record(z.string(), z.unknown()),
      },
      prepared: z.unknown(),
      bind: async () => {
        throw Error("No fresh bind");
      },
      run: () => Effect.die("No fresh effect"),
      recover: async (step, prepared, target) => {
        observations++;
        expect(step.id).toBe(uuid(4));
        expect(step.key).toBe("original-native-key");
        expect(step.process).toEqual(process);
        expect(prepared).toEqual(
          original.prepared.state === "ready" ? original.prepared.value : undefined,
        );
        expect(target).toEqual({ kind: "unavailable-original", original: original.target });
        // P29-CONTRACT.md A1/A3/A5/C5/D: recovered native terminals require wire-minted evidence.
        const wireEnvelope = JSON.parse(replay("op-result")) as {
          result: Record<string, unknown>;
        };
        wireEnvelope.result = {
          requestId: step.id,
          state: "ok",
          receipt: sdkProof.opReceipt,
          response: { payload: { confirmed: true }, touched: sdkProof.touched },
        };
        const stdout = JSON.stringify(wireEnvelope);
        const decoded = await withFakeSdkCli(
          () => stdout,
          () => readNativeReceipt(step, process),
        );
        return {
          step: decoded.step,
          evidence: { requestId: step.id, process },
          wireEvidence: decoded.wireEvidence,
        };
      },
    }),
  });
  try {
    const observed = await f.owner.recover(id);
    expect(observations).toBe(1);
    expect(observed.steps[0]).toMatchObject({
      id: uuid(4),
      key: "original-native-key",
      state: "succeeded",
    });
    expect(observed.target).toEqual({ kind: "unavailable-original", original: original.target });
    expect(observed.prepared).toEqual(original.prepared);
    const latest = journalRows(peDbFixture(f.dir)).receipts.at(-1)!;
    expect(latest.body.kind).toBe("action");
    if (latest.body.kind === "action")
      expect(persistActionReceipt(latest.body.value).target).toEqual(original.target);
  } finally {
    await f.owner.close();
  }
});
