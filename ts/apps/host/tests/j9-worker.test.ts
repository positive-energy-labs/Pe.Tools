/**
 * J9 · The detached rehearsal worker is recycled when wedged, never reused. Zero Revit: the CLI port
 * is Layer-swapped to answer `pe-revit` stdout exactly as J1 arm 5 recorded it on `kp-pc`
 * (`fixtures/j1-worker/*.json`, SDK beta.247), decoded by the real SDK envelope decoder and
 * classified by the one classifier owner (`sdk-cli-step.ts`). Only the process spawn is replaced.
 */
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { Cause, Effect, Exit, Layer } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  nextPhase,
  RehearsalWorker,
  RehearsalWorkerCli,
  rehearsalWorkerLayer,
  type WorkerPhase,
} from "../src/local/rehearsal-worker.ts";
import { effectTest } from "./effect-test.ts";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "j1-worker", `${name}.json`), "utf8"),
  );
/** `op run` refused while the API thread is blocked (J1 `lp-j1-worker2/012.log`). */
const QUEUE_UNRESPONSIVE = fixture("op-run-queue-unresponsive");
/** `op cancel` / `op wait` on the uncooperative script (J1 `lp-j1-worker2/010.log`, `011.log`). */
const ABANDONED = fixture("op-cancel-abandoned");
const LAUNCH = { cmd: "pe-revit", args: [] };

/** A reply in the recorded envelope's exact frame, with this verb's result, echoing its request id. */
const reply =
  (
    frame: Record<string, unknown>,
    over: { result: Record<string, unknown>; diagnostics?: unknown[]; exitCode?: number },
  ) =>
  (requestId: string) =>
    JSON.stringify({
      ...frame,
      result: { ...over.result, requestId },
      diagnostics: over.diagnostics ?? [],
      exitCode: over.exitCode ?? 0,
    });
const ok = (result: Record<string, unknown> = {}) =>
  reply(QUEUE_UNRESPONSIVE, { result: { state: "ok", ...result } });
const opRunOk = (outcome: unknown) =>
  reply(QUEUE_UNRESPONSIVE, {
    result: {
      state: "ok",
      key: "rehearsal.run",
      result: outcome,
      late: null,
      dialogs: null,
      touched: null,
    },
  });
const queueUnresponsive = (requestId: string) =>
  JSON.stringify({ ...QUEUE_UNRESPONSIVE, result: { ...QUEUE_UNRESPONSIVE.result, requestId } });
/** The recorded abandoned reply verbatim: its `AbandonedStillRunning` code is undeclared in beta.248. */
const abandonedAsRecorded = (requestId: string) =>
  JSON.stringify({ ...ABANDONED, result: { ...ABANDONED.result, requestId } });
/** The same abandoned op state under the declared `op.still-running` code. */
const abandonedDeclared = (requestId: string) =>
  JSON.stringify({
    ...ABANDONED,
    result: { ...ABANDONED.result, requestId },
    diagnostics: [{ ...ABANDONED.diagnostics[0], code: "op.still-running" }],
  });
const stopRefused = reply(QUEUE_UNRESPONSIVE, {
  result: { state: "refused" },
  diagnostics: [
    { code: "session.stop-blocked", detail: "worker did not exit", fix: null, data: null },
  ],
  exitCode: 3,
});

/** The CLI with its spawn replaced: scripted stdout per verb, decoded by the real SDK decoder. */
const scriptedCli = () => {
  const calls: string[] = [];
  const queue = new Map<string, Array<(requestId: string) => string>>();
  const script = (verb: string, ...replies: Array<(requestId: string) => string>) =>
    queue.set(verb, [...(queue.get(verb) ?? []), ...replies]);
  const layer = Layer.succeed(
    RehearsalWorkerCli,
    RehearsalWorkerCli.of({
      envelope: (args) =>
        Effect.try({
          try: () => {
            calls.push(args.join(" "));
            const verb = `${args[0]} ${args[1]}`;
            const next = queue.get(verb)?.shift();
            if (!next) throw new Error(`unscripted pe-revit ${verb}`);
            const at = args.indexOf("--request-id");
            const requestId = at >= 0 ? args[at + 1]! : args[2]!;
            return parsePeRevitEnvelope(next(requestId), args, LAUNCH);
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
    }),
  );
  return { calls, script, layer };
};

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
