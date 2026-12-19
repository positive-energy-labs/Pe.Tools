/**
 * J9 · The detached rehearsal worker is recycled when wedged, never reused. Zero Revit: the CLI port
 * is Layer-swapped to answer `pe-revit` stdout exactly as J1 arm 5 recorded it on `kp-pc`
 * (`fixtures/j1-worker/*.json`, SDK beta.247), decoded by the real SDK envelope decoder and
 * classified by the one classifier owner (`sdk-cli-step.ts`). Only the process spawn is replaced.
 */
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  nextPhase,
  readSavedFileIdentity,
  RehearsalWorker,
  RehearsalWorkerCli,
  rehearsalWorkerLayer,
  type WorkerJob,
  type WorkerPhase,
} from "../src/local/rehearsal-worker.ts";
import { effectTest } from "./effect-test.ts";
import {
  abandonedAsRecorded,
  abandonedDeclared,
  abandonedProcessDead,
  LAUNCH,
  ok,
  opResultOk,
  opRunOk,
  queueUnresponsive,
  scriptedCli,
  stopRefused,
  verbs,
} from "./j9-worker-cli.ts";

const JOB: WorkerJob = {
  basis: {
    path: "C:/models/Chadds.rvt",
    year: 2025,
    sizeBytes: 1024,
    mtimeMs: 1_700_000_000_000,
    sha256: "a".repeat(64),
  },
  key: "rehearsal.native-run",
  body: { kind: "duct-heal" },
};
/** The worker in the test's own scope, or in `scope`: closing that scope is host shutdown. */
const workerOn = (cli: Layer.Layer<RehearsalWorkerCli>, scope?: Scope.Scope) => {
  const layer = rehearsalWorkerLayer.pipe(Layer.provide(cli));
  return Effect.map(scope ? Layer.buildWithScope(layer, scope) : Layer.build(layer), (built) =>
    Context.get(built, RehearsalWorker),
  );
};
const problemOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? (Cause.squash(exit.cause) as { problem?: string }).problem : "succeeded";

test("J9 worker: the only way out of wedged is a forced stop", () => {
  const phases: WorkerPhase[] = ["cold", "warming", "warm", "busy", "wedged", "recycling"];
  const events = [
    "warm",
    "warmed",
    "aborted",
    "dispatch",
    "settled",
    "refresh",
    "wedge",
    "recycled",
    "interrupted",
  ] as const;
  const legal = phases.flatMap((p) =>
    events.flatMap((e) => {
      const next = nextPhase(p, e);
      return next ? [`${p} -${e}-> ${next}`] : [];
    }),
  );
  expect(legal).toEqual([
    "cold -warm-> warming",
    "warming -warmed-> warm",
    "warming -aborted-> cold",
    "warming -wedge-> wedged",
    "warming -interrupted-> recycling",
    "warm -dispatch-> busy",
    "warm -refresh-> recycling",
    "busy -settled-> warm",
    "busy -wedge-> wedged",
    "busy -interrupted-> recycling",
    "wedged -warm-> recycling",
    "recycling -wedge-> wedged",
    "recycling -recycled-> cold",
    "recycling -interrupted-> recycling",
  ]);
  for (const p of ["wedged", "recycling", "busy", "cold", "warming"] as const)
    expect(nextPhase(p, "dispatch")).toBeNull();
});

effectTest(
  "J9 worker: warm reuse, then wedged by the recorded SDK replies, recycled and never reused",
  () =>
    Effect.gen(function* () {
      const cli = scriptedCli();
      const worker = yield* workerOn(cli.layer);
      expect(yield* worker.phase).toBe("cold");

      // Cold → warm once, then the warm worker takes the next job without starting again.
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "r1" }), opRunOk({ run: "r2" }));
      expect(yield* worker.run(JOB)).toEqual({ run: "r1" });
      expect(yield* worker.run(JOB)).toEqual({ run: "r2" });
      expect(yield* worker.phase).toBe("warm");
      expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run", "op run"]);
      expect(cli.calls[1]).toContain("--detach");
      expect(cli.calls[2]).toMatch(
        /^op run rehearsal\.native-run --id pe-rehearsal-worker --body /,
      );
      // One model at a time: another model is refused, not swapped in under a warm worker.
      expect(
        problemOf(
          yield* Effect.exit(
            worker.run({ ...JOB, basis: { ...JOB.basis, path: "C:/models/Other.rvt" } }),
          ),
        ),
      ).toBe("rehearsal.worker-occupied");

      // `op.queue-unresponsive` (recorded): wedged → forced stop → cold, and the job is refused by name.
      cli.calls.length = 0;
      cli.script("op run", queueUnresponsive);
      cli.script("session stop", ok());
      expect(problemOf(yield* Effect.exit(worker.run(JOB)))).toBe("rehearsal.worker-wedged");
      expect(yield* worker.phase).toBe("cold");
      expect(verbs(cli.calls)).toEqual(["op run", "session stop"]);
      expect(cli.calls[1]).toMatch(/--id pe-rehearsal-worker .*--force/);

      // Never reused: the next job starts a new worker. Its op is abandoned as J1 recorded it: the
      // beta.248 decoder rejects the undeclared code, so the send is unknown and the op state is read;
      // abandoned-still-running there (declared code) wedges it again.
      cli.calls.length = 0;
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", abandonedAsRecorded);
      cli.script("op result", abandonedDeclared);
      cli.script("session stop", ok());
      expect(problemOf(yield* Effect.exit(worker.run(JOB)))).toBe("rehearsal.worker-wedged");
      expect(verbs(cli.calls)).toEqual([
        "session start",
        "doc open",
        "op run",
        "op result",
        "session stop",
      ]);
      expect(yield* worker.phase).toBe("cold");

      // As beta.248 would see J1's replies end to end: the op state is undecodable too, so nobody
      // knows whether the op still runs. Unknown is never reused either.
      cli.calls.length = 0;
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", abandonedAsRecorded);
      cli.script("op result", abandonedAsRecorded);
      cli.script("session stop", ok());
      expect(problemOf(yield* Effect.exit(worker.run(JOB)))).toBe("rehearsal.worker-wedged");
      expect(verbs(cli.calls)).toEqual([
        "session start",
        "doc open",
        "op run",
        "op result",
        "session stop",
      ]);
      expect(yield* worker.phase).toBe("cold");

      // A forced stop that does not settle leaves it wedged; the next job recycles first, and nothing
      // is dispatched to the wedged worker in between.
      cli.calls.length = 0;
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", queueUnresponsive);
      cli.script("session stop", stopRefused);
      expect(problemOf(yield* Effect.exit(worker.run(JOB)))).toBe("rehearsal.worker-wedged");
      expect(yield* worker.phase).toBe("wedged");
      cli.script("session stop", ok());
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "r3" }));
      expect(yield* worker.run(JOB)).toEqual({ run: "r3" });
      expect(verbs(cli.calls)).toEqual([
        "session start",
        "doc open",
        "op run",
        "session stop",
        "session stop",
        "session start",
        "doc open",
        "op run",
      ]);
      expect(yield* worker.phase).toBe("warm");
    }),
);

effectTest(
  "J9 worker: an interrupted caller's worker is stopped by force and left at rest (CE-2a)",
  () =>
    Effect.gen(function* () {
      const cli = scriptedCli();
      const worker = yield* workerOn(cli.layer);
      // Interrupted while `op run` is in flight: the Revit may still be running the op.
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", "hangs");
      cli.script("session stop", ok());
      const busy = yield* Effect.forkChild(worker.run(JOB));
      while ((yield* worker.phase) !== "busy") yield* Effect.yieldNow;
      yield* Fiber.interrupt(busy);
      expect(yield* worker.phase).toBe("cold");
      expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run", "session stop"]);
      expect(cli.calls[3]).toMatch(/--id pe-rehearsal-worker .*--force/);

      // Interrupted while warming: the same forced stop.
      cli.calls.length = 0;
      cli.script("session start", "hangs");
      cli.script("session stop", ok());
      const warming = yield* Effect.forkChild(worker.run(JOB));
      while ((yield* worker.phase) !== "warming") yield* Effect.yieldNow;
      yield* Fiber.interrupt(warming);
      expect(yield* worker.phase).toBe("cold");
      expect(verbs(cli.calls)).toEqual(["session start", "session stop"]);

      // The next job starts a fresh worker and runs; nothing was bricked.
      cli.calls.length = 0;
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "after" }));
      expect(yield* worker.run(JOB)).toEqual({ run: "after" });
      expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run"]);
    }),
);

effectTest("J9 worker: a Revit that died under the op is recycled, never warm again (CE-2b)", () =>
  Effect.gen(function* () {
    const cli = scriptedCli();
    const worker = yield* workerOn(cli.layer);
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script("op run", () => "not-json");
    cli.script("op result", abandonedProcessDead);
    cli.script("session stop", stopRefused);
    expect(problemOf(yield* Effect.exit(worker.run(JOB)))).toBe("rehearsal.worker-failed");
    // Its Revit is gone: cold even though the stop found nothing to stop.
    expect(yield* worker.phase).toBe("cold");
    cli.calls.length = 0;
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script("op run", opRunOk({ run: "fresh" }));
    expect(yield* worker.run(JOB)).toEqual({ run: "fresh" });
    expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run"]);
  }),
);

effectTest(
  "J9 worker: an outcome recovered through `op result` is the op's own result (CE-2c)",
  () =>
    Effect.gen(function* () {
      const cli = scriptedCli();
      const worker = yield* workerOn(cli.layer);
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", () => "truncated-stdout");
      cli.script("op result", opResultOk({ run: "r-recovered", state: "confirmed" }));
      expect(yield* worker.run(JOB)).toEqual({ run: "r-recovered", state: "confirmed" });
      expect(yield* worker.phase).toBe("warm");
    }),
);

effectTest("J9 worker: closing the layer (host shutdown) stops a warm worker's Revit", () =>
  Effect.gen(function* () {
    const cli = scriptedCli();
    const scope = yield* Scope.make();
    const worker = yield* workerOn(cli.layer, scope);
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script("op run", opRunOk({ run: "r1" }));
    yield* worker.run(JOB);
    expect(yield* worker.phase).toBe("warm");
    cli.calls.length = 0;
    cli.script("session stop", ok());
    yield* Scope.close(scope, Exit.void);
    expect(verbs(cli.calls)).toEqual(["session stop"]);
    expect(cli.calls[0]).toMatch(/--id pe-rehearsal-worker .*--force/);
    expect(yield* worker.phase).toBe("cold");
  }),
);

effectTest(
  "J9 worker: resaving the same path recycles warm worker and carries the new saved-file identity",
  () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "pe-j9-worker-basis-"));
      try {
        const modelPath = join(dir, "Chadds.rvt");
        writeFileSync(modelPath, "save-one");
        const v1 = yield* readSavedFileIdentity(modelPath, 2025);

        const cli = scriptedCli();
        const worker = yield* workerOn(cli.layer);
        cli.script("session start", ok());
        cli.script("doc open", ok());
        cli.script("op run", opRunOk({ run: "r-v1" }));
        expect(yield* worker.run({ ...JOB, basis: v1 })).toEqual({ run: "r-v1" });
        expect(yield* worker.basis).toEqual(v1);

        // Save new bytes to the exact same path -> warm worker MUST recycle, never reuse.
        writeFileSync(modelPath, "save-two-with-changes");
        const v2 = yield* readSavedFileIdentity(modelPath, 2025);
        expect(v2.sha256).not.toBe(v1.sha256);

        cli.calls.length = 0;
        cli.script("session stop", ok());
        cli.script("session start", ok());
        cli.script("doc open", ok());
        cli.script("op run", opRunOk({ run: "r-v2" }));
        expect(yield* worker.run({ ...JOB, basis: v2 })).toEqual({ run: "r-v2" });
        expect(verbs(cli.calls)).toEqual(["session stop", "session start", "doc open", "op run"]);
        expect(yield* worker.basis).toEqual(v2);

        // If forced stop fails while refreshing an outdated save, it wedges and never runs stale.
        cli.calls.length = 0;
        cli.script("session stop", stopRefused);
        const v3 = { ...v2, sha256: "b".repeat(64) };
        expect(problemOf(yield* Effect.exit(worker.run({ ...JOB, basis: v3 })))).toBe(
          "rehearsal.worker-wedged",
        );
        expect(yield* worker.phase).toBe("wedged");
        expect(verbs(cli.calls)).toEqual(["session stop"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
);

effectTest(
  "J9 lift (L4): a warm worker whose Revit died while idle is cleared and starts cold",
  () =>
    Effect.gen(function* () {
      const cli = scriptedCli();
      const worker = yield* workerOn(cli.layer);
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "r1" }));
      expect(yield* worker.run(JOB)).toEqual({ run: "r1" });
      expect(yield* worker.phase).toBe("warm");

      // Its Revit died while idle: the SDK refuses the next op before dispatch, in the recorded frame.
      const frame = JSON.parse(queueUnresponsive("placeholder")) as Record<string, unknown>;
      const sessionGone = (requestId: string) =>
        JSON.stringify({
          ...frame,
          exitCode: 3,
          result: { state: "refused", requestId },
          diagnostics: [
            {
              code: "op.admission-unavailable",
              detail: "Session pe-rehearsal-worker is no longer running.",
              fix: null,
              data: null,
            },
          ],
        });
      cli.calls.length = 0;
      cli.script("op run", sessionGone);
      cli.script("session stop", ok());
      const failed = yield* Effect.exit(worker.run(JOB));
      expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toMatchObject({
        problem: "rehearsal.worker-unavailable",
      });
      expect(yield* worker.phase).toBe("cold");
      expect(verbs(cli.calls)).toEqual(["op run", "session stop"]);

      // The next job warms a fresh worker rather than sending to the dead one.
      cli.calls.length = 0;
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "r2" }));
      expect(yield* worker.run(JOB)).toEqual({ run: "r2" });
      expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run"]);
      expect(yield* worker.phase).toBe("warm");
    }),
);

effectTest("J9 lift (L4): host shutdown while the worker is busy lands it at rest, no defect", () =>
  Effect.gen(function* () {
    const opStarted = yield* Deferred.make<void>();
    const releaseOp = yield* Deferred.make<void>();
    const sent: string[] = [];
    const cliLayer = Layer.succeed(
      RehearsalWorkerCli,
      RehearsalWorkerCli.of({
        envelope: (args) =>
          Effect.gen(function* () {
            const verb = `${args[0]} ${args[1]}`;
            sent.push(verb);
            const at = args.indexOf("--request-id");
            const requestId = at >= 0 ? args[at + 1]! : args[2]!;
            if (verb === "op run") {
              yield* Deferred.succeed(opStarted, undefined);
              yield* Deferred.await(releaseOp);
              return parsePeRevitEnvelope(opRunOk({ run: "late" })(requestId), args, LAUNCH);
            }
            return parsePeRevitEnvelope(ok()(requestId), args, LAUNCH);
          }),
      }),
    );
    const scope = yield* Scope.make();
    const worker = yield* workerOn(cliLayer, scope);
    const running = yield* Effect.forkChild(worker.run(JOB));
    yield* Deferred.await(opStarted);
    expect(yield* worker.phase).toBe("busy");

    yield* Scope.close(scope, Exit.void);
    yield* Deferred.succeed(releaseOp, undefined);
    const exit = yield* Fiber.await(running);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(false);
    expect(yield* worker.phase).toBe("cold");
    expect(sent).toEqual(["session start", "doc open", "op run", "session stop"]);
    // Closed is closed: a job after shutdown starts no Revit.
    const after = yield* Effect.exit(worker.run(JOB));
    expect(Exit.isFailure(after) && Cause.squash(after.cause)).toMatchObject({
      problem: "rehearsal.worker-closed",
    });
    expect(sent).toHaveLength(4);
  }),
);
