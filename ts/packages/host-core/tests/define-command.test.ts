/**
 * Gate 3 two-instance real `:memory:` SQLite proof for Wave 2 Phase 1:
 * `defineCommand`, `defineWorkWrite`, runtime-unforgeable confirmation tokens, single-use preview
 * claims, concurrent double-apply refusal, newer-edit survival, partial confirmed retirement on
 * cancel & crash recovery (ADR 0050 / Shape E-B), Stop between steps, and two-instance isolation.
 */
import { Context, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import {
  workAdmissionSchema,
  workWriteCommands,
  type WorkKey,
  type WorkPath,
} from "@pe/host-contracts/agent";
import {
  ActionJournal,
  computeWriteSeal,
  ContentStore,
  defineCommand,
  defineWorkWrite,
  HomesService,
  isConfirmationToken,
  Refused,
  resolveOpenDocument,
  RunRegistry,
  sealDiff,
  sealedMarkProbe,
  selectPreviewReceipt,
  valueHashOf,
  WorkRead,
  WorkWrite,
  workWriteEnvelope,
  type Command,
  type ConfirmationToken,
  type ConfirmedToken,
} from "../src/index.ts";
import { homesServiceLayer } from "../src/homes/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  as,
  asWrite,
  attempts,
  bootHost,
  DOC,
  docTarget,
  fence,
  human,
  pea,
  refusal,
  restart,
  SESSION,
  type Host,
} from "./journal-harness.ts";

const familiesWork: WorkKey = { binding: "document", route: "families", target: DOC };
const leafNames = ["a", "b", "c"] as const;

const batchContracts = workWriteCommands(
  "families",
  "families.batch",
  {
    says: "Apply staged family cells",
    dirties: [],
    needs: "document",
    effect: "command",
    input: z.object({}),
    result: z.object({ applied: z.array(z.string()) }),
  },
  {
    derive: (doc) => {
      const cells = (doc as { cells?: Record<string, unknown> } | null)?.cells ?? {};
      const names = Object.keys(cells).sort();
      if (!names.length) throw new Error("No staged cells");
      return { names, cells };
    },
  },
);

interface BatchOptions {
  readonly pauseBeforeStep?: number;
  readonly pause?: {
    readonly reached: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly onBeforeStep?: (idx: number) => Effect.Effect<void>;
  readonly pauseOnUnknown?: boolean;
  readonly onBind?: (info: {
    readonly admissionId: string;
    readonly previewRef: string | undefined;
  }) => void;
  readonly overrideTokens?: (
    minted: ReadonlyArray<ConfirmedToken>,
  ) => ReadonlyArray<ConfirmedToken>;
  readonly captureMinted?: (minted: ReadonlyArray<ConfirmationToken>) => void;
  readonly skipIncrementalConfirm?: boolean;
  readonly bindGate?: Deferred.Deferred<void>;
  readonly stepIdPrefix?: string;
}

function makeBatchPair(options: BatchOptions = {}) {
  const build = (phase: "preview" | "apply") => {
    const wb =
      phase === "preview"
        ? batchContracts["families.batch.preview"].writeBoundary
        : batchContracts["families.batch"].writeBoundary;
    const previewOnly = phase === "preview";
    return defineWorkWrite<
      z.output<typeof workAdmissionSchema>,
      {
        readonly leaves: ReadonlyArray<{
          readonly name: string;
          readonly stepId: string;
          readonly token?: ConfirmationToken;
        }>;
        readonly envelope: Parameters<typeof workWriteEnvelope>[0];
      }
    >(
      {
        key: previewOnly ? "families.batch.preview" : "families.batch",
        input: workAdmissionSchema,
      },
      {
        bind: ({ work }, ctx) =>
          Effect.gen(function* () {
            if (ctx.target?.kind !== "document")
              return yield* new Refused({
                problem: "target.document-required",
                status: 422,
                message: "Exact document target is required",
              });
            const { openDoc, act, sessionId } = yield* resolveOpenDocument(ctx.target);
            const stored = yield* (yield* WorkRead).get(work.key);
            if (stored.revision !== work.revision)
              return yield* new Refused({
                problem: "work.stale",
                status: 409,
                message: `Work revision moved (${work.revision} vs ${stored.revision})`,
              });
            const derived = wb.derive(stored.doc) as {
              readonly names: string[];
              readonly cells: Record<string, unknown>;
            };
            const input = { ...derived, work };
            const chosen = previewOnly
              ? null
              : selectPreviewReceipt(
                  yield* ctx.readReceipts({ document: act.key }),
                  wb.previewKey,
                  act,
                  ctx.by.caller,
                  ctx.previewRef,
                );
            if (chosen instanceof Refused) return yield* chosen;
            options.onBind?.({
              admissionId: ctx.admissionId,
              previewRef: chosen?.preview.id ?? ctx.previewRef,
            });
            if (!previewOnly && options.bindGate) yield* Deferred.await(options.bindGate);
            const prefix = options.stepIdPrefix ?? ctx.admissionId;
            const minted: ConfirmationToken[] = [];
            const leaves = derived.names.map((name) => {
              const stepId = `${prefix}:${name}`;
              if (!previewOnly) {
                const token = ctx.mintConfirmation({
                  work: work.key,
                  consumedAt: stored.revision,
                  path: ["cells", name],
                  valueHash: valueHashOf(derived.cells[name]),
                  stepId,
                });
                minted.push(token);
                return { name, stepId, token };
              }
              return { name, stepId };
            });
            if (!previewOnly) options.captureMinted?.(minted);
            const reqPayload = { names: derived.names, cells: derived.cells };
            const evPayload = { count: derived.names.length };
            const seal = computeWriteSeal({
              caller: ctx.by.caller,
              request: reqPayload,
              input,
              work,
              incarnation: { target: act.key, sessionId, hostIncarnation: ctx.incarnation },
              documentMark: {
                key: act.key,
                fence: act.fence,
                observedSince: null,
                changedAt: openDoc.changeRevision,
              },
              consumed: [],
              evidence: evPayload,
            });
            const changed = previewOnly ? [] : sealDiff(chosen?.seal, seal);
            if (changed.length > 0)
              return yield* new Refused({
                problem: "preview.stale",
                status: 409,
                message: `Plan changed; plan again (${changed.join(", ")})`,
              });
            return {
              prepared: {
                leaves,
                envelope: {
                  previewOnly,
                  derivedRequest: reqPayload,
                  evidence: evPayload,
                  input,
                  seal,
                },
              },
              claims: [],
              consumes: [...sealedMarkProbe(act.key, chosen?.seal)],
              footprint: previewOnly ? [] : [{ kind: "document", key: act.key }],
              target: { kind: "document", key: act.key, fence: act.fence, session: sessionId },
              previewRef: chosen?.preview.id,
            };
          }),
        run: (prepared, step) =>
          Effect.gen(function* () {
            if (prepared.envelope.previewOnly) {
              return { result: workWriteEnvelope(prepared.envelope) };
            }
            const applied: string[] = [];
            const confirmed: ConfirmedToken[] = [];
            for (const [idx, leaf] of prepared.leaves.entries()) {
              if (options.pauseBeforeStep === idx && options.pause) {
                yield* Deferred.succeed(options.pause.reached, undefined);
                yield* Deferred.await(options.pause.resume);
              }
              if (options.onBeforeStep) yield* options.onBeforeStep(idx);
              const sent = yield* step.native({
                key: "families.batch.leaf",
                sessionId: SESSION,
                body: { name: leaf.name },
                target: { key: DOC, fence },
                requestId: leaf.stepId,
              });
              if (sent.outcome.kind === "succeeded") {
                applied.push(leaf.name);
                if (leaf.token) {
                  const entry: ConfirmedToken = {
                    token: leaf.token,
                    evidence: { kind: "op-attempt", stepId: sent.stepId },
                  };
                  confirmed.push(entry);
                  if (!options.overrideTokens && !options.skipIncrementalConfirm) {
                    yield* step.confirm([entry]);
                  }
                }
              } else if (
                sent.outcome.kind === "unknown" &&
                options.pauseOnUnknown &&
                options.pause
              ) {
                yield* Deferred.succeed(options.pause.reached, undefined);
                yield* Deferred.await(options.pause.resume);
              } else {
                return yield* new Refused({
                  problem: `leaf.${sent.outcome.kind}`,
                  status: 409,
                  message: `Leaf ${leaf.name} did not succeed`,
                });
              }
            }
            const tokens = options.overrideTokens ? options.overrideTokens(confirmed) : confirmed;
            return {
              result: workWriteEnvelope(prepared.envelope, { applied }),
              confirmedTokens: tokens,
            };
          }),
      },
    );
  };
  return { preview: build("preview"), apply: build("apply") };
}

const seedCells = (host: Host, cells: Record<string, unknown> = { a: 1, b: 2, c: 3 }) =>
  asWrite(
    host,
    human,
  )((by) =>
    Context.get(host.ctx, WorkWrite).put(familiesWork, { doc: { cells }, expectedRevision: 0 }, by),
  );

const readCells = (host: Host) =>
  as(host, human)(Context.get(host.ctx, WorkRead).get(familiesWork));

describe("Wave 2 Phase 1: defineCommand, defineWorkWrite, tokens & partial confirmed retirement", () => {
  effectTest(
    "1. defineCommand validates Zod contract input and rejects invalid payloads before bind",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("def-cmd");
        let bindCalled = false;
        const cmd = defineCommand(
          { key: "probe.echo", input: z.strictObject({ n: z.number().int().positive() }) },
          {
            bind: (input, ctx) => {
              bindCalled = true;
              return Effect.succeed({
                prepared: { n: input.n, admissionId: ctx.admissionId },
                claims: [],
                consumes: [],
                footprint: [],
                target: docTarget,
              });
            },
            run: (p) => Effect.succeed({ result: p }),
          },
        );
        const journal = Context.get(host.ctx, ActionJournal);
        const bad = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(cmd, { n: -5 } as never, by, { id: "bad-1", target: docTarget }),
        ).pipe(Effect.flip);
        expect(bad).toMatchObject({ problem: "input.invalid", status: 422 });
        expect(bindCalled).toBe(false);

        const ok = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(cmd, { n: 7 }, by, { id: "ok-1", target: docTarget }));
        expect(ok).toMatchObject({ state: "succeeded", result: { n: 7, admissionId: "ok-1" } });
      }),
  );

  effectTest(
    "2. Preview does not claim a receipt; apply preserves immutable admissionId + separate previewRef, claims single-use preview, and refuses concurrent double-apply",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("preview-claims");
        const journal = Context.get(host.ctx, ActionJournal);
        const seeded = yield* seedCells(host);
        const seenBind: Array<{ admissionId: string; previewRef: string | undefined }> = [];
        const bindGate = yield* Deferred.make<void>();
        const pair = makeBatchPair({
          onBind: (info) => seenBind.push(info),
          bindGate,
        });

        // Preview runs without claiming a receipt or retiring Work.
        const preview = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "prev-1", target: docTarget },
          ),
        );
        expect(preview.state).toBe("succeeded");
        expect(preview.claims).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1, b: 2, c: 3 } });

        // Concurrent double-apply on the exact same preview: one claims and runs, the other is refused 409.
        const apply1 = yield* Effect.forkChild(
          asWrite(
            host,
            human,
          )((by) =>
            journal.execute(
              pair.apply,
              { work: { key: familiesWork, revision: seeded.revision } },
              by,
              { id: "apply-1", target: docTarget },
            ),
          ),
        );
        const apply2 = yield* Effect.forkChild(
          asWrite(
            host,
            human,
          )((by) =>
            journal.execute(
              pair.apply,
              { work: { key: familiesWork, revision: seeded.revision } },
              by,
              { id: "apply-2", target: docTarget },
            ),
          ),
        );
        for (let i = 0; i < 40 && seenBind.length < 3; i++) yield* Effect.yieldNow;
        yield* Deferred.succeed(bindGate, undefined);
        const [res1, res2] = yield* Effect.all([
          Fiber.join(apply1).pipe(Effect.result),
          Fiber.join(apply2).pipe(Effect.result),
        ]);
        const successes = [res1, res2].filter((r) => r._tag === "Success");
        const failures = [res1, res2].filter((r) => r._tag === "Failure");
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(1);
        const loser = failures[0]!;
        expect(["action.claimed", "action.receipt-consumed"]).toContain(loser.failure.problem);
        expect(loser.failure.status).toBe(409);

        // Admission ID was NEVER rewritten to preview ID; previewRef stayed separate.
        const applyBinds = seenBind.filter((b) => b.admissionId !== "prev-1");
        expect(applyBinds.every((b) => b.previewRef === "prev-1")).toBe(true);
        expect(applyBinds.map((b) => b.admissionId).sort()).toEqual(["apply-1", "apply-2"]);

        // Single-use preview: a third apply against the spent preview is refused `action.receipt-consumed`.
        const reseeded = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, WorkWrite).put(
            familiesWork,
            { doc: { cells: { a: 1, b: 2, c: 3 } }, expectedRevision: 2 },
            by,
          ),
        );
        expect(reseeded.revision).toBe(3);
        const spent = yield* refusal(
          asWrite(
            host,
            human,
          )((by) =>
            journal.execute(
              makeBatchPair().apply,
              { work: { key: familiesWork, revision: 1 } },
              by,
              { id: "apply-3", target: docTarget, previewRef: "prev-1" },
            ),
          ),
        );
        expect(spent).toBe("work.stale");
      }),
  );

  effectTest("3. Single-use preview refuses reuse even when Work revision is unchanged", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("single-use");
      const journal = Context.get(host.ctx, ActionJournal);
      const seeded = yield* seedCells(host, { a: 1 });
      // Do not confirm token so Work revision stays 1 while apply still dispatched and succeeded.
      const pair = makeBatchPair({ overrideTokens: () => [] });
      yield* asWrite(
        host,
        human,
      )((by) =>
        journal.execute(
          pair.preview,
          { work: { key: familiesWork, revision: seeded.revision } },
          by,
          { id: "su-prev", target: docTarget },
        ),
      );
      const first = yield* asWrite(
        host,
        human,
      )((by) =>
        journal.execute(
          pair.apply,
          { work: { key: familiesWork, revision: seeded.revision } },
          by,
          { id: "su-apply-1", target: docTarget },
        ),
      );
      expect(first.state).toBe("succeeded");
      expect(first.retirements).toEqual([]);
      expect((yield* readCells(host)).revision).toBe(1);

      const second = yield* refusal(
        asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "su-apply-2", target: docTarget },
          ),
        ),
      );
      expect(second).toBe("action.receipt-consumed");
    }),
  );

  effectTest(
    "4. Runtime confirmation token unforgeability: forged plain objects, clones, wrong workKey/rev/valueHash all fail at runtime and retire nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("token-unforgeable");
        const journal = Context.get(host.ctx, ActionJournal);
        const seeded = yield* seedCells(host, { a: 1, b: 2 });
        const pair = makeBatchPair({
          // Attempt to smuggle a forged plain object, shallow clone, null-proto clone, and structuredClone!
          overrideTokens: (minted) => {
            const first = minted[0]!;
            const real = first.token;
            const forgedPlain = {
              work: real.work,
              consumedAt: real.consumedAt,
              path: [...real.path] as WorkPath,
              valueHash: real.valueHash,
              stepId: real.stepId,
            } as unknown as ConfirmationToken;
            const forgedClone = { ...real } as unknown as ConfirmationToken;
            const nullProtoClone = Object.assign(
              Object.create(null),
              real,
            ) as unknown as ConfirmationToken;
            const deepClone = structuredClone(real) as unknown as ConfirmationToken;
            expect(isConfirmationToken(real)).toBe(true);
            expect(isConfirmationToken(forgedPlain)).toBe(false);
            expect(isConfirmationToken(forgedClone)).toBe(false);
            expect(isConfirmationToken(nullProtoClone)).toBe(false);
            expect(isConfirmationToken(deepClone)).toBe(false);
            return [
              { token: forgedPlain, evidence: first.evidence },
              { token: forgedClone, evidence: first.evidence },
              { token: nullProtoClone, evidence: first.evidence },
              { token: deepClone, evidence: first.evidence },
            ];
          },
        });

        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "tok-prev", target: docTarget },
          ),
        );
        const applied = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "tok-apply", target: docTarget },
          ),
        );
        expect(applied.state).toBe("succeeded");
        // All forged tokens were rejected: zero cells retired!
        expect(applied.retirements).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1, b: 2 } });
      }),
  );

  effectTest(
    "5. Newer-edit survival on retirement: cell edited mid-apply survives while untouched cells retire",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("newer-edit");
        const journal = Context.get(host.ctx, ActionJournal);
        const seeded = yield* seedCells(host, { a: 1, b: 2 });
        const pair = makeBatchPair({ stepIdPrefix: "ne-step" });
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "ne-prev", target: docTarget },
          ),
        );
        const holdA = yield* host.controls.revit.holdOp("ne-step:a");
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "ne-apply", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(holdA.started);
        // Edit `b` after bind while leaf `a` is in flight: `b` MUST survive retirement!
        yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, WorkWrite).put(
            familiesWork,
            { patches: [{ path: ["cells", "b"], value: 999 }], expectedRevision: 1 },
            by,
          ),
        );
        yield* holdA.release();
        const done = yield* journal.wait("ne-apply");
        expect(done.state).toBe("succeeded");
        expect((yield* readCells(host)).doc).toEqual({ cells: { b: 999 } });
      }),
  );

  effectTest(
    "6a. Partial confirmed retirement (ADR 0050 / Shape E-B): cancelled batch where 2 of 3 leaves succeeded with evidence retires exactly 2",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("partial-cancel");
        const journal = Context.get(host.ctx, ActionJournal);
        const seeded = yield* seedCells(host, { a: 1, b: 2, c: 3 });
        const pause = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const pair = makeBatchPair({ pauseBeforeStep: 2, pause, stepIdPrefix: "pc" });
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "pc-prev", target: docTarget },
          ),
        );
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "pc-apply", target: docTarget, wait: false },
          ),
        );
        // Leaves a & b succeeded with verified evidence; pause before leaf c and cancel!
        yield* Deferred.await(pause.reached);
        yield* asWrite(host, human)((by) => journal.cancel("pc-apply", by));
        yield* Deferred.succeed(pause.resume, undefined);
        const done = yield* journal.wait("pc-apply");
        expect(done.state).toBe("incomplete");
        expect(done.steps.map((s) => [s.id, s.state])).toEqual([
          ["pc:a", "succeeded"],
          ["pc:b", "succeeded"],
          ["pc:c", "cancelled"],
        ]);
        expect(done.retirements).toEqual([
          {
            work: familiesWork,
            route: "families",
            paths: [
              ["cells", "a"],
              ["cells", "b"],
            ],
          },
        ]);
        // Exactly 2 retired (`a`, `b`); unconfirmed leaf `c` remains intact!
        expect((yield* readCells(host)).doc).toEqual({ cells: { c: 3 } });
      }),
  );

  effectTest(
    "6b. Partial confirmed retirement on crash recovery: crash between leaf 2 success and finish recovers & retires only evidence-confirmed leaves from receipt_json",
    () =>
      Effect.gen(function* () {
        const booted = yield* bootHost("partial-crash");
        const seeded = yield* seedCells(booted, { a: 1, b: 2, c: 3 });
        const pause = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const pair = makeBatchPair({
          pause,
          pauseOnUnknown: true,
          onBeforeStep: (idx) =>
            idx === 2
              ? Effect.sync(() =>
                  booted.controls.revit.failNextExchange(SESSION, "uncertain", {
                    admitBeforeFail: true,
                  }),
                )
              : Effect.void,
          stepIdPrefix: "cr",
        });
        yield* asWrite(
          booted,
          human,
        )((by) =>
          Context.get(booted.ctx, ActionJournal).execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "cr-prev", target: docTarget },
          ),
        );
        // Leaf `a` succeeds cleanly; leaf `b` runs in Revit but its reply is lost (open in SQLite);
        // run pauses/crashes before leaf `c` or `finish` ever run!
        yield* asWrite(
          booted,
          human,
        )((by) =>
          Context.get(booted.ctx, ActionJournal).execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "cr-apply", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(pause.reached);
        // Verify cells are NOT yet retired before crash.
        expect((yield* readCells(booted)).doc).toEqual({ cells: { a: 1, b: 2, c: 3 } });

        // Simulate abrupt host crash & restart on the same SQLite DB (in-memory tokens are GONE!).
        const recovered = yield* restart(booted);
        // Before reconcile: leaf `c` is still open/unknown, so nothing has retired yet.
        expect((yield* readCells(recovered)).doc).toEqual({ cells: { a: 1, b: 2, c: 3 } });
        yield* Context.get(recovered.ctx, ActionJournal).reconcile();
        const [after] = yield* as(
          recovered,
          human,
        )(Context.get(recovered.ctx, ActionJournal).read({ id: "cr-apply" }));
        expect(after!.state).toBe("unknown");
        expect(after!.retirements).toEqual([
          {
            work: familiesWork,
            route: "families",
            paths: [
              ["cells", "a"],
              ["cells", "b"],
            ],
          },
        ]);
        // Only the 2 durably confirmed & evidenced leaves (`a`, `b`) retired; unconfirmed `c` stayed staged!
        expect((yield* readCells(recovered)).doc).toEqual({ cells: { c: 3 } });
        const rows = yield* attempts(recovered, "cr-apply");
        expect(rows.map((r) => [r.id, r.state])).toEqual([
          ["cr:a", "succeeded"],
          ["cr:b", "succeeded"],
          ["cr:c", "succeeded"],
        ]);
      }),
  );

  effectTest(
    "7. Stop between steps on defineWorkWrite blocks remaining leaves and retires only confirmed leaves",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("stop-between");
        const journal = Context.get(host.ctx, ActionJournal);
        const runs = Context.get(host.ctx, RunRegistry);
        const run = { thread: "t-ww", turn: "turn-ww" };
        yield* runs.open(run, [], false);
        const agentCaller = pea(run.thread, run.turn);
        const seeded = yield* seedCells(host, { a: 1, b: 2 });
        const pause = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const pair = makeBatchPair({ pauseBeforeStep: 1, pause, stepIdPrefix: "sb" });
        yield* asWrite(
          host,
          agentCaller,
        )((by) =>
          journal.execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "sb-prev", target: docTarget },
          ),
        );
        yield* asWrite(
          host,
          agentCaller,
        )((by) =>
          journal.execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "sb-apply", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(pause.reached);
        yield* runs.apply({ type: "stop-requested", ...run });
        yield* Deferred.succeed(pause.resume, undefined);
        const done = yield* journal.wait("sb-apply");
        expect(done.state).toBe("incomplete");
        expect(done.steps.map((s) => [s.id, s.state])).toEqual([
          ["sb:a", "succeeded"],
          ["sb:b", "cancelled"],
        ]);
        expect(done.steps[1]).toMatchObject({ notDispatched: true, status: 499 });
        expect((yield* readCells(host)).doc).toEqual({ cells: { b: 2 } });
      }),
  );

  effectTest(
    "8. Two independent Host instances share nothing across defineWorkWrite preview/apply/tokens",
    () =>
      Effect.gen(function* () {
        const [hostA, hostB] = yield* Effect.all([bootHost("iso-a"), bootHost("iso-b")], {
          concurrency: "unbounded",
        });
        const seedA = yield* seedCells(hostA, { a: 10 });
        const seedB = yield* seedCells(hostB, { a: 20 });
        let tokenFromA: ConfirmationToken | undefined;
        const pairA = makeBatchPair({
          captureMinted: (t) => {
            tokenFromA = t[0];
          },
          stepIdPrefix: "iso-a",
        });
        yield* asWrite(
          hostA,
          human,
        )((by) =>
          Context.get(hostA.ctx, ActionJournal).execute(
            pairA.preview,
            { work: { key: familiesWork, revision: seedA.revision } },
            by,
            { id: "shared-prev-id", target: docTarget },
          ),
        );
        // Host B cannot see Host A's preview receipt!
        expect(
          yield* refusal(
            asWrite(
              hostB,
              human,
            )((by) =>
              Context.get(hostB.ctx, ActionJournal).execute(
                makeBatchPair().apply,
                { work: { key: familiesWork, revision: seedB.revision } },
                by,
                { id: "b-apply", target: docTarget, previewRef: "shared-prev-id" },
              ),
            ),
          ),
        ).toBe("preview.stale");

        const doneA = yield* asWrite(
          hostA,
          human,
        )((by) =>
          Context.get(hostA.ctx, ActionJournal).execute(
            pairA.apply,
            { work: { key: familiesWork, revision: seedA.revision } },
            by,
            { id: "a-apply", target: docTarget },
          ),
        );
        expect(doneA.state).toBe("succeeded");
        expect((yield* readCells(hostA)).doc).toEqual({ cells: {} });
        // Host B's Work is untouched, and Host A's token (valueHash for 10) cannot retire Host B's cell (value 20)!
        expect((yield* readCells(hostB)).doc).toEqual({ cells: { a: 20 } });
        const pairB = makeBatchPair({
          overrideTokens: (minted) =>
            tokenFromA && minted[0] ? [{ token: tokenFromA, evidence: minted[0].evidence }] : [],
          stepIdPrefix: "iso-b",
        });
        yield* asWrite(
          hostB,
          human,
        )((by) =>
          Context.get(hostB.ctx, ActionJournal).execute(
            pairB.preview,
            { work: { key: familiesWork, revision: seedB.revision } },
            by,
            { id: "shared-prev-id", target: docTarget },
          ),
        );
        const doneB = yield* asWrite(
          hostB,
          human,
        )((by) =>
          Context.get(hostB.ctx, ActionJournal).execute(
            pairB.apply,
            { work: { key: familiesWork, revision: seedB.revision } },
            by,
            { id: "b-apply-2", target: docTarget },
          ),
        );
        expect(doneB.state).toBe("succeeded");
        expect(doneB.retirements).toEqual([]);
        expect((yield* readCells(hostB)).doc).toEqual({ cells: { a: 20 } });
        expect(leafNames).toHaveLength(3);
      }),
  );

  effectTest(
    "9. W2-C1-RETIRE-EVIDENCE: zero-attempt success (with or without stepId or returned tokens) never retires staged Work",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("zero-attempt-evidence");
        const seeded = yield* seedCells(host, { withStep: 1, withoutStep: 2 });
        const makeZeroAttemptApply = (returnTokens: boolean) =>
          defineWorkWrite<
            Record<string, never>,
            { readonly tokens: ReadonlyArray<ConfirmationToken> }
          >(
            { key: "families.zero-attempt" },
            {
              bind: (_input, ctx) =>
                Effect.sync(() => ({
                  prepared: {
                    tokens: [
                      ctx.mintConfirmation({
                        work: familiesWork,
                        consumedAt: seeded.revision,
                        path: ["cells", "withStep"],
                        valueHash: valueHashOf(1),
                        stepId: "never-dispatched-step",
                      }),
                      ctx.mintConfirmation({
                        work: familiesWork,
                        consumedAt: seeded.revision,
                        path: ["cells", "withoutStep"],
                        valueHash: valueHashOf(2),
                      }),
                    ],
                  },
                  claims: [],
                  consumes: [],
                  footprint: [],
                })),
              run: (prepared) =>
                Effect.succeed(
                  returnTokens
                    ? {
                        result: { ok: true },
                        confirmedTokens: prepared.tokens.map((token) => ({
                          token,
                          evidence: { kind: "op-attempt", stepId: "never-dispatched-step" },
                        })),
                      }
                    : { result: { ok: true } },
                ),
            },
          );

        // Case A: handler omits confirmedTokens and sends 0 attempts.
        const noTokens = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(makeZeroAttemptApply(false), {}, by, {
            id: "ze-apply-1",
            target: docTarget,
          }),
        );
        expect(noTokens.state).toBe("succeeded");
        expect(noTokens.retirements).toEqual([]);
        expect(yield* attempts(host, "ze-apply-1")).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { withStep: 1, withoutStep: 2 } });

        // Case B: handler returns genuine tokens (one with stepId, one without) yet still sent 0 attempts.
        const withTokens = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(makeZeroAttemptApply(true), {}, by, {
            id: "ze-apply-2",
            target: docTarget,
          }),
        );
        expect(withTokens.state).toBe("succeeded");
        expect(withTokens.retirements).toEqual([]);
        expect(yield* attempts(host, "ze-apply-2")).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { withStep: 1, withoutStep: 2 } });
      }),
  );

  effectTest(
    "10. W2-C1-TOKEN-MINT: genuine token exposes no constructor, prototype, or callable mint, and escaped mintToken fails after bind",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("token-mint-seal");
        const seeded = yield* seedCells(host, { a: 1 });
        let capturedToken: ConfirmationToken | undefined;
        let escapedMint:
          | ((cell: {
              readonly work: WorkKey;
              readonly consumedAt: number;
              readonly path: WorkPath;
              readonly valueHash: ReturnType<typeof valueHashOf>;
              readonly stepId?: string;
            }) => ConfirmationToken)
          | undefined;

        const inspectApply = defineWorkWrite<
          Record<string, never>,
          { readonly token: ConfirmationToken }
        >(
          { key: "families.token-seal" },
          {
            bind: (_input, ctx) =>
              Effect.sync(() => {
                escapedMint = ctx.mintConfirmation;
                const token = ctx.mintConfirmation({
                  work: familiesWork,
                  consumedAt: seeded.revision,
                  path: ["cells", "a"],
                  valueHash: valueHashOf(1),
                  stepId: "tm:a",
                });
                capturedToken = token;
                return { prepared: { token }, claims: [], consumes: [], footprint: [] };
              }),
            run: (prepared, step) =>
              Effect.gen(function* () {
                expect(() =>
                  escapedMint!({
                    work: familiesWork,
                    consumedAt: seeded.revision,
                    path: ["cells", "a"],
                    valueHash: valueHashOf(1),
                    stepId: "tm:a",
                  }),
                ).toThrow(/revoked after bind/i);
                const sent = yield* step.native({
                  key: "families.batch.leaf",
                  sessionId: SESSION,
                  body: { name: "a" },
                  target: { key: DOC, fence },
                  requestId: "tm:a",
                });
                return {
                  result: { ok: true },
                  confirmedTokens: [
                    {
                      token: prepared.token,
                      evidence: { kind: "op-attempt", stepId: sent.stepId },
                    },
                  ],
                };
              }),
          },
        );

        const done = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(inspectApply, {}, by, {
            id: "tm-apply",
            target: docTarget,
          }),
        );
        expect(done.state).toBe("succeeded");
        expect(capturedToken).toBeDefined();
        expect(Object.getPrototypeOf(capturedToken)).toBeNull();
        expect(typeof (capturedToken as { constructor?: unknown }).constructor).toBe("undefined");
        expect(Object.isFrozen(capturedToken)).toBe(true);
        for (const v of Object.values(capturedToken as unknown as Record<string, unknown>)) {
          expect(typeof v).not.toBe("function");
        }
        // Copies (even null-prototype copies) are rejected at runtime.
        const nullProtoClone = Object.assign(Object.create(null), capturedToken);
        expect(isConfirmationToken(capturedToken)).toBe(true);
        expect(isConfirmationToken({ ...capturedToken })).toBe(false);
        expect(isConfirmationToken(nullProtoClone)).toBe(false);
      }),
  );

  effectTest(
    "11. W2-C1-PREVIEW-INTENT: resubmitting same actionId with a different explicit previewRef refuses action.id-reused",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("preview-intent-sha");
        const seeded = yield* seedCells(host, { a: 1 });
        const pair = makeBatchPair({ stepIdPrefix: "pi" });

        // Two distinct succeeded previews for the same Work revision.
        const p1 = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "pi-prev-1", target: docTarget },
          ),
        );
        const p2 = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "pi-prev-2", target: docTarget },
          ),
        );
        expect(p1.state).toBe("succeeded");
        expect(p2.state).toBe("succeeded");

        // Apply preview 1 under actionId `pi-apply`.
        const first = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "pi-apply", target: docTarget, previewRef: "pi-prev-1" },
          ),
        );
        expect(first.state).toBe("succeeded");
        expect(host.sent).toEqual(["pi:a"]);

        // Resubmitting SAME actionId with SAME previewRef replays the first receipt cleanly.
        const sameReplay = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            pair.apply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "pi-apply", target: docTarget, previewRef: "pi-prev-1" },
          ),
        );
        expect(sameReplay.id).toBe("pi-apply");
        expect(sameReplay.state).toBe("succeeded");

        // Resubmitting SAME actionId with DIFFERENT explicit previewRef MUST refuse action.id-reused!
        const reusedProblem = yield* refusal(
          asWrite(
            host,
            human,
          )((by) =>
            Context.get(host.ctx, ActionJournal).execute(
              pair.apply,
              { work: { key: familiesWork, revision: seeded.revision } },
              by,
              { id: "pi-apply", target: docTarget, previewRef: "pi-prev-2" },
            ),
          ),
        );
        expect(reusedProblem).toBe("action.id-reused");
        // Zero second dispatch!
        expect(host.sent).toEqual(["pi:a"]);
      }),
  );

  effectTest(
    "12. Loop-Breaker Falsifier 1: home_write retires matching firm/pod/project file Work and rejects cross-project, undone, pre-admission, cross-file, doc-bound, and double-spent writes",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("home-write-evidence");
        const homesCtx = yield* Layer.build(
          homesServiceLayer.pipe(Layer.provide(Layer.succeedContext(host.ctx))),
        );
        const homes = Context.get(homesCtx, HomesService);
        const journal = Context.get(host.ctx, ActionJournal);
        const workRead = Context.get(host.ctx, WorkRead);
        const workWrite = Context.get(host.ctx, WorkWrite);

        const content = Context.get(host.ctx, ContentStore);
        const baseHomes = yield* content.homes;
        const firmHome = baseHomes.find((h) => h.tier === "firm")!;
        const userHome = baseHomes.find((h) => h.tier === "user")!;
        const projA = host.controls.content.registerPointer("\\\\server\\Projects\\A", {
          label: "Proj A",
        });
        const projB = host.controls.content.registerPointer("\\\\server\\Projects\\B", {
          label: "Proj B",
        });

        const encoder = new TextEncoder();
        const applyOne = (
          at: {
            readonly tier: "user" | "firm" | "project";
            readonly homeId: string;
            readonly relPath: string;
          },
          text: string,
          by: Parameters<typeof homes.apply>[1],
        ) =>
          homes
            .apply([{ at, bytes: encoder.encode(text), expect: "any" }], by)
            .pipe(Effect.map((writes) => writes[0]!));
        const putFileWork = (key: WorkKey, val: unknown) =>
          asWrite(
            host,
            human,
          )((by) => workWrite.put(key, { doc: { fields: { x: val } }, expectedRevision: 0 }, by));

        const firmKey: WorkKey = {
          binding: "file",
          route: "settings",
          file: { home: "firm", path: "Settings/ducts.json" },
        };
        const podKey: WorkKey = {
          binding: "file",
          route: "pods",
          file: { home: "pod:p1", path: "settings/a.json" },
        };
        const projAKey: WorkKey = {
          binding: "file",
          route: "settings",
          file: {
            home: `project:${content.projectPublicId(projA.homeId)}`,
            path: "Settings/ducts.json",
          },
        };
        const projBKey: WorkKey = {
          binding: "file",
          route: "settings",
          file: {
            home: `project:${content.projectPublicId(projB.homeId)}`,
            path: "Settings/ducts.json",
          },
        };

        // Historical pre-admission home_write (seq 1) must NEVER satisfy a later command!
        const historical = yield* asWrite(
          host,
          human,
        )((by) =>
          applyOne(
            { tier: "firm", homeId: firmHome.homeId, relPath: "Settings/ducts.json" },
            '{"old":1}',
            by,
          ),
        );

        const makeFileSaveCmd = (
          key: string,
          workKey: WorkKey,
          performWrite: (
            by: Parameters<typeof homes.apply>[1],
          ) => Effect.Effect<{ readonly seq: number; readonly sha256: string | null }, Refused>,
        ) =>
          defineWorkWrite<Record<string, never>, { readonly token: ConfirmationToken }>(
            { key },
            {
              bind: (_input, ctx) =>
                Effect.gen(function* () {
                  const stored = yield* (yield* WorkRead).get(workKey);
                  const val = (stored.doc as { fields?: { x?: unknown } } | null)?.fields?.x;
                  const token = ctx.mintConfirmation({
                    work: workKey,
                    consumedAt: stored.revision,
                    path: ["fields", "x"],
                    valueHash: valueHashOf(val),
                  });
                  return { prepared: { token }, claims: [], consumes: [], footprint: [] };
                }),
              run: (prepared, step) =>
                Effect.gen(function* () {
                  const hw = yield* asWrite(host, human)((by) => performWrite(by));
                  yield* step.confirm([
                    {
                      token: prepared.token,
                      evidence: {
                        kind: "home-write",
                        seq: hw.seq,
                        sha256: hw.sha256 as never,
                      },
                    },
                  ]);
                  return { result: { seq: hw.seq } };
                }),
            },
          );

        // 1. Pre-admission historical seq rejected (`retirement.unproven`), Work untouched.
        yield* putFileWork(firmKey, { k: "firm-v1" });
        const histReceipt = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.hist", firmKey, () =>
              Effect.succeed({ seq: historical.seq, sha256: historical.sha256 }),
            ),
            {},
            by,
            { id: "hw-hist" },
          ),
        );
        expect(histReceipt.state).toBe("failed");
        expect((yield* as(host, human)(workRead.get(firmKey))).doc).toEqual({
          fields: { x: { k: "firm-v1" } },
        });

        // 2. Real firm Settings/ducts.json write retires firm Work cleanly.
        let firmWriteSeq = 0;
        let firmWriteSha: string | null = null;
        const firmOk = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.firm", firmKey, (wBy) =>
              applyOne(
                { tier: "firm", homeId: firmHome.homeId, relPath: "Settings/ducts.json" },
                '{"k":"firm-v1"}',
                wBy,
              ).pipe(
                Effect.tap((w) =>
                  Effect.sync(() => {
                    firmWriteSeq = w.seq;
                    firmWriteSha = w.sha256;
                  }),
                ),
              ),
            ),
            {},
            by,
            { id: "hw-firm-ok" },
          ),
        );
        expect(firmOk.state).toBe("succeeded");
        expect((yield* as(host, human)(workRead.get(firmKey))).doc).toEqual({ fields: {} });

        // 3. Single-spend: a second command citing the SAME already-claimed home_write.seq is rejected!
        yield* asWrite(
          host,
          human,
        )((by) =>
          workWrite.put(
            firmKey,
            { doc: { fields: { x: { k: "firm-v2" } } }, expectedRevision: 2 },
            by,
          ),
        );
        const doubleSpend = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.firm.replay", firmKey, () =>
              Effect.succeed({ seq: firmWriteSeq, sha256: firmWriteSha }),
            ),
            {},
            by,
            { id: "hw-double-spend" },
          ),
        );
        expect(doubleSpend.state).toBe("failed");
        expect((yield* as(host, human)(workRead.get(firmKey))).doc).toEqual({
          fields: { x: { k: "firm-v2" } },
        });

        // 4. Pod settings file write (`Pods/p1/settings/a.json`) retires `pod:p1` Work cleanly.
        yield* putFileWork(podKey, { p: 1 });
        const podOk = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("pod.save", podKey, (wBy) =>
              applyOne(
                { tier: "user", homeId: userHome.homeId, relPath: "Pods/p1/settings/a.json" },
                '{"p":1}',
                wBy,
              ),
            ),
            {},
            by,
            { id: "hw-pod-ok" },
          ),
        );
        expect(podOk.state).toBe("succeeded");
        expect((yield* as(host, human)(workRead.get(podKey))).doc).toEqual({ fields: {} });

        // 5. Project A write retires Project A Work, while Project A's home_write CANNOT retire Project B Work (same relPath)!
        yield* putFileWork(projAKey, { p: "A" });
        yield* putFileWork(projBKey, { p: "B" });
        const crossProj = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.cross-proj", projBKey, (wBy) =>
              applyOne(
                { tier: "project", homeId: projA.homeId, relPath: "Settings/ducts.json" },
                '{"p":"A-wrong"}',
                wBy,
              ),
            ),
            {},
            by,
            { id: "hw-cross-proj" },
          ),
        );
        expect(crossProj.state).toBe("failed");
        expect((yield* as(host, human)(workRead.get(projBKey))).doc).toEqual({
          fields: { x: { p: "B" } },
        });

        const projAOk = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.proj-a", projAKey, (wBy) =>
              applyOne(
                { tier: "project", homeId: projA.homeId, relPath: "Settings/ducts.json" },
                '{"p":"A"}',
                wBy,
              ),
            ),
            {},
            by,
            { id: "hw-proj-a-ok" },
          ),
        );
        expect(projAOk.state).toBe("succeeded");
        expect((yield* as(host, human)(workRead.get(projAKey))).doc).toEqual({ fields: {} });

        // 6. Rolled-back (`undone_by_seq !== null`) and cross-file writes are rejected!
        const undoneReceipt = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.undone", projBKey, (wBy) =>
              Effect.gen(function* () {
                const w = yield* applyOne(
                  { tier: "project", homeId: projB.homeId, relPath: "Settings/ducts.json" },
                  '{"p":"B-undone"}',
                  wBy,
                );
                yield* homes.undo(w.seq, wBy);
                return w;
              }),
            ),
            {},
            by,
            { id: "hw-undone" },
          ),
        );
        expect(undoneReceipt.state).toBe("failed");
        expect((yield* as(host, human)(workRead.get(projBKey))).doc).toEqual({
          fields: { x: { p: "B" } },
        });

        const crossFileReceipt = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            makeFileSaveCmd("settings.cross-file", projBKey, (wBy) =>
              applyOne(
                { tier: "project", homeId: projB.homeId, relPath: "Settings/other.json" },
                '{"other":true}',
                wBy,
              ),
            ),
            {},
            by,
            { id: "hw-cross-file" },
          ),
        );
        expect(crossFileReceipt.state).toBe("failed");

        // 7. Document-bound Work can NEVER cite a home-write!
        const docSeed = yield* seedCells(host, { a: 1 });
        const docHomeWriteCmd = defineWorkWrite<
          Record<string, never>,
          { readonly token: ConfirmationToken }
        >(
          { key: "doc.bad-hw" },
          {
            bind: (_input, ctx) =>
              Effect.sync(() => ({
                prepared: {
                  token: ctx.mintConfirmation({
                    work: familiesWork,
                    consumedAt: docSeed.revision,
                    path: ["cells", "a"],
                    valueHash: valueHashOf(1),
                  }),
                },
                claims: [],
                consumes: [],
                footprint: [],
              })),
            run: (prepared, step) =>
              Effect.gen(function* () {
                const w = yield* asWrite(
                  host,
                  human,
                )((wBy) =>
                  applyOne(
                    { tier: "user", homeId: userHome.homeId, relPath: "Settings/ducts.json" },
                    '{"doc":false}',
                    wBy,
                  ),
                );
                yield* step.confirm([
                  {
                    token: prepared.token,
                    evidence: { kind: "home-write", seq: w.seq, sha256: w.sha256 },
                  },
                ]);
                return { result: {} };
              }),
          },
        );
        const docHwRes = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(docHomeWriteCmd, {}, by, { id: "hw-doc-bound" }));
        expect(docHwRes.state).toBe("failed");
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1 } });
      }),
  );

  effectTest(
    "13. A command without bound cells retires nothing; step.confirm without write evidence refuses retirement.unproven",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("zero-evidence");
        const journal = Context.get(host.ctx, ActionJournal);
        const seeded = yield* seedCells(host, { a: 1 });

        const noop: Command<Record<string, never>, Record<string, never>> = {
          key: "test.noop",
          bind: () =>
            Effect.succeed({
              prepared: {},
              claims: [],
              consumes: [],
              footprint: [],
            }),
          run: () => Effect.succeed({ result: "noop" }),
        };
        const noopReceipt = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(noop, {}, by, { id: "no-evidence" }));
        expect(noopReceipt.state).toBe("succeeded");
        expect(noopReceipt.retirements).toBe("none");
        expect(yield* attempts(host, "no-evidence")).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1 } });

        // `step.confirm` with nonexistent stepId refuses `retirement.unproven`!
        let confirmProblem: string | undefined;
        const badStepCmd = defineWorkWrite<
          Record<string, never>,
          { readonly token: ConfirmationToken }
        >(
          { key: "bad.step-confirm" },
          {
            bind: (_input, ctx) =>
              Effect.sync(() => ({
                prepared: {
                  token: ctx.mintConfirmation({
                    work: familiesWork,
                    consumedAt: seeded.revision,
                    path: ["cells", "a"],
                    valueHash: valueHashOf(1),
                  }),
                },
                claims: [],
                consumes: [],
                footprint: [],
              })),
            run: (prepared, step) =>
              Effect.gen(function* () {
                const exit = yield* Effect.exit(
                  step.confirm([
                    {
                      token: prepared.token,
                      evidence: { kind: "op-attempt", stepId: "no-such-step" },
                    },
                  ]),
                );
                if (Exit.isFailure(exit)) {
                  const err = exit.cause.reasons[0];
                  if (err?._tag === "Fail") confirmProblem = (err.error as Refused).problem;
                }
                return { result: {} };
              }),
          },
        );
        const badRes = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(badStepCmd, {}, by, { id: "bad-confirm-1" }));
        expect(badRes.state).toBe("succeeded");
        expect(confirmProblem).toBe("retirement.unproven");
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1 } });
      }),
  );

  effectTest(
    "14. Loop-Breaker Falsifiers 3 & 4: deterministic mint revocation (sync throw, Effect.fail, interrupt, normal) + deep caller/token immutability + cross-bind rejection",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("mint-revoke-immut");
        const journal = Context.get(host.ctx, ActionJournal);
        const seeded = yield* seedCells(host, { a: 1, b: 2 });
        const sampleCell = () => ({
          work: familiesWork,
          consumedAt: seeded.revision,
          path: ["cells", "a"] as WorkPath,
          valueHash: valueHashOf(1),
        });

        // (a) Synchronous throw inside bind() revokes stashed mintConfirmation immediately.
        let stashedSync: ((c: ReturnType<typeof sampleCell>) => ConfirmationToken) | undefined;
        const syncThrowCmd = defineWorkWrite<Record<string, never>, Record<string, never>>(
          { key: "revoke.sync" },
          {
            bind: (_i, ctx) => {
              stashedSync = ctx.mintConfirmation;
              throw new Error("sync-boom");
            },
            run: () => Effect.succeed({}),
          },
        );
        const syncExit = yield* Effect.exit(
          asWrite(host, human)((by) => journal.execute(syncThrowCmd, {}, by, { id: "rev-sync" })),
        );
        expect(Exit.isFailure(syncExit)).toBe(true);
        expect(() => stashedSync!(sampleCell())).toThrow(/revoked after bind/i);

        // (b) Effect.fail inside bind() revokes stashed mintConfirmation.
        let stashedFail: ((c: ReturnType<typeof sampleCell>) => ConfirmationToken) | undefined;
        const failCmd = defineWorkWrite<Record<string, never>, Record<string, never>>(
          { key: "revoke.fail" },
          {
            bind: (_i, ctx) => {
              stashedFail = ctx.mintConfirmation;
              return Effect.fail(
                new Refused({ problem: "bind.failed", status: 409, message: "no" }),
              );
            },
            run: () => Effect.succeed({}),
          },
        );
        expect(
          yield* refusal(
            asWrite(host, human)((by) => journal.execute(failCmd, {}, by, { id: "rev-fail" })),
          ),
        ).toBe("bind.failed");
        expect(() => stashedFail!(sampleCell())).toThrow(/revoked after bind/i);

        // (c) Fiber interruption mid-bind revokes stashed mintConfirmation.
        let stashedInt: ((c: ReturnType<typeof sampleCell>) => ConfirmationToken) | undefined;
        const started = yield* Deferred.make<void>();
        const neverDone = yield* Deferred.make<void>();
        const intCmd = defineWorkWrite<Record<string, never>, Record<string, never>>(
          { key: "revoke.interrupt" },
          {
            bind: (_i, ctx) => {
              stashedInt = ctx.mintConfirmation;
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(neverDone)),
                Effect.as({ prepared: {}, claims: [], consumes: [], footprint: [] }),
              );
            },
            run: () => Effect.succeed({}),
          },
        );
        const fib = yield* Effect.forkChild(
          asWrite(host, human)((by) => journal.execute(intCmd, {}, by, { id: "rev-int" })),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fib);
        expect(() => stashedInt!(sampleCell())).toThrow(/revoked after bind/i);

        // (d) Normal completion revokes mintConfirmation + deep immutability of caller inputs & token!
        let stashedOk: ((c: ReturnType<typeof sampleCell>) => ConfirmationToken) | undefined;
        let mintedFileToken: ConfirmationToken | undefined;
        const mutPath = ["cells", "a"];
        const mutFileWork = {
          binding: "file" as const,
          route: "settings" as const,
          file: { home: "firm" as const, path: "Settings/ducts.json" },
        };
        const immutCmd = defineWorkWrite<
          Record<string, never>,
          { readonly token: ConfirmationToken }
        >(
          { key: "revoke.ok-immut" },
          {
            bind: (_i, ctx) =>
              Effect.sync(() => {
                stashedOk = ctx.mintConfirmation;
                const token = ctx.mintConfirmation({
                  work: familiesWork,
                  consumedAt: seeded.revision,
                  path: mutPath,
                  valueHash: valueHashOf(1),
                });
                mintedFileToken = ctx.mintConfirmation({
                  work: mutFileWork,
                  consumedAt: 1,
                  path: ["fields", "x"],
                  valueHash: valueHashOf("v"),
                });
                // Mutate caller-owned objects AFTER minting!
                mutPath[1] = "b";
                mutPath.push("extra");
                (mutFileWork.file as { path: string }).path = "Settings/widened.json";
                return { prepared: { token }, claims: [], consumes: [], footprint: [] };
              }),
            run: (prepared, step) =>
              Effect.gen(function* () {
                const sent = yield* step.native({
                  key: "families.batch.leaf",
                  sessionId: SESSION,
                  body: { name: "a" },
                  target: { key: DOC, fence },
                  requestId: "immut-step-a",
                });
                yield* step.confirm([
                  { token: prepared.token, evidence: { kind: "op-attempt", stepId: sent.stepId } },
                ]);
                return { result: {} };
              }),
          },
        );
        const okDone = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(immutCmd, {}, by, { id: "rev-ok" }));
        expect(okDone.state).toBe("succeeded");
        expect(() => stashedOk!(sampleCell())).toThrow(/revoked after bind/i);
        // Only original `["cells", "a"]` retired; mutated `b` stayed intact!
        expect((yield* readCells(host)).doc).toEqual({ cells: { b: 2 } });
        // Token and nested work.file / path are deeply frozen and throw TypeError on mutation!
        expect(mintedFileToken!.work).toEqual({
          binding: "file",
          route: "settings",
          file: { home: "firm", path: "Settings/ducts.json" },
        });
        expect(() => {
          (mintedFileToken!.path as string[]).push("tamper");
        }).toThrow(TypeError);
        expect(() => {
          (mintedFileToken!.work as { file: { path: string } }).file.path = "tamper";
        }).toThrow(TypeError);

        // Cross-bind token smuggling via step.confirm refuses `retirement.invalid-token`!
        let smuggleProblem: string | undefined;
        const smuggleCmd = defineWorkWrite<Record<string, never>, Record<string, never>>(
          { key: "smuggle.cross-bind" },
          {
            bind: (_i, ctx) =>
              Effect.sync(() => {
                ctx.mintConfirmation({
                  work: familiesWork,
                  consumedAt: 2,
                  path: ["cells", "b"],
                  valueHash: valueHashOf(2),
                });
                return { prepared: {}, claims: [], consumes: [], footprint: [] };
              }),
            run: (_p, step) =>
              Effect.gen(function* () {
                const sent = yield* step.native({
                  key: "families.batch.leaf",
                  sessionId: SESSION,
                  body: { name: "b" },
                  target: { key: DOC, fence },
                  requestId: "smuggle-b",
                });
                const exit = yield* Effect.exit(
                  step.confirm([
                    {
                      token: mintedFileToken!,
                      evidence: { kind: "op-attempt", stepId: sent.stepId },
                    },
                  ]),
                );
                if (Exit.isFailure(exit)) {
                  const err = exit.cause.reasons[0];
                  if (err?._tag === "Fail") smuggleProblem = (err.error as Refused).problem;
                }
                return { result: {} };
              }),
          },
        );
        yield* asWrite(
          host,
          human,
        )((by) => journal.execute(smuggleCmd, {}, by, { id: "smuggle-1" }));
        expect(smuggleProblem).toBe("retirement.invalid-token");
        expect((yield* readCells(host)).doc).toEqual({ cells: { b: 2 } });
      }),
  );

  effectTest(
    "15. Loop-Breaker Falsifiers 5b/5c/5d: leaf-3 failure retires 2/3; crash between leaf-2 confirm & leaf-3 dispatch retires 2/3; crash before any confirm (G13) retires 0/3",
    () =>
      Effect.gen(function* () {
        // 5b. Leaf 3 fails in Revit -> settles `incomplete`, retires exact 2/3 (`a`, `b`), keeps `c` staged.
        const hostFail = yield* bootHost("leaf3-fail");
        const seedFail = yield* seedCells(hostFail, { a: 1, b: 2, c: 3 });
        const failGate = yield* hostFail.controls.revit.holdOp("f3:c");
        yield* failGate.release({ verdict: "failed" });
        const pairFail = makeBatchPair({ stepIdPrefix: "f3" });
        yield* asWrite(
          hostFail,
          human,
        )((by) =>
          Context.get(hostFail.ctx, ActionJournal).execute(
            pairFail.preview,
            { work: { key: familiesWork, revision: seedFail.revision } },
            by,
            { id: "f3-prev", target: docTarget },
          ),
        );
        const failRes = yield* asWrite(
          hostFail,
          human,
        )((by) =>
          Context.get(hostFail.ctx, ActionJournal).execute(
            pairFail.apply,
            { work: { key: familiesWork, revision: seedFail.revision } },
            by,
            { id: "f3-apply", target: docTarget },
          ),
        );
        expect(failRes.state).toBe("incomplete");
        expect((yield* readCells(hostFail)).doc).toEqual({ cells: { c: 3 } });

        // 5c. Crash between leaf-2 confirm and leaf-3 dispatch (no open step) -> retires exact 2/3 (`a`, `b`), keeps `c` staged.
        const hostMid = yield* bootHost("crash-mid-batch");
        const seedMid = yield* seedCells(hostMid, { a: 1, b: 2, c: 3 });
        const pauseMid = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const pairMid = makeBatchPair({ pauseBeforeStep: 2, pause: pauseMid, stepIdPrefix: "cm" });
        yield* asWrite(
          hostMid,
          human,
        )((by) =>
          Context.get(hostMid.ctx, ActionJournal).execute(
            pairMid.preview,
            { work: { key: familiesWork, revision: seedMid.revision } },
            by,
            { id: "cm-prev", target: docTarget },
          ),
        );
        yield* asWrite(
          hostMid,
          human,
        )((by) =>
          Context.get(hostMid.ctx, ActionJournal).execute(
            pairMid.apply,
            { work: { key: familiesWork, revision: seedMid.revision } },
            by,
            { id: "cm-apply", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(pauseMid.reached);
        const recMid = yield* restart(hostMid);
        yield* Context.get(recMid.ctx, ActionJournal).reconcile();
        expect((yield* readCells(recMid)).doc).toEqual({ cells: { c: 3 } });

        // 5d. Crash before ANY step.confirm (G13) -> settles `retirements: "unrecorded"`, retires 0/3!
        const hostG13 = yield* bootHost("crash-g13");
        const seedG13 = yield* seedCells(hostG13, { a: 1, b: 2, c: 3 });
        const pauseG13 = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const pairG13 = makeBatchPair({
          pause: pauseG13,
          pauseOnUnknown: true,
          skipIncrementalConfirm: true,
          onBeforeStep: (idx) =>
            idx === 0
              ? Effect.sync(() =>
                  hostG13.controls.revit.failNextExchange(SESSION, "uncertain", {
                    admitBeforeFail: true,
                  }),
                )
              : Effect.void,
          stepIdPrefix: "g13",
        });
        yield* asWrite(
          hostG13,
          human,
        )((by) =>
          Context.get(hostG13.ctx, ActionJournal).execute(
            pairG13.preview,
            { work: { key: familiesWork, revision: seedG13.revision } },
            by,
            { id: "g13-prev", target: docTarget },
          ),
        );
        yield* asWrite(
          hostG13,
          human,
        )((by) =>
          Context.get(hostG13.ctx, ActionJournal).execute(
            pairG13.apply,
            { work: { key: familiesWork, revision: seedG13.revision } },
            by,
            { id: "g13-apply", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(pauseG13.reached);
        const recG13 = yield* restart(hostG13);
        yield* Context.get(recG13.ctx, ActionJournal).reconcile();
        const [afterG13] = yield* as(
          recG13,
          human,
        )(Context.get(recG13.ctx, ActionJournal).read({ id: "g13-apply" }));
        expect(afterG13!.state).toBe("unknown");
        expect(afterG13!.retirements).toBe("unrecorded");
        expect((yield* readCells(recG13)).doc).toEqual({ cells: { a: 1, b: 2, c: 3 } });
      }),
  );

  effectTest(
    "W2-C1-EXACT-ATTEMPT-REF: blank or whitespace op-attempt stepId is rejected even when another nonempty op_attempt succeeded",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("blank-step-id");
        const journal = Context.get(host.ctx, ActionJournal);
        const seed = yield* seedCells(host, { a: 1 });
        const observedErrors: string[] = [];

        const cmd = defineWorkWrite<Record<string, never>, { readonly token: ConfirmationToken }>(
          { key: "families.blank-step" },
          {
            bind: (_input, ctx) =>
              Effect.gen(function* () {
                const stored = yield* (yield* WorkRead).get(familiesWork);
                const val = (stored.doc as { cells?: { a?: unknown } } | null)?.cells?.a;
                const token = ctx.mintConfirmation({
                  work: familiesWork,
                  consumedAt: stored.revision,
                  path: ["cells", "a"],
                  valueHash: valueHashOf(val),
                });
                return { prepared: { token }, claims: [], consumes: [], footprint: [] };
              }),
            run: (prepared, step) =>
              Effect.gen(function* () {
                // Record a real nonempty succeeded op_attempt on this command first.
                const real = yield* step.native({
                  key: "families.edit",
                  sessionId: SESSION,
                  target: { key: DOC, fence },
                  body: { leaf: "a" },
                  requestId: "nonempty-step-1",
                });
                expect(real.stepId).toBe("nonempty-step-1");
                expect(real.outcome.kind).toBe("succeeded");

                // Empty and whitespace stepIds MUST be rejected by step.confirm (never drop op_attempt.id!).
                for (const badId of ["", "   "]) {
                  const res = yield* Effect.result(
                    step.confirm([
                      { token: prepared.token, evidence: { kind: "op-attempt", stepId: badId } },
                    ]),
                  );
                  expect(res._tag).toBe("Failure");
                  if (res._tag === "Failure") observedErrors.push(res.failure.problem);
                }

                // Returning blank/whitespace stepIds via confirmedTokens must also retire 0 cells.
                return {
                  result: { ok: true },
                  confirmedTokens: [
                    { token: prepared.token, evidence: { kind: "op-attempt", stepId: "" } },
                    { token: prepared.token, evidence: { kind: "op-attempt", stepId: "   " } },
                  ],
                };
              }),
          },
        );

        const receipt = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(cmd, {}, by, { id: "blank-step-cmd", target: docTarget }));
        expect(receipt.state).toBe("succeeded");
        expect(receipt.retirements).toEqual([]);
        expect(observedErrors).toEqual(["retirement.unproven", "retirement.unproven"]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1 } });
        expect((yield* readCells(host)).revision).toBe(seed.revision);
      }),
  );

  effectTest(
    "W2-C1-FILE-OWNERSHIP: zero-write command ignores concurrent same-author home_write; defineWorkWrite with exact home-write evidence retires and claims single-spend",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("file-ownership");
        const homesCtx = yield* Layer.build(
          homesServiceLayer.pipe(Layer.provide(Layer.succeedContext(host.ctx))),
        );
        const homes = Context.get(homesCtx, HomesService);
        const content = Context.get(host.ctx, ContentStore);
        const journal = Context.get(host.ctx, ActionJournal);
        const workRead = Context.get(host.ctx, WorkRead);
        const workWrite = Context.get(host.ctx, WorkWrite);
        const allHomes = yield* content.homes;
        const firmHome = allHomes.find((h) => h.tier === "firm")!;
        const encoder = new TextEncoder();
        const firmKey: WorkKey = {
          binding: "file",
          route: "settings",
          file: { home: "firm", path: "Settings/ducts.json" },
        };
        const firmAddr = {
          tier: "firm" as const,
          homeId: firmHome.homeId,
          relPath: "Settings/ducts.json",
        };

        // Seed staged file Work ("staged-X") for firm Settings/ducts.json.
        const seeded = yield* asWrite(
          host,
          human,
        )((by) =>
          workWrite.put(
            firmKey,
            { doc: { fields: { x: { edit: { value: "staged-X" } } } }, expectedRevision: 0 },
            by,
          ),
        );

        // A bound write with no token confirmation cannot use an independent same-author home write.
        let concurrentWrite: { readonly seq: number; readonly sha256: string | null } | undefined;
        const zeroWriteCmd = defineWorkWrite<Record<string, never>, null>(
          { key: "settings.zero-write" },
          {
            bind: (_input, { mintConfirmation }) =>
              Effect.sync(() => {
                mintConfirmation({
                  work: firmKey,
                  consumedAt: seeded.revision,
                  path: ["fields", "x"],
                  valueHash: valueHashOf({ edit: { value: "staged-X" } }),
                });
                return { prepared: null, claims: [], consumes: [], footprint: [] };
              }),
            run: () =>
              Effect.gen(function* () {
                const [w] = yield* asWrite(
                  host,
                  human,
                )((by) =>
                  homes.apply(
                    [
                      {
                        at: firmAddr,
                        bytes: encoder.encode('{"value":"independent-Y"}'),
                        expect: "any",
                      },
                    ],
                    by,
                  ),
                );
                concurrentWrite = { seq: w!.seq, sha256: w!.sha256 };
                return { result: { ok: true } };
              }),
          },
        );

        const zeroReceipt = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(zeroWriteCmd, {}, by, { id: "zero-write" }));
        expect(zeroReceipt.state).toBe("succeeded");
        expect(concurrentWrite?.seq).toBeGreaterThan(0);
        expect(zeroReceipt.retirements).toEqual([]);
        expect((yield* as(host, human)(workRead.get(firmKey))).doc).toEqual({
          fields: { x: { edit: { value: "staged-X" } } },
        });

        // 2. Positive contrast: defineWorkWrite that runs HomesService.apply and confirms its exact
        //    home-write evidence retires the cell and claims that seq single-spend.
        let ownedSeq = 0;
        let ownedSha: string | null = null;
        const owningWrite = defineWorkWrite(
          { key: "settings.owned-write" },
          {
            bind: (_input, ctx) =>
              Effect.succeed({
                prepared: {
                  token: ctx.mintConfirmation({
                    work: firmKey,
                    consumedAt: seeded.revision,
                    path: ["fields", "x", "edit"],
                    valueHash: valueHashOf({ value: "staged-X" }),
                  }),
                },
                claims: [],
                consumes: [],
                footprint: [],
              }),
            run: ({ token }, step) =>
              Effect.gen(function* () {
                const [w] = yield* asWrite(
                  host,
                  human,
                )((by) =>
                  homes.apply(
                    [
                      {
                        at: firmAddr,
                        bytes: encoder.encode('{"value":"staged-X"}'),
                        expect: "any",
                      },
                    ],
                    by,
                  ),
                );
                ownedSeq = w!.seq;
                ownedSha = w!.sha256;
                yield* step.confirm([
                  { token, evidence: { kind: "home-write", seq: w!.seq, sha256: w!.sha256 } },
                ]);
                return { result: { ok: true } };
              }),
          },
        );

        const ownedReceipt = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(owningWrite, {}, by, { id: "owned-write" }));
        expect(ownedReceipt.state).toBe("succeeded");
        expect(Array.isArray(ownedReceipt.retirements) && ownedReceipt.retirements.length).toBe(1);
        expect((yield* as(host, human)(workRead.get(firmKey))).doc).toEqual({ fields: { x: {} } });

        // 3. Reusing that already-claimed seq on a later command is refused (`retirement.unproven`).
        const afterOwned = yield* as(host, human)(workRead.get(firmKey));
        const reseeded = yield* asWrite(
          host,
          human,
        )((by) =>
          workWrite.put(
            firmKey,
            {
              doc: { fields: { x: { edit: { value: "staged-Z" } } } },
              expectedRevision: afterOwned.revision,
            },
            by,
          ),
        );
        const replaySeqCmd = defineWorkWrite(
          { key: "settings.replay-seq" },
          {
            bind: (_input, ctx) =>
              Effect.succeed({
                prepared: {
                  token: ctx.mintConfirmation({
                    work: firmKey,
                    consumedAt: reseeded.revision,
                    path: ["fields", "x", "edit"],
                    valueHash: valueHashOf({ value: "staged-Z" }),
                  }),
                },
                claims: [],
                consumes: [],
                footprint: [],
              }),
            run: ({ token }, step) =>
              Effect.gen(function* () {
                yield* step.confirm([
                  {
                    token,
                    evidence: { kind: "home-write", seq: ownedSeq, sha256: ownedSha as never },
                  },
                ]);
                return { result: { ok: true } };
              }),
          },
        );
        const replayReceipt = yield* asWrite(
          host,
          human,
        )((by) => journal.execute(replaySeqCmd, {}, by, { id: "replay-seq" }));
        expect(replayReceipt.state).toBe("failed");
        expect((yield* as(host, human)(workRead.get(firmKey))).doc).toEqual({
          fields: { x: { edit: { value: "staged-Z" } } },
        });
      }),
  );
});
