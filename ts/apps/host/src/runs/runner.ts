import { Refused } from "@pe/host-core";
import type { NextMove } from "@pe/host-contracts/agent";
import { Option, Schema } from "effect";
import type { CoreDb, RequestIdentityValue } from "@pe/host-core";
import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { peDbSchema, type PeDb, type PeDbConnection } from "@pe/host-internal/sqlite";
import { asc, desc, eq, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { payload, readArtifact } from "../../sdk/ipc.ts";
import { runBridge, typescript, type Bridge, type RunRequest } from "./bridge.ts";

const nextMove = Schema.decodeUnknownOption(Refused.fields.next);
const { run, runStep } = peDbSchema;
const artifact = z.object({ artifactPath: z.string(), bytes: z.int(), sha256: z.string() });
const packet = z.object({
  runId: z.string(),
  imports: z.array(z.string()).optional(),
  id: z.string().optional(),
  method: z.string().optional(),
  input: z.unknown().optional(),
  spilled: z.boolean().optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
interface RunStepRecord {
  requestId: string;
  runId: string;
  method: string;
  state: string;
  dispatchedMs: number;
}
export interface RunReceipt {
  runId: string;
  rootRunId?: string;
  language: string;
  mode: string;
  verdict?: string;
  member?: string;
  sessionId?: string;
  documentKey?: string;
  sourceHash?: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "unknown";
  startedAt: number;
  durationMs?: number;
  imports: string[];
  invokedCalls: string[];
  childRunIds: string[];
  steps?: RunStepRecord[];
  result?: unknown;
  error?: string;
  refusals?: { requestId: string; code: string; message: string; next?: NextMove }[];
  failureClass?: string;
  referencedSymbols?: string[];
  rawRevit?: string[];
  effectiveTier?: string;
  experimentalDiagnostics?: string[];
}

const tierRank: Record<string, number> = { hidden: 0, experimental: 1, stable: 2 };
const mergeCsharpTelemetry = (r: RunReceipt, v: Record<string, unknown>) => {
  for (const key of ["referencedSymbols", "rawRevit", "experimentalDiagnostics"] as const) {
    const list = Array.isArray(v[key])
      ? v[key].filter((x): x is string => typeof x === "string")
      : [];
    if (list.length) r[key] = [...new Set([...(r[key] ?? []), ...list])];
  }
  if (typeof v.effectiveTier === "string" && v.effectiveTier in tierRank)
    r.effectiveTier =
      r.effectiveTier &&
      r.effectiveTier in tierRank &&
      tierRank[r.effectiveTier]! <= tierRank[v.effectiveTier]!
        ? r.effectiveTier
        : v.effectiveTier;
  if (typeof v.verdict === "string") r.verdict = v.verdict;
  if (typeof v.failureClass === "string") r.failureClass = v.failureClass;
};

export const listRunsForDocuments = (
  db: CoreDb,
  documentKeys: ReadonlySet<string>,
  limit = 100,
): RunReceipt[] =>
  documentKeys.size
    ? db
        .select({ receiptJson: sql<string>`json_remove(${run.receiptJson}, '$.result')` })
        .from(run)
        .orderBy(desc(run.createdMs))
        .limit(limit)
        .all()
        .flatMap(({ receiptJson }) => {
          const parsed = JSON.parse(receiptJson) as RunReceipt;
          return parsed.documentKey && documentKeys.has(parsed.documentKey) ? [parsed] : [];
        })
    : [];

export function makeRunner(
  db: PeDb,
  sdk: string,
  bridge: Bridge,
  artifacts = join(dirname(db.path), "run-artifacts"),
  onSettled?: (receipt: RunReceipt, identity: RequestIdentityValue) => void,
) {
  db.transaction("run.recover", (tx) => {
    tx.update(runStep).set({ state: "unknown" }).where(eq(runStep.state, "dispatched")).run();
    tx.update(run)
      .set({
        status: "unknown",
        receiptJson: sql`json_set(${run.receiptJson}, '$.status', 'unknown', '$.failureClass', 'interrupted')`,
      })
      .where(eq(run.status, "running"))
      .run();
  });
  let worker: ChildProcess | undefined;
  let owner: string | undefined;
  let generation = 0;
  let queue = Promise.resolve();
  let closed = false;
  const jobs = new Map<string, AbortController>();
  const retire = () => {
    worker?.kill("SIGKILL");
    worker = undefined;
  };
  const acquire = (principal: string, root: string) => {
    if (owner !== principal || generation >= 128) retire();
    if (!worker) {
      generation = 0;
      owner = principal;
      const proc = spawnHostChild(
        "run-ts",
        process.execPath,
        [
          "--permission",
          "--experimental-vm-modules",
          "--max-old-space-size=192",
          "--allow-fs-read=" + sdk,
          "--allow-fs-read=" + root,
          "--allow-fs-write=" + root,
          join(sdk, "runner/src/runs/worker.ts"),
        ],
        {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          windowsHide: true,
          env: { SystemRoot: process.env.SystemRoot },
        },
      );
      const lost = () => {
        if (worker === proc) worker = undefined;
      };
      proc.on("error", lost).on("exit", lost);
      worker = proc;
    }
    generation++;
    return worker;
  };
  const save = (r: RunReceipt) => {
    const row = { status: r.status, receiptJson: JSON.stringify(r) };
    db.db
      .insert(run)
      .values({ ...row, id: r.runId, createdMs: r.startedAt })
      .onConflictDoUpdate({ target: run.id, set: row })
      .run();
  };
  const execute = async (
    request: RunRequest,
    identity: RequestIdentityValue,
    control: AbortController,
    r: RunReceipt,
  ) => {
    const { signal } = control;
    const { runId } = r;
    const principal = createHash("sha256")
      .update(JSON.stringify([identity.caller, identity.readOnly]))
      .digest("hex");
    const root = join(artifacts, principal);
    const bridgeRun = runBridge(bridge, request, identity, signal);
    const pending = new Set<string>();
    const settled = new Map<string, string>();
    const flush = (tx: PeDbConnection) => {
      for (const [id, state] of settled)
        tx.update(runStep).set({ state }).where(eq(runStep.requestId, id)).run();
    };
    const done = Promise.withResolvers<unknown>();
    const stop = () => done.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => control.abort("timed_out"), request.timeoutMs);
    let proc: ChildProcess | undefined;
    const lost = (reason: Error | number | null, code?: string | null) => {
      r.failureClass = "worker_exit";
      done.reject(Error("TypeScript worker exited (" + (reason ?? code) + ")"));
    };
    const step = async (method: string, input: unknown) => {
      const id = runId + ":" + (r.invokedCalls.length + 1);
      r.invokedCalls.push(method);
      if (method === "runCsharp") r.childRunIds.push(id);
      db.transaction("run.dispatch", (tx) => {
        flush(tx);
        tx.insert(runStep)
          .values({ requestId: id, runId, method, state: "dispatched", dispatchedMs: Date.now() })
          .run();
        tx.update(run)
          .set({ receiptJson: JSON.stringify(r) })
          .where(eq(run.id, runId))
          .run();
      });
      settled.clear();
      pending.add(id);
      let state = "failed";
      try {
        const value = await bridgeRun.dispatch(id, method, input);
        signal.throwIfAborted();
        if (method === "runCsharp" && value && typeof value === "object") {
          mergeCsharpTelemetry(r, value as Record<string, unknown>);
          if (request.language === "ts" && "resultArtifact" in value && value.resultArtifact) {
            const handle = artifact.parse(value.resultArtifact);
            const expected = join(
              bridge.podlessRuns!,
              process.platform === "win32" ? id.replaceAll(":", "-") : id,
              "result.json",
            );
            if (resolve(handle.artifactPath) !== expected)
              throw Error("Unexpected Revit artifact path");
            const artifactPath = join(root, randomUUID());
            copyFileSync(expected, artifactPath, constants.COPYFILE_EXCL);
            value.resultArtifact = { ...handle, artifactPath };
          }
        }
        state = "succeeded";
        return payload(value, root);
      } catch (error) {
        const problem = z
          .object({
            error: z.object({
              code: z.string(),
              message: z.string(),
              details: z
                .looseObject({
                  problem: z.string().optional(),
                  next: z.unknown().optional(),
                  refusal: z.looseObject({ next: z.unknown().optional() }).optional(),
                })
                .nullish(),
            }),
          })
          .safeParse(error instanceof Error && "problem" in error ? error.problem : null)
          .data?.error;
        if (problem)
          (r.refusals ??= []).push({
            requestId: id,
            code: problem.details?.problem ?? problem.code,
            message: problem.message,
            next: Option.getOrUndefined(
              nextMove(problem.details?.next ?? problem.details?.refusal?.next),
            ),
          });
        throw error;
      } finally {
        if (pending.delete(id)) settled.set(id, state);
      }
    };
    const receive = async (raw: unknown) => {
      const msg = packet.parse(raw);
      if (msg.runId !== runId || signal.aborted) return;
      if (msg.imports) {
        r.imports = msg.imports;
        return;
      }
      if (!msg.method || !msg.id) {
        if (msg.error !== undefined) done.reject(Error(msg.error));
        else if (pending.size) done.reject(Error("Await outstanding child calls before returning"));
        else done.resolve(msg.result);
        return;
      }
      const { id, method } = msg;
      try {
        let input = msg.input;
        if (msg.spilled) {
          const handle = artifact.parse(input);
          if (dirname(realpathSync(handle.artifactPath)) !== realpathSync(root))
            throw Error("Invalid run artifact path");
          input = readArtifact(handle);
        }
        const result = await step(method, input);
        if (!signal.aborted) proc?.send({ id, result });
      } catch (error) {
        if (!signal.aborted) proc?.send({ id, error: String(error) });
      }
    };
    const message = (raw: unknown) => void receive(raw).catch(done.reject);
    try {
      signal.throwIfAborted();
      mkdirSync(root, { recursive: true });
      if (request.language === "ts") {
        const source = typescript(request);
        proc = acquire(
          JSON.stringify([principal, request.mode, request.allowIrreversible, !!request.source]),
          root,
        );
        proc.once("error", lost).once("exit", lost).on("message", message);
        const input = payload(request.input, root);
        proc.send({ runId, source, root, input, spilled: input !== request.input });
      } else {
        const {
          language: _language,
          sessionId: _sessionId,
          documentKey: _documentKey,
          timeoutMs: _timeoutMs,
          ...cs
        } = request;
        void step("runCsharp", cs).then(done.resolve, done.reject);
      }
      r.result = await done.promise;
      r.status = "succeeded";
    } catch (error) {
      if (proc && worker === proc) retire();
      bridgeRun.cancel();
      r.status = signal.aborted
        ? signal.reason === "timed_out"
          ? "timed_out"
          : "cancelled"
        : "failed";
      control.abort();
      r.error = String(error);
      r.failureClass ??=
        r.status === "failed" ? (request.language === "cs" ? "revit" : "script") : r.status;
      if (error instanceof Error && "envelope" in error) r.result = error.envelope;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      proc?.off("message", message).off("error", lost).off("exit", lost);
      jobs.delete(runId);
      r.durationMs = Date.now() - r.startedAt;
      r.verdict ??= r.status === "succeeded" ? "ok" : r.status;
      db.transaction("run.finish", (tx) => {
        for (const id of pending) settled.set(id, "unknown");
        flush(tx);
        pending.clear();
        tx.update(run)
          .set({ status: r.status, receiptJson: JSON.stringify(r) })
          .where(eq(run.id, runId))
          .run();
      });
      onSettled?.(r, identity);
    }
    return r;
  };
  const start = (request: RunRequest, identity: RequestIdentityValue) => {
    const admission = db.admission();
    if (!admission.open) throw Error(admission.reason);
    if (closed || jobs.size >= 32) throw Error("Run queue unavailable");
    const runId = randomUUID();
    const r: RunReceipt = {
      runId,
      rootRunId: runId,
      status: "running",
      startedAt: Date.now(),
      language: request.language,
      mode: request.mode,
      member: request.member,
      sessionId: request.sessionId,
      documentKey: request.documentKey ?? request.expectedFence?.documentKeyId,
      sourceHash: request.source
        ? createHash("sha256").update(request.source).digest("hex")
        : undefined,
      imports: [],
      invokedCalls: [],
      childRunIds: [],
    };
    save(r);
    const control = new AbortController();
    jobs.set(runId, control);
    const completion = Promise.withResolvers<RunReceipt>();
    const withdraw = () => {
      jobs.delete(runId);
      r.status = "cancelled";
      r.verdict = "cancelled";
      r.failureClass = "cancelled";
      r.durationMs = Date.now() - r.startedAt;
      try {
        save(r);
        onSettled?.(r, identity);
        completion.resolve(r);
      } catch (error) {
        completion.reject(error);
      }
    };
    control.signal.addEventListener("abort", withdraw, { once: true });
    const result = completion.promise;
    queue = queue.then(async () => {
      control.signal.removeEventListener("abort", withdraw);
      if (!control.signal.aborted)
        await execute(request, identity, control, r).then(completion.resolve, completion.reject);
    });

    return { runId, result };
  };
  const get = (id: string): RunReceipt | undefined => {
    const row = db.db.select().from(run).where(eq(run.id, id)).get();
    if (!row) return undefined;
    const steps = db.db
      .select()
      .from(runStep)
      .where(eq(runStep.runId, id))
      .orderBy(asc(runStep.dispatchedMs), asc(runStep.requestId))
      .all();
    return { ...(JSON.parse(row.receiptJson) as RunReceipt), steps };
  };
  return {
    start,
    get,
    list: () =>
      db.db
        .select({ receiptJson: sql<string>`json_remove(${run.receiptJson}, '$.result')` })
        .from(run)
        .orderBy(desc(run.createdMs))
        .limit(50)
        .all()
        .map((row): RunReceipt => JSON.parse(row.receiptJson)),
    cancel(id: string) {
      const job = jobs.get(id);
      if (!job) return false;
      job.abort("cancelled");
      return true;
    },
    async close() {
      closed = true;
      for (const job of jobs.values()) job.abort("cancelled");
      retire();
      await queue;
    },
  };
}
