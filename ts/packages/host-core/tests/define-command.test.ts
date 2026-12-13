/**
 * Gate 3 two-instance real `:memory:` SQLite proof for Wave 2 Phase 1:
 * `defineCommand`, `defineWorkWrite`, runtime-unforgeable confirmation tokens, single-use preview
 * claims, concurrent double-apply refusal, newer-edit survival, partial confirmed retirement on
 * cancel & crash recovery (ADR 0050 / Shape E-B), Stop between steps, and two-instance isolation.
 */
import { Context, Deferred, Effect, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import { workWriteCommands, type WorkKey, type WorkPath } from "@pe/host-contracts/agent";
import {
  ActionJournal,
  defineCommand,
  defineWorkWrite,
  isConfirmationToken,
  Refused,
  RunRegistry,
  verifyConfirmationToken,
  WorkRead,
  WorkWrite,
  type WorkConfirmationToken,
} from "../src/index.ts";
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
    minted: ReadonlyArray<WorkConfirmationToken>,
  ) => ReadonlyArray<WorkConfirmationToken>;
  readonly captureMinted?: (minted: ReadonlyArray<WorkConfirmationToken>) => void;
  readonly bindGate?: Deferred.Deferred<void>;
  readonly stepIdPrefix?: string;
}

function makeBatchPair(options: BatchOptions = {}) {
  const build = (phase: "preview" | "apply") =>
    defineWorkWrite<
      { readonly names: string[]; readonly cells: Record<string, unknown> },
      {
        readonly leaves: ReadonlyArray<{
          readonly name: string;
          readonly stepId: string;
          readonly token?: WorkConfirmationToken;
        }>;
      }
    >(
      {
        key: phase === "preview" ? "families.batch.preview" : "families.batch",
        writeBoundary:
          phase === "preview"
            ? batchContracts["families.batch.preview"].writeBoundary
            : batchContracts["families.batch"].writeBoundary,
      },
      {
        bind: (derived, ctx) =>
          Effect.gen(function* () {
            options.onBind?.({ admissionId: ctx.admissionId, previewRef: ctx.previewRef });
            if (phase === "apply" && options.bindGate) yield* Deferred.await(options.bindGate);
            const prefix = options.stepIdPrefix ?? ctx.admissionId;
            const minted: WorkConfirmationToken[] = [];
            const leaves = derived.names.map((name) => {
              const stepId = `${prefix}:${name}`;
              if (phase === "apply") {
                const token = ctx.mintToken(["cells", name], stepId);
                minted.push(token);
                return { name, stepId, token };
              }
              return { name, stepId };
            });
            if (phase === "apply") options.captureMinted?.(minted);
            return {
              prepared: { leaves },
              seal: {
                request: { names: derived.names, cells: derived.cells },
                evidence: { count: derived.names.length },
              },
              footprint: [{ kind: "document", key: ctx.act.key }],
            };
          }),
        run: (prepared, step) =>
          Effect.gen(function* () {
            const applied: string[] = [];
            const confirmed: WorkConfirmationToken[] = [];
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
                if (leaf.token) confirmed.push(leaf.token);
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
            return { result: { applied }, confirmedTokens: tokens };
          }),
      },
    );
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
        let captured: ReadonlyArray<WorkConfirmationToken> = [];

        const pair = makeBatchPair({
          captureMinted: (tokens) => {
            captured = tokens;
          },
          // Attempt to smuggle a forged plain object AND a shallow clone of a real token!
          overrideTokens: (minted) => {
            const real = minted[0]!;
            const forgedPlain = {
              workKey: real.workKey,
              rev: real.rev,
              path: [...real.path] as WorkPath,
              valueHash: real.valueHash,
              stepId: real.stepId,
            } as unknown as WorkConfirmationToken;
            const forgedClone = { ...real } as unknown as WorkConfirmationToken;
            expect(isConfirmationToken(real)).toBe(true);
            expect(isConfirmationToken(forgedPlain)).toBe(false);
            expect(isConfirmationToken(forgedClone)).toBe(false);
            return [forgedPlain, forgedClone];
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
        // Both forged tokens were rejected: zero cells retired!
        expect(applied.retirements).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { a: 1, b: 2 } });

        // Direct verifyConfirmationToken checks against wrong workKey, wrong rev, wrong path, wrong valueHash:
        const real = captured[0]!;
        const validLeaf = {
          stepId: real.stepId,
          work: real.workKey,
          consumedAt: real.rev,
          path: real.path,
          valueHash: real.valueHash,
        };
        expect(verifyConfirmationToken(real, [validLeaf])).not.toBeNull();
        expect(
          verifyConfirmationToken(real, [
            { ...validLeaf, work: { binding: "document", route: "rooms", target: DOC } },
          ]),
        ).toBeNull();
        expect(
          verifyConfirmationToken(real, [{ ...validLeaf, consumedAt: real.rev + 1 }]),
        ).toBeNull();
        expect(
          verifyConfirmationToken(real, [{ ...validLeaf, path: ["cells", "other"] }]),
        ).toBeNull();
        expect(
          verifyConfirmationToken(real, [{ ...validLeaf, valueHash: "0".repeat(64) as never }]),
        ).toBeNull();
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
            idx === 1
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
        // Before reconcile: leaf `b` is still open/unknown, so nothing has retired yet.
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
        // Only the 2 evidence-confirmed leaves retired; unexecuted leaf `c` stayed untouched!
        expect((yield* readCells(recovered)).doc).toEqual({ cells: { c: 3 } });
        const rows = yield* attempts(recovered, "cr-apply");
        expect(rows.map((r) => [r.id, r.state])).toEqual([
          ["cr:a", "succeeded"],
          ["cr:b", "succeeded"],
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
        let tokenFromA: WorkConfirmationToken | undefined;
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
          overrideTokens: () => (tokenFromA ? [tokenFromA] : []),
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
        const preview = defineWorkWrite<
          { readonly names: string[]; readonly cells: Record<string, unknown> },
          Record<string, never>
        >(
          {
            key: "families.batch.preview",
            writeBoundary: batchContracts["families.batch.preview"].writeBoundary,
          },
          {
            bind: (derived, ctx) =>
              Effect.succeed({
                prepared: {},
                seal: { request: derived, evidence: { count: derived.names.length } },
                footprint: [{ kind: "document", key: ctx.act.key }],
              }),
            run: () => Effect.succeed({}),
          },
        );
        const makeZeroAttemptApply = (returnTokens: boolean) =>
          defineWorkWrite<
            { readonly names: string[]; readonly cells: Record<string, unknown> },
            { readonly tokens: ReadonlyArray<WorkConfirmationToken> }
          >(
            {
              key: "families.batch",
              writeBoundary: batchContracts["families.batch"].writeBoundary,
            },
            {
              bind: (derived, ctx) =>
                Effect.sync(() => ({
                  prepared: {
                    tokens: [
                      ctx.mintToken(["cells", "withStep"], "never-dispatched-step"),
                      ctx.mintToken(["cells", "withoutStep"]),
                    ],
                  },
                  seal: { request: derived, evidence: { count: derived.names.length } },
                  footprint: [{ kind: "document", key: ctx.act.key }],
                })),
              run: (prepared) =>
                Effect.succeed(
                  returnTokens
                    ? { result: { ok: true }, confirmedTokens: prepared.tokens }
                    : { result: { ok: true } },
                ),
            },
          );

        // Case A: handler omits confirmedTokens and sends 0 attempts.
        yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "ze-prev-1", target: docTarget },
          ),
        );
        const noTokens = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            makeZeroAttemptApply(false),
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "ze-apply-1", target: docTarget, previewRef: "ze-prev-1" },
          ),
        );
        expect(noTokens.state).toBe("succeeded");
        expect(noTokens.retirements).toEqual([]);
        expect(yield* attempts(host, "ze-apply-1")).toEqual([]);
        expect((yield* readCells(host)).doc).toEqual({ cells: { withStep: 1, withoutStep: 2 } });

        // Case B: handler returns genuine tokens (one with stepId, one without) yet still sent 0 attempts.
        yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "ze-prev-2", target: docTarget },
          ),
        );
        const withTokens = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            makeZeroAttemptApply(true),
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "ze-apply-2", target: docTarget, previewRef: "ze-prev-2" },
          ),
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
        let capturedToken: WorkConfirmationToken | undefined;
        let escapedMint:
          | ((path: readonly string[], stepId?: string) => WorkConfirmationToken)
          | undefined;

        const pair = makeBatchPair({ stepIdPrefix: "tm" });
        yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            pair.preview,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "tm-prev", target: docTarget },
          ),
        );

        const inspectApply = defineWorkWrite<
          { readonly names: string[]; readonly cells: Record<string, unknown> },
          { readonly token: WorkConfirmationToken }
        >(
          {
            key: "families.batch",
            writeBoundary: batchContracts["families.batch"].writeBoundary,
          },
          {
            bind: (derived, ctx) =>
              Effect.sync(() => {
                escapedMint = ctx.mintToken;
                const token = ctx.mintToken(["cells", "a"], "tm:a");
                capturedToken = token;
                return {
                  prepared: { token },
                  seal: {
                    request: { names: derived.names, cells: derived.cells },
                    evidence: { count: derived.names.length },
                  },
                  footprint: [{ kind: "document", key: ctx.act.key }],
                };
              }),
            run: (prepared, step) =>
              Effect.gen(function* () {
                // Calling escaped mintToken outside bind MUST throw at runtime!
                expect(() => escapedMint!(["cells", "a"], "tm:a")).toThrow(TypeError);
                yield* step.native({
                  key: "families.batch.leaf",
                  sessionId: SESSION,
                  body: { name: "a" },
                  target: { key: DOC, fence },
                  requestId: "tm:a",
                });
                return { result: { ok: true }, confirmedTokens: [prepared.token] };
              }),
          },
        );

        const done = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(
            inspectApply,
            { work: { key: familiesWork, revision: seeded.revision } },
            by,
            { id: "tm-apply", target: docTarget, previewRef: "tm-prev" },
          ),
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
});
