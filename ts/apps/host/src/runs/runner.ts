import { Refused } from "@pe/host-core";
import type { NextMove } from "@pe/host-contracts/agent";
import { Option, Schema } from "effect";
import type { CoreDb, RequestIdentityValue } from "@pe/host-core";
import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { peDbSchema, type PeDb, type PeDbConnection } from "@pe/host-internal/sqlite";
import type { OpEnvelope } from "@positive-energy/sdk-client/protocol";
import { and, asc, desc, eq, notLike, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { payload, readArtifact } from "../../sdk/ipc.ts";
import { writes } from "../../sdk/revit.ts";
import { fetchClaim, runBridge, typescript, type Bridge, type RunRequest } from "./bridge.ts";

const nextMove = Schema.decodeUnknownOption(Refused.fields.next);
const { run, runStep } = peDbSchema;
const scriptRun = notLike(run.id, "pod-job:%");
const notification = z.object({ text: z.string().max(1024), at: z.int() });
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
export type RunEffect = "confirmed" | "unchanged" | "unknown";
export interface RunReceipt {
  runId: string;
  rootRunId?: string;
  language: string;
  mode: string;
  verdict?: string;
  effect?: RunEffect;
  member?: string;
  sessionId?: string;
  documentKey?: string;
  sourceHash?: string;
  requestHash?: string;
  phase?: "queued" | "executing" | "stopping";
  waitingFor?: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "unknown";
  startedAt: number;
  durationMs?: number;
  elapsedMs?: number;
  progress?: z.infer<typeof notification>;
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
  callerKey?: string;
}

export const runPrincipal = (id: RequestIdentityValue) =>
  createHash("sha256")
    .update(JSON.stringify([id.caller, id.readOnly]))
    .digest("hex");
const tierRank: Record<string, number> = { hidden: 0, experimental: 1, stable: 2 };
const writeMethods = new Set<string>(writes);
const effectOf = (k?: OpEnvelope["effectKnowledge"]): RunEffect =>
  k === "confirmed" ? "confirmed" : k === "unknown" ? "unknown" : "unchanged";
const mergeEffect = (a: RunEffect, b: RunEffect): RunEffect =>
  a === "unknown" || b === "unknown"
    ? "unknown"
    : a === "confirmed" || b === "confirmed"
      ? "confirmed"
      : "unchanged";
const stepStateOf = (e: OpEnvelope) =>
  e.verdict === "committed" ? "succeeded" : e.verdict === "cancelled" ? "cancelled" : "failed";
const mergeCsharpTelemetry = (r: RunReceipt, raw: unknown) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const v = raw as Record<string, unknown>;
  for (const [f, ks] of [
    ["referencedSymbols", ["referencedSymbols"]],
    ["rawRevit", ["rawRevitCalls", "rawRevit"]],
    ["experimentalDiagnostics", ["experimentalDiagnostics"]],
  ] as const) {
    const list = ks.flatMap((k) =>
      Array.isArray(v[k]) ? v[k].filter((x): x is string => typeof x === "string") : [],
    );
    if (list.length) r[f] = [...new Set([...(r[f] ?? []), ...list])];
  }
  if (typeof v.effectiveTier === "string" && v.effectiveTier in tierRank)
    r.effectiveTier =
      r.effectiveTier &&
      r.effectiveTier in tierRank &&
      tierRank[r.effectiveTier]! <= tierRank[v.effectiveTier]!
        ? r.effectiveTier
        : v.effectiveTier;
};
const applyCsharpEnvelope = (r: RunReceipt, env: OpEnvelope, root?: string) => {
  mergeCsharpTelemetry(r, env.result);
  r.effect = effectOf(env.effectKnowledge);
  if (env.verdict === "committed")
    return Object.assign(r, {
      status: "succeeded",
      verdict: "ok",
      error: undefined,
      failureClass: undefined,
      result: root ? payload(env.result, root) : env.result,
    });
  const body =
    env.result && typeof env.result === "object"
      ? (env.result as { verdict?: string; failureClass?: string; error?: { code?: string } })
      : undefined;
  const code = [body?.failureClass, body?.error?.code, env.error?.code].find(
    (c): c is string => typeof c === "string" && !!c,
  );
  const status =
    env.verdict === "cancelled" || body?.verdict === "cancelled"
      ? "cancelled"
      : body?.verdict === "timed_out" || code === "TIMEOUT"
        ? "timed_out"
        : "failed";
  Object.assign(r, {
    status,
    verdict: env.verdict === "rejected" || body?.verdict === "refused" ? "refused" : status,
    failureClass: code ?? (status === "failed" ? "revit" : status),
    error: env.error?.message ?? env.verdict,
    result: env,
  });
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
        .where(scriptRun)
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
        receiptJson: sql`json_set(json_remove(${run.receiptJson}, '$.phase'), '$.status', 'unknown', '$.verdict', 'unknown', '$.effect', 'unknown', '$.failureClass', 'interrupted')`,
      })
      .where(and(scriptRun, eq(run.status, "running")))
      .run();
  });
  const queues = new Map<string | undefined, Promise<void>>();
  const closing = new AbortController();
  const jobs = new Map<
    string,
    {
      control: AbortController;
      promise: Promise<RunReceipt>;
      settled: Map<string, string>;
      receipt: RunReceipt;
    }
  >();
  type Worker = { proc: ChildProcess; owner: string; uses: number };
  let idle: Worker | undefined;
  const acquire = (owner: string, root: string): Worker => {
    const cached = idle;
    idle = undefined;
    if (cached?.owner === owner && cached.proc.connected && cached.uses < 128) {
      cached.uses++;
      return cached;
    }
    cached?.proc.kill("SIGKILL");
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
      if (idle?.proc === proc) idle = undefined;
    };
    proc.on("error", lost).on("exit", lost);
    return { proc, owner, uses: 1 };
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
    const principal = r.callerKey ?? runPrincipal(identity);
    const root = join(artifacts, principal);
    const bridgeRun = runBridge(bridge, { ...request, runId }, identity, signal);
    const pending = new Set<string>();
    const settled = jobs.get(runId)!.settled;
    const stepEffects = new Map<string, RunEffect>();
    const flush = (tx: PeDbConnection) => {
      for (const [id, state] of settled)
        tx.update(runStep).set({ state }).where(eq(runStep.requestId, id)).run();
    };
    const done = Promise.withResolvers<unknown>();
    const stop = () => done.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    let worker: Worker | undefined;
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
        const env = bridgeRun.envelopeOf(id);
        stepEffects.set(
          id,
          env
            ? effectOf(env.effectKnowledge)
            : writeMethods.has(method) || (method.startsWith("host.") && request.mode === "commit")
              ? "confirmed"
              : "unchanged",
        );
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
      } catch (err) {
        if (err instanceof Error && "envelope" in err) {
          const env = err.envelope as OpEnvelope;
          if (method === "runCsharp") mergeCsharpTelemetry(r, env.result);
          stepEffects.set(id, effectOf(env.effectKnowledge));
          state = stepStateOf(env);
        } else if (bridgeRun.isUnsettled(id)) {
          state = "unknown";
          stepEffects.set(id, "unknown");
        }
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
          .safeParse(err instanceof Error && "problem" in err ? err.problem : null).data?.error;
        if (problem)
          (r.refusals ??= []).push({
            requestId: id,
            code: problem.details?.problem ?? problem.code,
            message: problem.message,
            next: Option.getOrUndefined(
              nextMove(problem.details?.next ?? problem.details?.refusal?.next),
            ),
          });
        throw err;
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
    const totalEffect = () =>
      [...stepEffects.values()].reduce(mergeEffect, "unchanged" as RunEffect);
    try {
      signal.throwIfAborted();
      r.phase = "executing";
      save(r);
      mkdirSync(root, { recursive: true });
      if (request.language === "ts") {
        const source = typescript(request);
        worker = acquire(
          JSON.stringify([principal, request.mode, request.allowIrreversible, !!request.source]),
          root,
        );
        proc = worker.proc;
        proc.once("error", lost).once("exit", lost).on("message", message);
        const input = payload(request.input, root);
        proc.send({ runId, source, root, input, spilled: input !== request.input });
      } else {
        const {
          runId: _runId,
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
      r.verdict = "ok";
      r.effect = totalEffect();
    } catch (error) {
      proc?.kill("SIGKILL");
      const abortReason = signal.aborted ? String(signal.reason) : undefined;
      control.abort();
      let directCsEnv: OpEnvelope | undefined;
      if (abortReason && pending.size) {
        r.phase = "stopping";
        save(r);
      }
      for (const [id, env] of await bridgeRun.reconcile(abortReason, closing.signal)) {
        pending.delete(id);
        settled.set(id, env ? stepStateOf(env) : "unknown");
        stepEffects.set(id, env ? effectOf(env.effectKnowledge) : "unknown");
        if (env) mergeCsharpTelemetry(r, env.result);
        if (env && request.language === "cs" && id === `${runId}:1`) directCsEnv = env;
      }
      for (const id of pending) (settled.set(id, "unknown"), stepEffects.set(id, "unknown"));
      pending.clear();
      const runEffect = totalEffect();
      if (directCsEnv) applyCsharpEnvelope(r, directCsEnv, root);
      else if (request.language === "cs" && error instanceof Error && "envelope" in error)
        applyCsharpEnvelope(r, error.envelope as OpEnvelope);
      else if (request.language === "cs" && !abortReason && runEffect === "unknown")
        Object.assign(r, {
          status: "unknown",
          verdict: "unknown",
          effect: "unknown",
          error: String(error),
          failureClass: "unknown",
        });
      else {
        r.status = abortReason
          ? abortReason === "timed_out"
            ? "timed_out"
            : "cancelled"
          : "failed";
        r.verdict = r.status;
        r.effect = runEffect;
        r.error = String(error);
        r.failureClass ??=
          r.status === "failed" ? (request.language === "cs" ? "revit" : "script") : r.status;
        if (error instanceof Error && "envelope" in error) r.result = error.envelope;
      }
    } finally {
      if (worker && r.status === "succeeded") {
        if (closing.signal.aborted || idle) worker.proc.kill("SIGKILL");
        else idle = worker;
      }
      delete r.phase;
      signal.removeEventListener("abort", stop);
      proc?.off("message", message).off("error", lost).off("exit", lost);
      jobs.delete(runId);
      r.durationMs = Date.now() - r.startedAt;
      r.effect ??= "unchanged";
      r.verdict =
        r.status === "succeeded"
          ? "ok"
          : r.verdict === "refused" && r.status === "failed"
            ? "refused"
            : r.status;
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
  const progress = (r: RunReceipt) => {
    if (r.status !== "running") return r;
    r.elapsedMs = Math.max(0, Date.now() - r.startedAt);
    const step = r.childRunIds.at(-1);
    if (step && bridge.podlessRuns && jobs.has(r.runId)) {
      const key = createHash("sha256").update(step).digest("hex");
      try {
        const path = join(bridge.podlessRuns, `progress-${key}.json`);
        const latest = notification.parse(JSON.parse(readFileSync(path, "utf8")));
        if (latest.at >= r.startedAt) r.progress = latest;
      } catch {}
    }
    if (r.phase === "queued") {
      for (const { receipt } of jobs.values()) {
        if (
          receipt.sessionId === r.sessionId &&
          receipt.runId !== r.runId &&
          receipt.phase !== "queued"
        ) {
          r.waitingFor = receipt.runId;
          break;
        }
      }
    }
    return r;
  };
  const get = (id: string): RunReceipt | undefined => {
    const row = db.db
      .select()
      .from(run)
      .where(and(scriptRun, eq(run.id, id)))
      .get();
    if (!row) return undefined;
    const steps = db.db
      .select()
      .from(runStep)
      .where(eq(runStep.runId, id))
      .orderBy(asc(runStep.dispatchedMs), asc(runStep.requestId))
      .all();
    const live = jobs.get(id);
    if (live) for (const step of steps) step.state = live.settled.get(step.requestId) ?? step.state;
    return progress({ ...(JSON.parse(row.receiptJson) as RunReceipt), steps });
  };
  const reconcile = async (id: string): Promise<RunReceipt | undefined> => {
    const cur = get(id);
    const unknown =
      !cur || jobs.has(id) ? [] : (cur.steps ?? []).filter((s) => s.state === "unknown");
    const pipe = unknown.length
      ? await bridge.pipe(cur!.sessionId).catch(() => undefined)
      : undefined;
    if (!cur || !pipe) return cur;
    const updates = new Map<string, string>();
    const effects: RunEffect[] = [];
    const { steps: _steps, ...next } = cur;
    await Promise.all(
      unknown.map(async (s) => {
        const env = await fetchClaim(pipe, s.requestId);
        if (!env) return;
        updates.set(s.requestId, stepStateOf(env));
        effects.push(effectOf(env.effectKnowledge));
        mergeCsharpTelemetry(next, env.result);
        if (next.language === "cs" && s.requestId === `${next.runId}:1`)
          applyCsharpEnvelope(next, env);
      }),
    );
    if (!updates.size) return cur;
    const stateOf = (s: RunStepRecord) => updates.get(s.requestId) ?? s.state;
    const priorWrite =
      next.mode === "commit" &&
      (cur.steps ?? []).some(
        (s) =>
          stateOf(s) === "succeeded" &&
          (s.method === "runCsharp" || s.method === "invokeOp" || writeMethods.has(s.method)),
      );
    if ((cur.steps ?? []).some((s) => stateOf(s) === "unknown")) next.effect = "unknown";
    else if (next.language !== "cs")
      next.effect = effects.reduce(mergeEffect, priorWrite ? "confirmed" : "unchanged");
    db.transaction("run.reconcile", (tx) => {
      for (const [reqId, state] of updates)
        tx.update(runStep).set({ state }).where(eq(runStep.requestId, reqId)).run();
      tx.update(run)
        .set({ status: next.status, receiptJson: JSON.stringify(next) })
        .where(eq(run.id, id))
        .run();
    });
    return get(id);
  };
  const start = (request: RunRequest, identity: RequestIdentityValue) => {
    const ownerKey = runPrincipal(identity);
    const runId = request.runId ?? randomUUID();
    const requestHash = createHash("sha256")
      .update(JSON.stringify({ ...request, runId }))
      .digest("hex");
    const existing = request.runId && get(runId);
    if (existing) {
      if (existing.callerKey !== ownerKey || existing.requestHash !== requestHash)
        throw Object.assign(Error("Run id conflict"), { status: 409 });
      return {
        runId,
        result: jobs.get(runId)?.promise ?? reconcile(runId).then((x) => x ?? existing),
      };
    }
    const admission = db.admission();
    if (!admission.open) throw Error(admission.reason);
    if (closing.signal.aborted || jobs.size >= 32) throw Error("Run queue unavailable");
    const r: RunReceipt = {
      runId,
      rootRunId: runId,
      requestHash,
      phase: "queued",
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
      callerKey: ownerKey,
    };
    save(r);
    const control = new AbortController();
    const completion = Promise.withResolvers<RunReceipt>();
    const timer = setTimeout(() => control.abort("timed_out"), request.timeoutMs);
    const result = completion.promise.finally(() => clearTimeout(timer));
    jobs.set(runId, { control, promise: result, settled: new Map(), receipt: r });
    const withdraw = () => {
      jobs.delete(runId);
      delete r.phase;
      const status = control.signal.reason;
      Object.assign(r, {
        status,
        verdict: status,
        effect: "unchanged",
        failureClass: status,
        error:
          status === "timed_out"
            ? "Timed out in the queue. Nothing ran."
            : "Stopped in the queue. Nothing ran.",
        durationMs: Date.now() - r.startedAt,
      });
      try {
        save(r);
        onSettled?.(r, identity);
        completion.resolve(r);
      } catch (error) {
        completion.reject(error);
      }
    };
    control.signal.addEventListener("abort", withdraw, { once: true });
    const key = request.sessionId;
    const queue = (queues.get(key) ?? Promise.resolve()).then(async () => {
      control.signal.removeEventListener("abort", withdraw);
      if (!control.signal.aborted)
        await execute(request, identity, control, r).then(completion.resolve, completion.reject);
    });

    queues.set(key, queue);
    void queue.then(() => {
      if (queues.get(key) === queue) queues.delete(key);
    });
    return { runId, result };
  };
  return {
    start,
    get,
    reconcile,
    list: () =>
      db.db
        .select({ receiptJson: sql<string>`json_remove(${run.receiptJson}, '$.result')` })
        .from(run)
        .where(scriptRun)
        .orderBy(desc(eq(run.status, "running")), desc(run.createdMs))
        .limit(50)
        .all()
        .map((row): RunReceipt => progress(JSON.parse(row.receiptJson))),
    cancel(id: string) {
      const job = jobs.get(id);
      if (!job) return false;
      job.control.abort("cancelled");
      return true;
    },
    async close() {
      closing.abort();
      for (const job of jobs.values()) job.control.abort("cancelled");
      idle?.proc.kill("SIGKILL");
      await Promise.all(queues.values());
    },
  };
}
