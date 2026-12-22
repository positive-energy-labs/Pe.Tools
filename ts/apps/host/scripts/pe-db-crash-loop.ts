/**
 * Interrupt the real `@pe/host-core` `ActionJournal.execute` path with SIGKILL
 * (TerminateProcess on Windows). Each child stops at a known SQLite/external-effect boundary and
 * the parent independently checks the latest receipt, `op_attempt` row, `host_fact`, `BlobStore`
 * evidence, and external effect witness on a fresh `ActionJournal` over the same `pe.db`.
 *
 * Run from ts: node --import jiti/register apps/host/scripts/pe-db-crash-loop.ts <kills> <new scratch directory>
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, count, eq, max, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import {
  ActionJournal,
  AuthorityDb,
  BlobStore,
  hostCoreLayer,
  writer,
  type Command,
  type StepContribution,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { desktopHostLayer, localPortsLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";

const { command: commandRow, hostFact, opAttempt } = peDbSchema;
const phases = ["admission", "dispatch", "landed", "terminal-write", "committed"] as const;
type Phase = (typeof phases)[number];
const STEP_KIND = "crash-loop-step";
const OP_KEY = "test.crash.write";
const HUMAN = {
  requestId: "req-crash-loop",
  caller: { kind: "human", via: "cli" },
  readOnly: false,
} as const;

const PLANNER = { ...HUMAN, caller: { kind: "human", via: "local" } } as const;

const stateDir = (root: string) => stateTree(root).directory("crash");
const dbPath = (root: string) => join(stateDir(root).path, "pe.db");
const blobsRoot = (root: string) => join(stateDir(root).path, "blobs");
const witnessPath = (root: string, id: string) => join(root, id);

function park(phase: Phase): never {
  writeSync(1, `${phase}\n`);
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

/**
 * Wraps the real `desktopAuthorityDbLayer` so a writer child can park (and get SIGKILLed) inside
 * the exact SQLite transaction BEFORE commit — proving SQLite WAL rollback & recovery invariants.
 */
function makeInstrumentedAuthorityDb(path: string, id: string, phase: Phase) {
  const baseLayer = desktopAuthorityDbLayer(path, { walCheckpointInterval: null });
  return Layer.effect(
    AuthorityDb,
    Effect.gen(function* () {
      const inner = yield* AuthorityDb;
      const wrapped: AuthorityDb["Service"] = {
        ...inner,
        tx: (label, fn) =>
          inner.tx(label, (tx) => {
            const result = fn(tx);
            const row = tx.select().from(commandRow).where(eq(commandRow.id, id)).limit(1).get();
            const step = tx
              .select()
              .from(opAttempt)
              .where(eq(opAttempt.commandId, id))
              .limit(1)
              .get();
            if (phase === "admission" && row?.state === "running" && !step) park(phase);
            if (phase === "dispatch" && step?.state === "dispatched") park(phase);
            if (phase === "terminal-write" && row?.state === "succeeded") park(phase);
            return result;
          }),
      };
      return wrapped;
    }),
  ).pipe(Layer.provide(baseLayer));
}

type Input = { readonly id: string };
const plan: Command<Input, Input> = {
  key: "test.crash.plan",
  bind: (prepared) => Effect.succeed({ claims: [], consumes: [], footprint: [], prepared }),
  run: (result) => Effect.succeed({ result }),
};
const crashCommand: Command<Input, Input> = {
  key: OP_KEY,
  bind: (input, ctx) =>
    Effect.gen(function* () {
      const [preview] = yield* ctx.readReceipts({ id: `plan-${input.id}` });
      if (
        preview?.state !== "succeeded" ||
        preview.key !== plan.key ||
        preview.input.id !== input.id
      )
        throw Error("The shared plan is missing");
      return { claims: [], consumes: [], footprint: [], prepared: input, previewRef: preview.id };
    }),
  run: (prepared, step) =>
    Effect.gen(function* () {
      const dispatched = yield* step.contributed({
        kind: STEP_KIND,
        key: OP_KEY,
        input: { id: prepared.id },
      });
      if (dispatched.outcome.kind !== "succeeded") {
        throw new Error(`Unexpected step outcome: ${dispatched.outcome.kind}`);
      }
      return { result: dispatched.outcome.result };
    }),
};

async function runWriter(root: string, id: string, phase: Phase) {
  const config = resolveDesktopHostConfig();
  const crashStep: StepContribution = {
    kind: STEP_KIND,
    dispatch: (step) =>
      Effect.sync(() => {
        writeFileSync(witnessPath(root, id), step.requestId, { flag: "wx", flush: true });
        if (phase === "landed") park(phase);
        return { kind: "succeeded" as const, result: { id, stepId: step.requestId } };
      }),
    opState: () =>
      Effect.succeed({ kind: "unknown" as const, dispatched: true, message: "crashed" }),
    cancel: () => Effect.void,
  };

  const basePorts = localPortsLayer(config, {
    authorityDb: { path: dbPath(root), walCheckpointInterval: null },
    cacheDb: { path: join(stateDir(root).path, "cache.db") },
    blobs: { rootDir: blobsRoot(root) },
    contributions: { steps: [crashStep] },
  });
  const ports = Layer.merge(basePorts, makeInstrumentedAuthorityDb(dbPath(root), id, phase));
  const core = hostCoreLayer().pipe(Layer.provideMerge(ports));

  const program = Effect.gen(function* () {
    const journal = yield* ActionJournal;
    const by = yield* writer(HUMAN);
    yield* journal.execute(plan, { id }, yield* writer(PLANNER), { id: `plan-${id}` });
    const receipt = yield* journal.execute(crashCommand, { id }, by, { id, wait: true });
    if (receipt.state !== "succeeded") throw Error(JSON.stringify(receipt));
    if (phase === "committed") park(phase);
    throw Error(`The writer passed its ${phase} checkpoint`);
  }).pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(core), Effect.scoped);
  // effect-edge: process-main
  await Effect.runPromise(program);
}

async function check(root: string, id: string, phase: Phase, floor: number) {
  const config = resolveDesktopHostConfig();
  const assert = (holds: unknown, reason: string) => {
    if (!holds) throw Error(`${id} (${phase}): ${reason}`);
  };

  // First inspect raw SQLite before recovery runs (after SQLite WAL rollback of any uncommitted tx).
  const preDb = openPeDb(dbPath(root));
  let preRow: typeof commandRow.$inferSelect | undefined;
  let preStep: typeof opAttempt.$inferSelect | undefined;
  let last = 0;
  try {
    assert(
      preDb.raw.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok",
      "integrity_check failed",
    );
    assert(preDb.admission().open, "discard fence closed");
    last =
      preDb.db
        .select({ last: max(hostFact.seq) })
        .from(hostFact)
        .get()?.last ?? 0;
    assert(last >= floor, "publication order went backwards");
    preRow = preDb.db.select().from(commandRow).where(eq(commandRow.id, id)).limit(1).get();
    preStep = preDb.db.select().from(opAttempt).where(eq(opAttempt.commandId, id)).limit(1).get();
  } finally {
    preDb.close();
  }

  // Boot a fresh `@pe/host-core` ActionJournal on the same `pe.db` (triggers crash recovery).
  const crashRecoveryStep: StepContribution = {
    kind: STEP_KIND,
    dispatch: () => Effect.die(new Error("Recovery must never re-dispatch a step")),
    opState: () =>
      Effect.succeed({ kind: "unknown" as const, dispatched: true, message: "unsettled" }),
    cancel: () => Effect.void,
  };
  // effect-edge: island, phase 5
  const recovered = await Effect.runPromise(
    Effect.gen(function* () {
      const journal = yield* ActionJournal;
      const blobs = yield* BlobStore;
      yield* journal.reconcile();
      const [answer] = yield* journal.read({ id });
      if (existsSync(witnessPath(root, id))) {
        const owner = yield* writer(HUMAN);
        const planner = yield* writer(PLANNER);
        const exact = yield* journal.execute(crashCommand, { id }, owner, { id, wait: false });
        assert(
          exact.id === answer?.id && exact.state === answer.state,
          "retry changed the recovered receipt",
        );
        const foreign = yield* Effect.flip(
          journal.execute(crashCommand, { id }, planner, { id, wait: false }),
        );
        assert(foreign.problem === "action.id-reused", "planner replayed another author's write");
        const again = yield* Effect.flip(
          journal.execute(crashCommand, { id }, planner, { id: `again-${id}`, wait: false }),
        );
        assert(
          again.problem ===
            (answer?.state === "running" ? "action.claimed" : "action.receipt-consumed"),
          "plan burn lost across restart",
        );
      }
      const evidencePresent = preStep?.evidenceSha
        ? (yield* blobs.stat(preStep.evidenceSha as never)) !== null
        : false;
      return { answer, evidencePresent };
    }).pipe(
      Effect.provide(FeedDepsNoopLayer),
      Effect.provide(
        desktopHostLayer(config, {
          ports: {
            authorityDb: { path: dbPath(root), walCheckpointInterval: null },
            cacheDb: { path: join(stateDir(root).path, "cache.db") },
            blobs: { rootDir: blobsRoot(root) },
            contributions: { steps: [crashRecoveryStep] },
          },
        }),
      ),
      Effect.scoped,
    ),
  );

  // Re-inspect SQLite after recovery.
  const db = openPeDb(dbPath(root));
  try {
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
          eq(sql<string>`json_extract(${hostFact.payloadJson}, '$.id')`, id),
        ),
      )
      .get()!;
    const postLast =
      db.db
        .select({ last: max(hostFact.seq) })
        .from(hostFact)
        .get()?.last ?? 0;
    assert(postLast >= floor, "post-recovery publication order went backwards");

    const landed = existsSync(witnessPath(root, id));
    assert(
      landed === ["landed", "terminal-write", "committed"].includes(phase),
      "external effect witness disagrees",
    );

    const answer = recovered.answer;
    if (phase === "admission") {
      assert(!preRow && !preStep && !answer && commits === 0, "uncommitted admission survived");
    } else if (phase === "dispatch") {
      assert(
        (!preStep || (preStep.state === "pending" && preStep.dispatchedMs === null)) &&
          answer?.state !== "succeeded",
        `uncommitted dispatch survived or received a false answer: preStep=${preStep?.state} answer=${answer?.state}`,
      );
    } else if (phase === "landed") {
      assert(
        (answer?.state === "unknown" || answer?.state === "running") &&
          step?.state === "open" &&
          step?.evidenceSha === null,
        `an effect without a durable answer was reported as settled: step=${step?.state} answer=${answer?.state}`,
      );
    } else if (phase === "terminal-write") {
      const expectedStepId = readFileSync(witnessPath(root, id), "utf8");
      assert(
        preRow?.state === "running" &&
          step?.state === "succeeded" &&
          step.id === expectedStepId &&
          step.evidenceSha !== null &&
          recovered.evidencePresent,
        `terminal-write rollback lost step evidence or committed command prematurely: preRow=${preRow?.state} step=${step?.state}`,
      );
      assert(
        answer?.state !== "running",
        `stranded terminal-write row remained running after recovery: ${answer?.state}`,
      );
    } else {
      const expectedStepId = readFileSync(witnessPath(root, id), "utf8");
      assert(
        row?.state === "succeeded" &&
          answer?.state === "succeeded" &&
          step?.state === "succeeded" &&
          step.id === expectedStepId &&
          step.evidenceSha !== null &&
          recovered.evidencePresent &&
          commits >= 1,
        `committed command lost state or evidence: row=${row?.state} answer=${answer?.state} step=${step?.state} commits=${commits}`,
      );
    }
    return { last: Math.max(last, postLast), commits };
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
if (arg === "--writer") {
  await runWriter(root, id!, phase as Phase);
} else {
  const kills = Number(arg);
  if (!Number.isSafeInteger(kills) || kills < phases.length) throw Error("Use at least five kills");
  mkdirSync(root, { recursive: true });
  // First boot is not itself a crash target. Every writer sees the same discard identity.
  openPeDb(dbPath(root)).close();
  let floor = 0;
  let commits = 0;
  for (let i = 0; i < kills; i++) {
    const attemptId = `attempt-${i}`;
    const targetPhase = phases[i % phases.length]!;
    await crashOnce(root, attemptId, targetPhase);
    const verdict = await check(root, attemptId, targetPhase, floor);
    floor = verdict.last;
    commits += verdict.commits;
  }
  console.log(
    `PASS: hard_kills=${kills} commits_checked=${commits} false_answers=0 scratch=${root}`,
  );
}
