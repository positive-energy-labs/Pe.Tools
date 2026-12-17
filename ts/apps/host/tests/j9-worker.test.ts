/**
 * J9 · The detached rehearsal worker is recycled when wedged, never reused. Zero Revit: the CLI port
 * is Layer-swapped to answer `pe-revit` stdout exactly as J1 arm 5 recorded it on `kp-pc`
 * (`fixtures/j1-worker/*.json`, SDK beta.247), decoded by the real SDK envelope decoder and
 * classified by the one classifier owner (`sdk-cli-step.ts`). Only the process spawn is replaced.
 */
import { Cause, Effect, Exit, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import {
  nextPhase,
  RehearsalWorker,
  rehearsalWorkerLayer,
  type WorkerPhase,
} from "../src/local/rehearsal-worker.ts";
import { effectTest } from "./effect-test.ts";
import {
  abandonedAsRecorded,
  abandonedDeclared,
  ok,
  opRunOk,
  queueUnresponsive,
  scriptedCli,
  stopRefused,
} from "./j9-worker-cli.ts";

const JOB = {
  source: "C:/models/Chadds.rvt",
  year: 2025,
  key: "rehearsal.run",
  body: { kind: "duct-heal" },
};
const verbs = (calls: ReadonlyArray<string>) =>
  calls.map((c) => c.split(" ").slice(0, 2).join(" "));
const problemOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? (Cause.squash(exit.cause) as { problem?: string }).problem : "succeeded";

test("J9 worker: the only way out of wedged is a forced stop", () => {
  const phases: WorkerPhase[] = ["cold", "warming", "warm", "busy", "wedged", "recycling"];
  const legal = phases.flatMap((p) =>
    (["warm", "warmed", "aborted", "dispatch", "settled", "wedge", "recycled"] as const).flatMap(
      (e) => {
        const next = nextPhase(p, e);
        return next ? [`${p} -${e}-> ${next}`] : [];
      },
    ),
  );
  expect(legal).toEqual([
    "cold -warm-> warming",
    "warming -warmed-> warm",
    "warming -aborted-> cold",
    "warming -wedge-> wedged",
    "warm -dispatch-> busy",
    "busy -settled-> warm",
    "busy -wedge-> wedged",
    "wedged -warm-> recycling",
    "recycling -wedge-> wedged",
    "recycling -recycled-> cold",
  ]);
  for (const p of ["wedged", "recycling", "busy", "cold", "warming"] as const)
    expect(nextPhase(p, "dispatch")).toBeNull();
});

effectTest(
  "J9 worker: warm reuse, then wedged by the recorded SDK replies, recycled and never reused",
  () =>
    Effect.gen(function* () {
      const cli = scriptedCli();
      const worker = yield* Effect.provide(
        RehearsalWorker,
        rehearsalWorkerLayer.pipe(Layer.provide(cli.layer)),
      );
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
      expect(cli.calls[2]).toMatch(/^op run rehearsal\.run --id pe-rehearsal-worker --body /);
      // One model at a time: another model is refused, not swapped in under a warm worker.
      expect(
        problemOf(yield* Effect.exit(worker.run({ ...JOB, source: "C:/models/Other.rvt" }))),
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
