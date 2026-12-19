/**
 * The rehearsal worker's `pe-revit` CLI with only its process spawn replaced: scripted stdout per
 * verb in the exact envelope frames J1 arm 5 recorded on `kp-pc` (`fixtures/j1-worker/*.json`, SDK
 * beta.247), decoded by the real SDK envelope decoder. Shared by the worker and host door proofs.
 */
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { Effect, Layer } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RehearsalWorkerCli } from "../src/local/rehearsal-worker.ts";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "j1-worker", `${name}.json`), "utf8"),
  );
/** `op run` refused while the API thread is blocked (J1 `lp-j1-worker2/012.log`). */
const QUEUE_UNRESPONSIVE = fixture("op-run-queue-unresponsive");
/** `op cancel` / `op wait` on the uncooperative script (J1 `lp-j1-worker2/010.log`, `011.log`). */
const ABANDONED = fixture("op-cancel-abandoned");
export const LAUNCH = { cmd: "pe-revit", args: [] };
/** Each call's verb, as `pe-revit` spells it (`session start`, `op run`). */
export const verbs = (calls: ReadonlyArray<string>) =>
  calls.map((c) => c.split(" ").slice(0, 2).join(" "));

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
export const ok = (result: Record<string, unknown> = {}) =>
  reply(QUEUE_UNRESPONSIVE, { result: { state: "ok", ...result } });
export const opRunOk = (outcome: unknown) =>
  reply(QUEUE_UNRESPONSIVE, {
    result: {
      state: "ok",
      key: "rehearsal.native-run",
      result: outcome,
      late: null,
      dialogs: null,
      touched: null,
    },
  });
export const queueUnresponsive = (requestId: string) =>
  JSON.stringify({ ...QUEUE_UNRESPONSIVE, result: { ...QUEUE_UNRESPONSIVE.result, requestId } });
/** The recorded abandoned reply verbatim: its `AbandonedStillRunning` code is undeclared in beta.248. */
export const abandonedAsRecorded = (requestId: string) =>
  JSON.stringify({ ...ABANDONED, result: { ...ABANDONED.result, requestId } });
/** The same abandoned op state under the declared `op.still-running` code. */
export const abandonedDeclared = (requestId: string) =>
  JSON.stringify({
    ...ABANDONED,
    result: { ...ABANDONED.result, requestId },
    diagnostics: [{ ...ABANDONED.diagnostics[0], code: "op.still-running" }],
  });
/** The op's Revit died under it: abandoned, `op.process-dead` (the diagnostic `classifySdkOpState` reads). */
export const abandonedProcessDead = (requestId: string) =>
  JSON.stringify({
    ...ABANDONED,
    result: { ...ABANDONED.result, requestId },
    diagnostics: [
      {
        ...ABANDONED.diagnostics[0],
        code: "op.process-dead",
        data: {
          kind: "process",
          pid: 16592,
          processStartUtc: "2026-12-17T09:49:25.3236774Z",
          sessionId: "pe-rehearsal-worker",
        },
      },
    ],
  });
/** `op result` for an op that settled ok: its receipt and its response, whose `result` is the outcome. */
export const opResultOk = (outcome: unknown) => (requestId: string) =>
  JSON.stringify({
    ...QUEUE_UNRESPONSIVE,
    result: {
      state: "ok",
      requestId,
      receipt: {
        requestId,
        key: "rehearsal.native-run",
        pid: 1234,
        processStartUtc: "2026-12-17T09:00:00Z",
        startedUtc: "2026-12-17T09:00:01Z",
        completedUtc: "2026-12-17T09:00:02Z",
        verdict: "ok",
        body: null,
        responsePath: null,
      },
      response: {
        verdict: "ok",
        code: null,
        detail: null,
        effect: null,
        key: "rehearsal.native-run",
        requestId,
        result: outcome,
        settledUtc: "2026-12-17T09:00:02Z",
        touched: null,
      },
    },
    diagnostics: [],
    exitCode: 0,
  });
export const stopRefused = reply(QUEUE_UNRESPONSIVE, {
  result: { state: "refused" },
  diagnostics: [
    { code: "session.stop-blocked", detail: "worker did not exit", fix: null, data: null },
  ],
  exitCode: 3,
});

/** A scripted stdout, or a verb that never returns (a process still running when interrupted). */
type Reply = ((requestId: string) => string) | "hangs";

/** The CLI with its spawn replaced: scripted stdout per verb, decoded by the real SDK decoder. */
export const scriptedCli = () => {
  const calls: string[] = [];
  const queue = new Map<string, Reply[]>();
  const script = (verb: string, ...replies: Reply[]) =>
    queue.set(verb, [...(queue.get(verb) ?? []), ...replies]);
  const layer = Layer.succeed(
    RehearsalWorkerCli,
    RehearsalWorkerCli.of({
      envelope: (args) =>
        Effect.suspend(() => {
          calls.push(args.join(" "));
          const verb = `${args[0]} ${args[1]}`;
          const next = queue.get(verb)?.shift();
          if (!next) return Effect.fail(new Error(`unscripted pe-revit ${verb}`));
          if (next === "hangs") return Effect.never;
          const at = args.indexOf("--request-id");
          const requestId = at >= 0 ? args[at + 1]! : args[2]!;
          return Effect.try({
            try: () => parsePeRevitEnvelope(next(requestId), args, LAUNCH),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          });
        }),
    }),
  );
  return { calls, script, layer };
};
