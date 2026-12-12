/**
 * Interrupt the real ActionJournal.invoke → commit → writeJournal path with SIGKILL
 * (TerminateProcess on Windows). Each child stops at a known boundary and the parent
 * independently checks the latest receipt, dispatch row and external effect witness.
 * Run from ts: node --import jiti/register apps/host/scripts/pe-db-crash-loop.ts <kills> <new scratch directory>
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, count, eq, max, sql } from "drizzle-orm";
import { Deferred, Effect, FiberMap } from "effect";
import { FetchHttpClient } from "effect/http";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { z } from "zod";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { command } from "@pe/host-internal/command-executor";
import type { AttemptHost } from "@pe/host-internal/action-execution";
import { openPeDb, peDbSchema, type PeDb, type PeDbConnection } from "@pe/host-internal/sqlite";
import { sha256WireBytes } from "@pe/host-internal/native-evidence";
import type { FiberOwner } from "../src/action-journal.ts";
import { markDispatched, recordDecodedTerminal } from "../src/action-dispatch.ts";
import { followSdkOp, type SdkOpAvailability } from "../src/sdk-bridge-transport.ts";

const { command: commandRow, hostFact, opAttempt } = peDbSchema;
const phases = ["admission", "dispatch", "landed", "terminal-write", "committed"] as const;
type Phase = (typeof phases)[number];
const key = "test.crash.write";
const caller = { kind: "human", via: "cli" } as const;
const state = (root: string) => stateTree(root).directory("crash");
const dbPath = (root: string) => join(state(root).path, "pe.db");
const witness = (root: string, id: string) => join(root, id);

const bridgeWireReply = (stepId: string, id: string) =>
  JSON.stringify({
    verdict: "ok",
    requestId: stepId,
    key,
    result: { id },
    touched: { kind: "wrote", transactions: [id], added: 1, modified: 0, deleted: 0 },
  });

function park(phase: Phase): never {
  writeSync(1, `${phase}\n`);
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const owner = Effect.fnUntraced(function* () {
  const map = yield* FiberMap.make<string, unknown, unknown>();
  const run = yield* FiberMap.runtime(map)<AttemptHost>();
  return { map, fork: (id, effect) => run(id, effect) } satisfies FiberOwner;
});

async function writer(root: string, id: string, phase: Phase) {
  const db = openPeDb(dbPath(root));
  const stop = (tx: PeDbConnection) => {
    const row = tx.select().from(commandRow).where(eq(commandRow.id, id)).limit(1).get();
    const step = tx.select().from(opAttempt).where(eq(opAttempt.commandId, id)).limit(1).get();
    if (phase === "admission" && row?.state === "running" && !step) park(phase);
    if (phase === "dispatch" && step?.state === "dispatched") park(phase);
    if (phase === "terminal-write" && row?.state === "succeeded") park(phase);
  };
  const instrumented: PeDb = {
    ...db,
    write: (label, apply) =>
      db.write(label, (tx) => {
        const result = apply(tx);
        if (label === "journal.commit") stop(tx);
        return result;
      }),
  };
  const program = Effect.gen(function* () {
    const owners = { attempts: yield* owner(), cancels: yield* owner() };
    const journal = new ActionJournal(
      () => instrumented,
      state(root),
      Date.now,
      undefined,
      undefined,
      owners,
    );
    const definition = {
      says: "Crash proof",
      needs: "nothing",
      effect: "command",
      dirties: [],
      input: z.object({}),
    } as const;
    const executor = command(definition, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) =>
        execution
          .step("native", key, {}, (stepId) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => markDispatched(stepId, "bridge"));
              // This durable witness models an external effect that has already landed.
              writeFileSync(witness(root, id), stepId, { flag: "wx", flush: true });
              if (phase === "landed") park(phase);
              const raw = bridgeWireReply(stepId, id);
              const token = `crash-${stepId}`;
              const srv = createServer((_req, res) => {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(raw);
              });
              yield* Effect.promise(() => new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)));
              try {
                const { port } = srv.address() as AddressInfo;
                const available = yield* Deferred.make<SdkOpAvailability>();
                const decoded = yield* followSdkOp(
                  { port, token },
                  stepId,
                  key,
                  JSON.stringify({ requestId: stepId, key, body: {} }),
                  available,
                  () => Effect.void,
                );
                if (!decoded.terminal || !decoded.wireEvidence)
                  throw Error("Expected decoded bridge wire evidence");
                yield* Effect.promise(() =>
                  recordDecodedTerminal(stepId, {
                    transport: "bridge",
                    ...decoded.terminal!,
                    wireEvidence: decoded.wireEvidence!,
                  }),
                );
              } finally {
                srv.closeAllConnections();
                yield* Effect.promise(() => new Promise<void>((r) => srv.close(() => r())));
              }
              return { id };
            }),
          )
          .pipe(Effect.as(null)),
    });
    journal.bindCommands({
      probe: async () => null,
      target: async () => {},
      resolve: () => executor,
    });
    yield* Effect.promise(() =>
      journal.invoke({ id, key, target: { kind: "host" }, input: {} }, { caller, basis: null }),
    );
    const answer = yield* Effect.promise(() => journal.wait(id));
    if (answer.state !== "succeeded") throw Error(JSON.stringify(answer));
    if (phase === "committed") park(phase);
    throw Error(`The writer passed its ${phase} checkpoint`);
  }).pipe(
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(NodeFileSystem.layer),
    Effect.provide(NodePath.layer),
    Effect.ensuring(Effect.sync(db.close)),
  );
  await Effect.runPromise(program); // effect-edge: process-main
}

async function check(root: string, id: string, phase: Phase, floor: number) {
  const db = openPeDb(dbPath(root));
  try {
    const assert = (holds: unknown, reason: string) => {
      if (!holds) throw Error(`${id} (${phase}): ${reason}`);
    };
    assert(
      db.raw.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok",
      "integrity_check failed",
    );
    assert(db.admission().open, "discard fence closed");
    const last =
      db.db
        .select({ last: max(hostFact.seq) })
        .from(hostFact)
        .get()?.last ?? 0;
    assert(last >= floor, "publication order went backwards");
    const { n: deadDispatches } = db.db
      .select({ n: count() })
      .from(opAttempt)
      .where(eq(opAttempt.state, "dispatched"))
      .get()!;
    assert(deadDispatches === 0, "a dead incarnation still has dispatched attempts");
    const row = db.db.select().from(commandRow).where(eq(commandRow.id, id)).limit(1).get();
    const step = db.db.select().from(opAttempt).where(eq(opAttempt.commandId, id)).limit(1).get();
    const { n: commits } = db.db
      .select({ n: count() })
      .from(hostFact)
      .where(
        and(
          eq(hostFact.kind, "receipt"),
          eq(sql<string>`json_extract(${hostFact.payloadJson}, '$.body.value.id')`, id),
        ),
      )
      .get()!;
    const landed = existsSync(witness(root, id));
    assert(
      landed === ["landed", "terminal-write", "committed"].includes(phase),
      "external effect witness disagrees",
    );
    assert(commits === (row?.revision ?? 0), "receipt publications and command revision split");
    const journal = new ActionJournal(() => db, state(root), Date.now);
    const answer = (await journal.list(undefined, id))[0];
    if (phase === "admission")
      assert(!row && !step && !answer && commits === 0, "uncommitted admission survived");
    else if (phase === "dispatch")
      assert(
        step?.state === "pending" && step.dispatchedMs === null && answer?.state === "unknown",
        "uncommitted dispatch survived or received a false answer",
      );
    else if (phase === "landed")
      assert(
        answer?.state === "unknown" && step?.state === "open" && step.evidenceSha === null,
        "an effect without a durable answer was reported as settled",
      );
    else {
      const answeredStep = answer?.steps[0];
      const expectedStepId = readFileSync(witness(root, id), "utf8");
      assert(
        step?.state === "succeeded" &&
          answeredStep &&
          step.id === expectedStepId &&
          step.evidenceSha === sha256WireBytes(bridgeWireReply(expectedStepId, id)),
        "native evidence or effect identity was lost",
      );
      assert(
        answer?.state === (phase === "committed" ? "succeeded" : "incomplete"),
        "command settlement disagrees with commit",
      );
      assert(
        row?.state === (phase === "committed" ? "succeeded" : "running"),
        "command revision disagrees with commit",
      );
    }
    await journal.close();
    return { last, commits };
  } finally {
    db.close();
  }
}

function crashOnce(root: string, id: string, phase: Phase): Promise<void> {
  const child = spawn(
    process.execPath,
    [...process.execArgv, import.meta.filename, "--writer", root, id, phase],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  return new Promise((resolve, reject) => {
    let output = "";
    let sent = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(Error(`${id} timed out before ${phase}`));
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (!sent && output.includes(`${phase}\n`)) {
        sent = true;
        child.kill("SIGKILL");
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (sent && signal === "SIGKILL") resolve();
      else reject(Error(`writer exited at ${phase} with ${signal ?? code}: ${output}`));
    });
  });
}

const [arg, rootArg, id, phase] = process.argv.slice(2);
if (!rootArg) throw Error("Usage: pe-db-crash-loop.ts <kills> <new scratch directory>");
const root = resolve(rootArg);
process.env.PE_LANE = "dev";
process.env.PE_TOOLS_PRODUCT_HOME = join(root, "host-home");
const { ActionJournal } = await import("../src/action-journal.ts");
if (arg === "--writer") {
  await writer(root, id!, phase as Phase);
} else {
  const kills = Number(arg);
  if (!Number.isSafeInteger(kills) || kills < phases.length) throw Error("Use at least five kills");
  mkdirSync(root);
  // First boot is not itself a crash target. Every writer sees the same discard identity.
  openPeDb(dbPath(root)).close();
  let floor = 0;
  let commits = 0;
  for (let i = 0; i < kills; i++) {
    const id = `attempt-${i}`;
    const phase = phases[i % phases.length]!;
    await crashOnce(root, id, phase);
    const verdict = await check(root, id, phase, floor);
    floor = verdict.last;
    commits += verdict.commits;
  }
  console.log(
    `PASS: hard_kills=${kills} commits_checked=${commits} false_answers=0 scratch=${root}`,
  );
}
