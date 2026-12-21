import type { NativeStepEvidence } from "../ports.ts";
/**
 * `ActionJournal` + `RunRegistry` + `WorkRead` + `WorkWrite` over `AuthorityDb` (ADR 0050, 0038).
 *
 * Rows are the truth: `command` (receipt JSON + state), `op_attempt` (per-step state, dispatch
 * stamp, evidence), `host_fact` (publication order), `kv` (declared retirements), `subject` and
 * `work_edit` (Work). Nothing durable is mirrored in memory; the only live state is the run book
 * (runs die with the process by design) and one fiber per running command.
 *
 * One Layer builds all four, so Stop (`RunRegistry.apply`) reaches `cancelRun` and every write
 * door reads the same run book synchronously inside its own transaction, with no Layer cycle.
 */
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  FiberMap,
  Fiber,
  Layer,
  Option,
  PubSub,
  Scope,
  Stream,
} from "effect";
import type {
  ActionReceipt,
  Caller,
  Claim,
  Consumed,
  DocumentActTarget,
  DocumentMark,
  ExecutionTarget,
  FeedDep,
  Footprint,
  WorkKey,
  WorkPath,
} from "@pe/host-contracts/agent";
import {
  documentChangeSpanSchema,
  normalizePersistedReceipt,
  sameOpenFence,
  SPACE_PROPOSALS_ROUTE,
} from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { productPathNames } from "@pe/host-contracts/contracts";
// The desktop pe.db DDL is the one schema (relative: `@pe/host-internal` itself is Node-bound).
import { command, opAttempt } from "../../../host-internal/src/sqlite/schema-journal.ts";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import { kv } from "../../../host-internal/src/sqlite/schema-meta.ts";
import { adoptionHead, recordAdoption } from "../history/alternative-rows.ts";
import { insertReadingFacts } from "../reads/reading-facts.ts";
import { homeWrite } from "../homes/schema.ts";
import {
  AuthorityDb,
  BlobStore,
  HostContributions,
  PrincipalVerifier,
  RequestIdentity,
  type AttemptOutcome,
  type CoreDb,
  type DbError,
  type Sha256,
  type StepContribution,
  type Sync,
  type Writer,
} from "../ports.ts";
import {
  ActionJournal,
  CheckpointHistory,
  FeedDeps,
  Refused,
  RevitFleet,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  type CommandRunResult,
  type ConfirmedToken,
  type Dispatched,
  type RetirementCellSpec,
  type StepRecovery,
  type StepRunner,
  type WorkAdoption,
  type WorkPut,
  type WriteEvidence,
} from "../services.ts";
import { readBoundAuthority, readConfirmationToken } from "./confirmation.ts";
import { FactClock } from "../reads/fact-clock.ts";
import { workInput } from "../selection/inputs.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson, sameJson, workAddress } from "./json.ts";
import { projectWorks } from "./work-timeline.ts";
import { agentOf, makeRunBook, runKey } from "./runs.ts";
import {
  authorOf,
  landedMoves,
  listWorks,
  moveWorks,
  putWorks,
  readWork,
  restoreWork,
  retireRoutes,
  retireWork,
  settleMove,
  workHistory,
} from "./work-rows.ts";

/* ── The stored receipt ───────────────────────────────────────────────────────────────────── */

type StepState = "running" | "succeeded" | "failed" | "unknown" | "cancelled";
/** A command also settles `incomplete`: a known succeeded step is never erased by a later failure. */
type CommandState = StepState | "incomplete";
interface Step extends NativeStepEvidence {
  readonly id: string;
  readonly key: string;
  /** Core steps are ADR 0050 `native` attempts. */
  readonly kind: "native";
  /** The `HostContributions.steps` kind that runs it (the CLI); absent: Revit, via the Fleet. */
  readonly via?: string;
  /** The Revit session an `execute` step named itself; absent: the command target's session. */
  readonly session?: string;
  readonly input: unknown;
  state: StepState;
  dispatchedAt?: string;
  result?: unknown;
  error?: string;
  status?: number;
  notDispatched?: true;
  evidence?: { readonly result: unknown };
}
interface PersistedBoundRetirement {
  readonly mode: "tokens";
  readonly admittedHomeWriteSeq: number;
  readonly cells: ReadonlyArray<RetirementCellSpec>;
  confirmed: Array<{ readonly cellIndex: number; readonly evidence: WriteEvidence }>;
  claimedHomeWrites?: number[];
}
interface Draft {
  readonly id: string;
  readonly key: string;
  readonly caller: Caller;
  readonly target: ExecutionTarget;
  readonly input: Record<string, unknown>;
  readonly startedAt: string;
  readonly effects: Footprint;
  readonly consumes: ReadonlyArray<Consumed>;
  readonly claims: ReadonlyArray<Claim>;
  readonly prepared: { readonly state: "unprepared" };
  readonly recovery: [];
  steps: Step[];
  state: CommandState;
  retirements: ActionReceipt["retirements"];
  previewRef?: string;
  boundRetirement?: PersistedBoundRetirement;
  cancellationRequested?: true;
  result?: unknown;
  error?: string;
  status?: number;
  notDispatched?: true;
}
const asReceipt = (r: Draft): ActionReceipt =>
  normalizePersistedReceipt(r) as unknown as ActionReceipt;
const asFactReceipt = ({ claims: _, boundRetirement: __, ...r }: Draft): ActionReceipt =>
  r as unknown as ActionReceipt;
const rawAdmissionHash = (a: {
  readonly key: string;
  readonly target: ExecutionTarget;
  readonly input: Record<string, unknown>;
}): Sha256 => sha256Hex(canonicalJson({ key: a.key, target: a.target, input: a.input }));
const isLegacyAdmissionHash = (storedSha: string, draft: Draft): boolean => {
  const t = draft.target;
  if (
    storedSha === rawAdmissionHash({ key: draft.key, target: t, input: draft.input }) ||
    storedSha === sha256Hex(canonicalJson({ key: draft.key, input: draft.input }))
  )
    return true;
  if (t.kind !== "document" || !t.session) return false;
  const { session: _, ...noSession } = t;
  return storedSha === rawAdmissionHash({ key: draft.key, target: noSession, input: draft.input });
};

const CANCELLED = 499;
const encoder = new TextEncoder();
/**
 * One row per `execute` command until its steps are all settled: `ran` says whether its run
 * returned. It is how a later boot tells an `execute` row (whose run died with the process) from
 * a legacy pre-planned row (whose steps were its whole plan).
 */
const EXECUTE_NS = "journal.execute";
const blocked = {
  failed: "An earlier step did not succeed, so this step was never sent.",
  restart:
    "The host restarted before this step was sent; a recovered action only settles what was sent.",
  unproven:
    "Revit's answer carried no verified evidence; the step stays open until its op state is read.",
  stranded:
    "The host stopped before this command finished; its sent steps are settled, but what it would have done next is unknown.",
};
/** Who runs a step: a `HostContributions.steps` runner, or the Fleet on one Revit session. */
type StepRoute = { readonly runner: StepContribution } | { readonly session: string };

const storage = (error: DbError) =>
  new Refused({
    problem: "journal.storage",
    message: `pe.db ${error.label} failed (${error.code})`,
    status: 503,
  });
const notFound = (id: string) =>
  new Refused({ problem: "action.not-found", message: `No action ${id} you can see`, status: 404 });
const iso = (ms: number) => new Date(ms).toISOString();
/** The target's Revit session, or null: an empty id names no session. */
const sessionOf = (target: ExecutionTarget) =>
  ((target.kind === "session" || target.kind === "document") && target.session) || null;
/**
 * Legacy fail-closed `visibleTo` parity (P-063): only `local` and `cli` humans see and cancel all
 * actions; tailnet/remote callers and agents see and cancel only their own actions.
 */
const visible = (caller: Caller, owner: Caller): boolean => {
  if (caller.kind === "anonymous" || caller.kind === "service") return false;
  if (caller.kind === "human" && (caller.via === "local" || caller.via === "cli")) return true;
  if (caller.kind === "pea") {
    const ownerAgent = agentOf(owner);
    return (
      ownerAgent !== null &&
      (ownerAgent.thread === caller.thread ||
        (caller.root !== undefined &&
          ownerAgent.root !== undefined &&
          sameJson(ownerAgent.root, caller.root)))
    );
  }
  if (caller.kind === "page") {
    return owner.kind === "page" && owner.page === caller.page;
  }
  if (caller.kind === "external-mcp") {
    return (
      owner.kind === "external-mcp" &&
      (owner.context === caller.context ||
        (caller.device !== undefined && owner.device === caller.device))
    );
  }
  return authorOf(caller) === authorOf(owner);
};

const receiptDepsOf = (draft: Draft): ReadonlyArray<FeedDep> => [
  `receipts:${draft.id}` as FeedDep,
  draft.target.kind === "document" ? feedDep.receipts(draft.target.key) : feedDep.shell,
];

const hasWriteStep = (draft: Draft): boolean =>
  draft.steps.some(
    (s) =>
      s.state === "succeeded" &&
      (s.transport !== "bridge" ||
        !s.touched ||
        ["wrote", "unknown", "restoreFailed"].includes(s.touched.kind)),
  );

/** The `op_attempt.state` a receipt step projects to (the CHECKs and triggers hold the rest). */
function attemptState(step: Step) {
  switch (step.state) {
    case "running":
      return step.dispatchedAt ? "dispatched" : "pending";
    case "failed":
    case "cancelled":
      // A dispatch stamp is sticky (ADR 0050): a provably unsent step that was already stamped
      // keeps its stamp and settles `unknown`, never `refused`, and never an evidence-less native
      // `cancelled` (the evidence trigger refuses that).
      if (step.notDispatched)
        return step.dispatchedAt ? "unknown" : step.state === "failed" ? "refused" : "cancelled";
      return step.state;
    case "unknown":
      return step.dispatchedAt ? "open" : "unknown";
    default:
      return step.state;
  }
}

/**
 * The command's state from its steps; terminal fields are rewritten from scratch. `open`: an
 * `execute` run is still live and may add steps, so settled steps alone never conclude it.
 */
function conclude(draft: Draft, open: boolean) {
  delete draft.result;
  delete draft.error;
  delete draft.status;
  delete draft.notDispatched;
  const steps = draft.steps;
  if (open || steps.some((step) => step.state === "running")) return void (draft.state = "running");
  const sent = steps.some((step) => step.dispatchedAt && !step.notDispatched);
  const bad =
    steps.find((step) => step.state === "unknown") ??
    steps.find((step) => step.state !== "succeeded" && !step.notDispatched) ??
    steps.find((step) => step.state !== "succeeded");
  if (!bad) {
    draft.state = "succeeded";
    draft.result =
      steps.length === 1 ? (steps[0]!.result ?? null) : steps.map((s) => s.result ?? null);
    return;
  }
  draft.state = bad.state;
  draft.error = bad.error ?? "The action did not succeed";
  draft.status = bad.status ?? 500;
  if (!sent && bad.state !== "unknown") draft.notDispatched = true;
  // A step that landed before a later failure or cancel is never erased (desktop `settle`).
  if (bad.state !== "unknown" && steps.some((step) => step.state === "succeeded")) {
    draft.state = "incomplete";
    draft.result = null;
  }
}

/** Concludes the command; a terminal command that did not succeed retires nothing. */
function decide(draft: Draft, open = false): CommandState {
  conclude(draft, open);
  const state: CommandState = draft.state;
  if (
    state !== "running" &&
    state !== "unknown" &&
    state !== "succeeded" &&
    draft.retirements === "undecided"
  )
    draft.retirements = [];
  return state;
}

const blockPending = (draft: Draft, error: string) => {
  let count = 0;
  for (const step of draft.steps)
    if (step.state === "running" && !step.dispatchedAt) {
      Object.assign(step, { state: "cancelled", error, status: CANCELLED, notDispatched: true });
      count++;
    }
  return count;
};

/* ── Sync row access (inside one AuthorityDb transaction) ─────────────────────────────────── */

const parseDraft = (json: string): Draft => {
  const draft = JSON.parse(json) as Draft;
  // Historical receipts can still carry retirement metadata from before token authority.
  if (draft.boundRetirement?.mode !== "tokens") delete draft.boundRetirement;
  return draft;
};

/**
 * The basis the next reviewed step of a command must find. The first carries the sealed review; each
 * later one chains on the basis its predecessor reported reaching in the API turn it finished in
 * (`ReviewedStepBasis`), so the command's own write is no foreign edit and any edit after it is.
 * A predecessor that reported nothing (refused, failed, unknown, still running, or finished late)
 * leaves the chain where it was: if it wrote, Revit refuses the next step. Never the latest roster.
 */
const chainedReview = (
  db: CoreDb,
  commandId: string,
  steps: ReadonlyArray<Step>,
  sealed: DocumentMark,
): { readonly reviewed: DocumentMark; readonly since?: number } => {
  const onOpening = new Set(
    db
      .select({ id: opAttempt.id, openFence: opAttempt.openFence })
      .from(opAttempt)
      .where(eq(opAttempt.commandId, commandId))
      .all()
      .filter((row) => row.openFence && sameOpenFence(JSON.parse(row.openFence), sealed.fence))
      .map((row) => row.id),
  );
  let chain: { reviewed: DocumentMark; since?: number } = { reviewed: sealed };
  for (const step of steps) {
    if (!onOpening.has(step.id) || step.state !== "succeeded") continue;
    const after = documentChangeSpanSchema.shape.after.safeParse(step.nativeEvidence?.after).data;
    const { reviewed } = chain;
    if (
      after &&
      after.key === reviewed.key &&
      sameOpenFence(after.fence, reviewed.fence) &&
      after.revision >= reviewed.changeRevision
    )
      chain = {
        reviewed: { ...reviewed, source: after.source, changeRevision: after.revision },
        since: reviewed.changeRevision,
      };
  }
  return chain;
};

const load = (db: CoreDb, id: string) => {
  const row = db
    .select({
      json: command.receiptJson,
      revision: command.revision,
      runRef: command.runRef,
      intentSha: command.intentSha,
    })
    .from(command)
    .where(eq(command.id, id))
    .get();
  return row && { ...row, draft: parseDraft(row.json) };
};
type Loaded = NonNullable<ReturnType<typeof load>>;

type FactCollector = (deps: ReadonlyArray<FeedDep>, seq: number) => void;

function save(
  db: CoreDb,
  row: Loaded,
  at: number,
  evidence?: { readonly step: string; readonly sha: Sha256 },
  onFact?: FactCollector,
) {
  const { draft } = row;
  const stamps = draft.steps.flatMap((step) =>
    step.dispatchedAt ? [Date.parse(step.dispatchedAt)] : [],
  );
  const dispatchedMs = stamps.length ? Math.min(...stamps) : null;
  const refused =
    (draft.state === "failed" || draft.state === "cancelled") &&
    draft.notDispatched &&
    dispatchedMs === null;
  const json = JSON.stringify(draft);
  db.update(command)
    .set({
      revision: row.revision + 1,
      state: refused ? "refused" : draft.state,
      dispatchedMs: sql`coalesce(${command.dispatchedMs}, ${dispatchedMs})`,
      receiptJson: json,
      updatedMs: at,
    })
    .where(eq(command.id, draft.id))
    .returning({ id: command.id })
    .all();
  for (const step of draft.steps)
    db.update(opAttempt)
      .set({
        state: attemptState(step),
        dispatchedMs: sql`coalesce(${opAttempt.dispatchedMs}, ${step.dispatchedAt ? Date.parse(step.dispatchedAt) : null})`,
        evidenceSha: sql`coalesce(${opAttempt.evidenceSha}, ${evidence?.step === step.id ? evidence.sha : null})`,
      })
      .where(and(eq(opAttempt.commandId, draft.id), eq(opAttempt.id, step.id)))
      .returning({ id: opAttempt.id })
      .all();
  if (draft.state !== "running") {
    fact(
      db,
      "receipt",
      row.runRef,
      { id: draft.id, deps: receiptDepsOf(draft), receipt: asFactReceipt(draft) },
      at,
      onFact,
    );
  }
  row.revision += 1;
}

function fact(
  db: CoreDb,
  kind: string,
  runRef: string | null,
  payload: { readonly deps?: ReadonlyArray<FeedDep>; readonly [key: string]: unknown },
  at: number,
  onFact?: FactCollector,
) {
  const seq = db
    .insert(hostFact)
    .values({ kind, runRef, payloadJson: JSON.stringify(payload), createdMs: at })
    .returning({ seq: hostFact.seq })
    .get()!.seq;
  if (onFact && payload.deps?.length) onFact(payload.deps, seq);
  return seq;
}

/** Flags the command, blocks its queued steps, and names the dispatched steps to signal. */
function requestCancel(
  db: CoreDb,
  row: Loaded,
  at: number,
  reason: string,
  open: boolean,
  onFact?: FactCollector,
) {
  row.draft.cancellationRequested = true;
  const queued = blockPending(row.draft, reason);
  decide(row.draft, open);
  save(db, row, at, undefined, onFact);
  const inFlight = row.draft.steps.filter((step) => step.state === "running" && step.dispatchedAt);
  return { receipt: row.draft, inFlight, queued };
}

const reusedRefusal = (id: string) =>
  new Refused({
    problem: "action.id-reused",
    message: `Action id ${id} already names a different command`,
    status: 409,
  });
const foreignCallerRefusal = (id: string, caller: Caller, owner: Caller) =>
  visible(caller, owner)
    ? new Refused({
        problem: "context.foreign-caller",
        message: "Original command belongs to another caller",
        status: 403,
      })
    : reusedRefusal(id);

/** Intent dedupe: the stored row when `id` replays the same intent by the same caller, else refused. */
function replayOf(db: CoreDb, id: string, intentSha: Sha256, caller: Caller) {
  const stored = db
    .select({ intentSha: command.intentSha, json: command.receiptJson })
    .from(command)
    .where(eq(command.id, id))
    .get();
  if (!stored) return null;
  const draft = parseDraft(stored.json);
  if (authorOf(draft.caller) !== authorOf(caller))
    return { kind: "refused" as const, refused: foreignCallerRefusal(id, caller, draft.caller) };
  return stored.intentSha === intentSha
    ? { kind: "replay" as const, draft }
    : { kind: "refused" as const, refused: reusedRefusal(id) };
}

/** Validates resend first-send timestamps against clock skew (`journal.future-send`) and discard epoch (`journal.discarded`, P-076). */
function checkResendTimestamp(
  id: string,
  options: { readonly resent?: boolean; readonly sentAt?: string } | undefined,
  at: number,
  discardedAt: string | null,
): Refused | null {
  if (!options?.resent) return null;
  const parsedSent = options.sentAt !== undefined ? Date.parse(options.sentAt) : Number.NaN;
  if (!Number.isNaN(parsedSent) && parsedSent > at + 5 * 60_000) {
    return new Refused({
      problem: "journal.future-send",
      message: `Action '${id}' has a first-send time more than five minutes ahead of the host clock. Nothing was run.`,
      status: 409,
    });
  }
  if (discardedAt !== null) {
    const parsedDiscard = Date.parse(discardedAt);
    if (Number.isNaN(parsedSent) || !(parsedSent > parsedDiscard)) {
      return new Refused({
        problem: "journal.discarded",
        message: `The host cannot verify whether action '${id}' already ran. Check its result before submitting a new action.`,
        status: 409,
      });
    }
  }
  return null;
}

/** Writes the admitted command row and its first receipt fact. */
function record(
  db: CoreDb,
  draft: Draft,
  intentSha: Sha256,
  runRef: string | null,
  at: number,
  onFact?: FactCollector,
) {
  const seq = fact(
    db,
    "receipt",
    runRef,
    { id: draft.id, deps: receiptDepsOf(draft), receipt: asFactReceipt(draft) },
    at,
    onFact,
  );
  db.insert(command)
    .values({
      id: draft.id,
      receiptId: draft.id,
      revision: 1,
      key: draft.key,
      intentSha,
      runRef,
      state: "running",
      dispatchedMs: null,
      receiptJson: JSON.stringify(draft),
      firstSeq: seq,
      createdMs: at,
      updatedMs: at,
    })
    .returning({ id: command.id })
    .all();
}

/**
 * The claims a row holds. Only a running action holds a claim, except a plan's `receipt`: a
 * single-use token every row that may have dispatched keeps for good (a provably unsent refusal
 * gives it back). Same rule as the desktop journal's `claimsOf`.
 */
function heldClaims(draft: Draft): ReadonlyArray<Claim> {
  const spent = !(
    (draft.state === "failed" || draft.state === "cancelled") &&
    draft.notDispatched === true &&
    !draft.steps.some((step) => step.dispatchedAt)
  );
  return draft.claims.filter((claim) =>
    claim.kind === "receipt" ? spent : draft.state === "running",
  );
}

/** The first of `claims` another stored row still holds, as a refusal; null when all are free. */
function claimConflict(db: CoreDb, claims: ReadonlyArray<Claim>): Refused | null {
  if (!claims.length) return null;
  const holders = db
    .select({ json: command.receiptJson })
    .from(command)
    .where(sql`json_array_length(${command.receiptJson}, '$.claims') > 0`)
    .all()
    .map(({ json }) => JSON.parse(json) as Draft);
  for (const holder of holders)
    for (const held of heldClaims(holder)) {
      const claim = claims.find((wanted) => sameJson(wanted, held));
      if (!claim) continue;
      const consumed = claim.kind === "receipt" && holder.state !== "running";
      return new Refused({
        problem: consumed ? "action.receipt-consumed" : "action.claimed",
        message: consumed
          ? `An earlier action (${holder.id}) already used this plan. Generate a fresh plan before trying again.`
          : `Action ${holder.id} holds this ${claim.kind} claim. Try again when that action finishes.`,
        status: 409,
      });
    }
  return null;
}

/**
 * Retires verified cells (only those untouched since `consumedAt`) in the settling
 * transaction, stamps the consumed edits with the receipt, and publishes each Work that moved.
 */
function retireCells(
  db: CoreDb,
  draft: Pick<Draft, "id" | "caller">,
  plans: ReadonlyArray<{
    readonly key: WorkKey;
    readonly consumedAt: number;
    readonly paths: ReadonlyArray<WorkPath>;
    readonly valueHashes: ReadonlyArray<Sha256>;
  }>,
  routes: WorkRoutes["Service"],
  at: number,
  onFact?: FactCollector,
): ActionReceipt["retirements"] {
  return plans.map((plan) => {
    const { fulfilled, retired, revision } = retireWork(
      db,
      plan.key,
      {
        consumedAt: plan.consumedAt,
        paths: plan.paths,
        valueHashes: plan.valueHashes,
        receiptId: draft.id,
      },
      draft.caller,
      routes,
      at,
    );
    if (retired.length) {
      const address = workAddress(plan.key);
      const deps: ReadonlyArray<FeedDep> = [feedDep.work(address)];
      fact(
        db,
        "work",
        null,
        { kind: "work", key: address, revision, deps, receipt: draft.id },
        at,
        onFact,
      );
    }
    return { work: plan.key, route: plan.key.route, paths: fulfilled.map((path) => [...path]) };
  });
}

const executeMark = (db: CoreDb, id: string) => {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, EXECUTE_NS), eq(kv.key, id)))
    .get();
  return row ? (JSON.parse(row.value) as { readonly ran: boolean }) : null;
};
const unsettled = (draft: Draft) =>
  draft.steps.some((step) => step.state === "running" || step.state === "unknown");
/** Keeps the mark while a step is unsettled (`ran` once the run returned); drops it after. */
function remark(db: CoreDb, draft: Draft, ran: boolean) {
  db.delete(kv)
    .where(and(eq(kv.ns, EXECUTE_NS), eq(kv.key, draft.id)))
    .returning({ key: kv.key })
    .all();
  if (unsettled(draft) || draft.state === "running")
    db.insert(kv)
      .values({ ns: EXECUTE_NS, key: draft.id, value: JSON.stringify({ ran }) })
      .returning({ key: kv.key })
      .all();
}

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message });
const maxHomeWriteSeq = (db: CoreDb) =>
  Number(
    db
      .select({ s: sql<number>`coalesce(max(${homeWrite.seq}), 0)` })
      .from(homeWrite)
      .get()?.s ?? 0,
  );
const hasAttemptWhere = (db: CoreDb, ...preds: Parameters<typeof and>) =>
  db
    .select({ id: opAttempt.id })
    .from(opAttempt)
    .where(
      and(
        ...preds,
        eq(opAttempt.state, "succeeded"),
        sql`length(${opAttempt.evidenceSha}) = 64 AND ${opAttempt.evidenceSha} NOT GLOB '*[^0-9a-f]*'`,
      ),
    )
    .get() !== undefined;
const hasExactSucceededOpAttempt = (db: CoreDb, commandId: string, stepId: string) =>
  typeof stepId === "string" &&
  stepId.trim().length > 0 &&
  hasAttemptWhere(db, eq(opAttempt.commandId, commandId), eq(opAttempt.id, stepId));
const homeWriteMatchesFileWork = (
  hw: Pick<typeof homeWrite.$inferSelect, "tier" | "publicHomeId" | "relPath">,
  work: WorkKey,
) => {
  if (work.binding !== "file") return false;
  const { home, path } = work.file;
  if (home === "user" || home === "firm") return hw.tier === home && hw.relPath === path;
  if (home.startsWith("project:"))
    return hw.tier === "project" && hw.publicHomeId === home.slice(8) && hw.relPath === path;
  return (
    home.startsWith("pod:") &&
    hw.relPath === `${productPathNames.podsDirectoryName}/${home.slice(4)}/${path}`
  );
};
const recordClaimedHomeWrite = (br: PersistedBoundRetirement, seq: number) => {
  const list = br.claimedHomeWrites ?? (br.claimedHomeWrites = []);
  if (!list.includes(seq)) list.push(seq);
};
function findValidHomeWrite(
  db: CoreDb,
  draft: Draft,
  work: WorkKey,
  exact: { readonly seq: number; readonly sha256: Sha256 | null },
) {
  if (work.binding !== "file" || exact.seq <= (draft.boundRetirement?.admittedHomeWriteSeq ?? 0))
    return null;
  const hw = db
    .select()
    .from(homeWrite)
    .where(
      and(
        eq(homeWrite.seq, exact.seq),
        eq(homeWrite.state, "applied"),
        isNull(homeWrite.undoOfSeq),
        isNull(homeWrite.undoneBySeq),
      ),
    )
    .get();
  if (!hw || hw.sha256 !== exact.sha256 || !homeWriteMatchesFileWork(hw, work)) return null;
  try {
    if (authorOf(JSON.parse(hw.byJson) as Caller) !== authorOf(draft.caller)) return null;
  } catch {
    return null;
  }
  const claimed = db
    .select({ id: command.id })
    .from(command)
    .where(
      and(
        ne(command.id, draft.id),
        sql`EXISTS (SELECT 1 FROM json_each(${command.receiptJson}, '$.boundRetirement.claimedHomeWrites') WHERE value = ${hw.seq})`,
      ),
    )
    .get();
  return claimed ? null : hw;
}
const verifyWriteEvidence = (
  db: CoreDb,
  draft: Draft,
  work: WorkKey,
  ev: WriteEvidence,
  extraStep?: string,
) =>
  ev.kind === "op-attempt"
    ? typeof ev.stepId === "string" &&
      ev.stepId.trim().length > 0 &&
      (ev.stepId === extraStep || hasExactSucceededOpAttempt(db, draft.id, ev.stepId))
    : findValidHomeWrite(db, draft, work, ev) !== null;
function retireConfirmedCells(
  db: CoreDb,
  draft: Draft,
  routes: WorkRoutes["Service"],
  at: number,
  onFact?: FactCollector,
  extraStep?: string,
): ActionReceipt["retirements"] {
  const br = draft.boundRetirement;
  if (!br || br.mode !== "tokens" || !br.confirmed.length) return [];
  const grouped = new Map<
    string,
    { key: WorkKey; consumedAt: number; paths: WorkPath[]; valueHashes: Sha256[] }
  >();
  for (const { cellIndex, evidence } of br.confirmed) {
    const cell = br.cells[cellIndex];
    const stepMismatch =
      cell?.stepId !== undefined &&
      (evidence.kind !== "op-attempt" || evidence.stepId !== cell.stepId);
    if (!cell || stepMismatch || !verifyWriteEvidence(db, draft, cell.work, evidence, extraStep))
      continue;
    if (evidence.kind === "home-write") recordClaimedHomeWrite(br, evidence.seq);
    const k = canonicalJson({ work: cell.work, consumedAt: cell.consumedAt });
    const g = grouped.get(k) ?? {
      key: cell.work,
      consumedAt: cell.consumedAt,
      paths: [],
      valueHashes: [],
    };
    grouped.set(k, g);
    if (!g.paths.some((p) => sameJson(p, cell.path))) {
      g.paths.push(cell.path);
      g.valueHashes.push(cell.valueHash);
    }
  }
  return grouped.size ? retireCells(db, draft, [...grouped.values()], routes, at, onFact) : [];
}

const queryVisibleReceipts = (
  db: CoreDb,
  query: {
    readonly id?: string;
    readonly document?: import("@pe/host-contracts/agent").DocumentKey;
  },
  caller: Caller,
): ActionReceipt[] =>
  db
    .select({ json: command.receiptJson })
    .from(command)
    .where(
      and(
        query.id === undefined ? undefined : eq(command.id, query.id),
        query.document === undefined
          ? undefined
          : sql`json_extract(${command.receiptJson}, '$.target.key') = ${query.document}`,
      ),
    )
    .orderBy(desc(command.firstSeq))
    .limit(500)
    .all()
    .map(({ json }) => parseDraft(json))
    .filter((d) => visible(caller, d.caller))
    .map(asReceipt);

/** Settles an unowned `execute` row: durably confirmed & evidenced cells still retire; others stay `unrecorded`. */
function strand(
  db: CoreDb,
  draft: Draft,
  routes: WorkRoutes["Service"],
  at: number,
  onFact?: FactCollector,
  extraEvidencedStepId?: string,
) {
  const mark = executeMark(db, draft.id);
  if (!mark || draft.state === "running") return;
  if (draft.state === "succeeded" && !mark.ran) {
    delete draft.result;
    Object.assign(draft, { state: "unknown", error: blocked.stranded, status: 503 });
  }
  const br = draft.boundRetirement;
  if (br?.mode === "tokens" && br.confirmed.length > 0 && !Array.isArray(draft.retirements)) {
    const retired = retireConfirmedCells(db, draft, routes, at, onFact, extraEvidencedStepId);
    if (Array.isArray(retired) && retired.length) draft.retirements = retired;
    else if (draft.retirements === "undecided" && !unsettled(draft)) draft.retirements = [];
  } else if (draft.state === "succeeded" || draft.retirements === "undecided") {
    draft.retirements = "unrecorded";
  }
  remark(db, draft, mark.ran);
}

/* ── The service ──────────────────────────────────────────────────────────────────────────── */

/** The route registry's Work rules, as each route's owner registers them (latest wins). */
export function makeWorkRoutes(): WorkRoutes["Service"] {
  const rules = new Map<string, Parameters<WorkRoutes["Service"]["register"]>[1]>();
  return WorkRoutes.of({
    check: (route, doc) => {
      if (route === SPACE_PROPOSALS_ROUTE)
        return new Refused({
          problem: "work.alternative-only",
          status: 409,
          message: "Stage spatial proposals on a design alternative revision.",
        });
      const problem = rules.get(route)?.check(doc);
      return problem
        ? new Refused({ problem: "work.invalid", message: problem, status: 422 })
        : null;
    },
    schemaVersion: (route) => rules.get(route)?.schemaVersion ?? 1,
    defaults: (route) => rules.get(route)?.defaults?.() ?? {},
    register: (route, entry) => {
      rules.set(route, entry);
      return () => {
        if (rules.get(route) === entry) rules.delete(route);
      };
    },
  });
}

export const makeJournal = () =>
  Effect.gen(function* () {
    const rawDb = yield* AuthorityDb;
    const journalScope = yield* Scope.Scope;
    const factClock = Option.getOrUndefined(yield* Effect.serviceOption(FactClock));
    const history = Option.getOrUndefined(yield* Effect.serviceOption(CheckpointHistory));
    const fleet = yield* RevitFleet;
    const blobs = yield* BlobStore;
    const contributions = yield* HostContributions;
    const workRoutes = yield* WorkRoutes;
    const verifier = yield* PrincipalVerifier;
    const book = makeRunBook();
    const changes = yield* PubSub.unbounded<string>();
    const live = yield* FiberMap.make<string>();
    const MAX_RECORDED_HISTORY = 4096;
    const recordedHistory = new Set<string>();
    /** Per-transaction committed fact collector; populated synchronously during `rawDb.tx` and flushed to `FactClock` only after commit (P-049). */
    let activeFacts: Array<{ readonly deps: ReadonlyArray<FeedDep>; readonly seq: number }> | null =
      null;
    const onFact: FactCollector = (deps, seq) => {
      activeFacts?.push({ deps, seq });
    };
    const db = {
      ...rawDb,
      tx: <A>(label: string, run: (tx: CoreDb) => Sync<A>) =>
        Effect.gen(function* () {
          const collected: Array<{ readonly deps: ReadonlyArray<FeedDep>; readonly seq: number }> =
            [];
          const result = yield* rawDb.tx(label, (tx) => {
            const prev = activeFacts;
            activeFacts = collected;
            try {
              return run(tx);
            } finally {
              activeFacts = prev;
            }
          });
          if (factClock && collected.length) {
            for (const entry of collected) {
              for (const dep of entry.deps) {
                yield* factClock.commit(dep, entry.seq);
              }
            }
          }
          return result;
        }),
    };
    /** `execute` rows whose run is live: they stay `running` however their steps settle. */
    const executing = new Set<string>();
    /** `execute` rows that concluded `unknown`, with what settling them later needs (this process). */
    const parked = new Map<string, Parked>();
    /** Live per-command bindId symbols for `defineWorkWrite` token verification (in-process only). */
    const liveBindIds = new Map<string, symbol>();
    /** Whether this process still owns an `execute` row's `Command`. */
    const owned = (id: string) => executing.has(id) || parked.has(id);

    const runners = new Map<string, StepContribution>(
      contributions.steps.map((step) => [step.kind, step]),
    );
    const recordAfterWrite = (id: string) =>
      Effect.gen(function* () {
        if (!history || recordedHistory.has(id)) return;
        const row = yield* db.read((tx) => load(tx, id)).pipe(Effect.orElseSucceed(() => null));
        if (!row) return;
        const { draft } = row;
        if (draft.state !== "succeeded" || draft.target.kind !== "document" || !hasWriteStep(draft))
          return;
        recordedHistory.add(id);
        if (recordedHistory.size > MAX_RECORDED_HISTORY) {
          const oldest = recordedHistory.values().next().value;
          if (oldest !== undefined) recordedHistory.delete(oldest);
        }
        // Never aborts the write it follows. A refusal is not swallowed: History persists it as the
        // document's `stopped` reason (served as the History list `problem`) and logs it there.
        yield* Effect.forkIn(
          history
            .record(draft.target.key, { kind: "write", receipt: draft.id })
            .pipe(Effect.ignore),
          journalScope,
          { startImmediately: true },
        );
      });

    const announce = (ids: ReadonlyArray<string>) =>
      Effect.forEach(
        ids,
        (id) => PubSub.publish(changes, id).pipe(Effect.andThen(recordAfterWrite(id))),
        { discard: true },
      );

    /** A 64-hex evidence ref the BlobStore actually holds, or null: never trust a bare hash. */
    const proven = (evidence: { readonly sha256: Sha256 } | null) =>
      !evidence || !/^[0-9a-f]{64}$/.test(evidence.sha256)
        ? Effect.succeed(null)
        : blobs.stat(evidence.sha256).pipe(
            Effect.map((found) => (Option.isSome(found) ? evidence.sha256 : null)),
            Effect.orElseSucceed(() => null),
          );

    /**
     * A contributed runner has no wire reply to keep, so its settled outcome itself becomes the
     * evidence blob: the same `BlobStore` proof the evidence triggers demand of a Revit step.
     */
    const witness = (requestId: string, outcome: AttemptOutcome) =>
      outcome.kind === "succeeded" ||
      outcome.kind === "failed" ||
      (outcome.kind === "cancelled" && !outcome.notDispatched)
        ? blobs
            .put(encoder.encode(canonicalJson({ requestId, outcome })), true)
            .pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null);

    /** Steps whose `dispatch` fiber has begun executing (avoids duplicate cancel from `send`'s re-read). */
    const startedDispatch = new Set<string>();
    const signalledInFlight = new Set<string>();
    const signal = (step: Pick<Step, "id" | "via">) =>
      step.via ? (runners.get(step.via)?.cancel(step.id) ?? Effect.void) : fleet.cancel(step.id);

    /** Settles one step from an outcome; returns whether the command has more steps to run. */
    function settle(
      tx: CoreDb,
      id: string,
      stepId: string,
      outcome: AttemptOutcome,
      sha: Sha256 | null,
      at: number,
      via: "live" | "recovery",
    ) {
      const row = load(tx, id);
      const step = row?.draft.steps.find((s) => s.id === stepId);
      if (!row || !step || (step.state !== "running" && step.state !== "unknown")) return false;
      const trusted = sha !== null;
      const unproven = { state: "unknown" as const, error: blocked.unproven, status: 503 };
      const evidenceFields = (
        o: Extract<AttemptOutcome, { kind: "succeeded" | "failed" | "cancelled" }>,
      ): Partial<Step> => ({
        ...(o.transport !== undefined ? { transport: o.transport } : {}),
        ...(o.touched !== undefined ? { touched: o.touched } : {}),
        ...(o.nativeEvidence !== undefined ? { nativeEvidence: o.nativeEvidence } : {}),
        ...(o.opReceipt !== undefined ? { opReceipt: o.opReceipt } : {}),
        ...(o.bridgeReply !== undefined ? { bridgeReply: o.bridgeReply } : {}),
      });
      const next: Partial<Step> =
        outcome.kind === "succeeded"
          ? trusted
            ? { state: "succeeded", result: outcome.result ?? null, ...evidenceFields(outcome) }
            : unproven
          : outcome.kind === "failed"
            ? trusted
              ? {
                  state: "failed",
                  error: outcome.message,
                  status: outcome.status,
                  ...(outcome.payload !== undefined && { evidence: { result: outcome.payload } }),
                  ...evidenceFields(outcome),
                }
              : unproven
            : outcome.kind === "cancelled"
              ? trusted
                ? {
                    state: "cancelled",
                    error: "Cancelled in Revit",
                    status: CANCELLED,
                    ...evidenceFields(outcome),
                  }
                : via === "live" && outcome.notDispatched
                  ? {
                      state: "cancelled",
                      error: "Cancelled before it was sent.",
                      status: CANCELLED,
                      notDispatched: true,
                    }
                  : unproven
              : // A recovery read's `dispatched` describes the `GET /op/:id`, never the write: only
                // Revit's explicit not-admitted answer (`refused`) settles a stamped step unsent.
                outcome.kind === "refused" || (via === "live" && !outcome.dispatched)
                ? row.draft.cancellationRequested
                  ? {
                      state: "cancelled",
                      error: "Cancelled before it was sent.",
                      status: CANCELLED,
                      notDispatched: true,
                    }
                  : { state: "failed", error: outcome.message, status: 409, notDispatched: true }
                : { ...unproven, error: outcome.message };
      // A recovery read that still cannot say leaves the step open for the next read.
      if (via === "recovery" && next.state === "unknown") return false;
      Object.assign(step, next);
      if (next.state !== "succeeded") blockPending(row.draft, blocked.failed);
      if (via === "recovery") blockPending(row.draft, blocked.restart);
      // A live `execute` run concludes its own command (`finish`); a stranded one is `strand`ed.
      const state = decide(row.draft, executing.has(id));
      if (!owned(id))
        strand(
          tx,
          row.draft,
          workRoutes,
          at,
          onFact,
          next.state === "succeeded" && sha && trusted ? stepId : undefined,
        );
      save(tx, row, at, sha && trusted ? { step: stepId, sha } : undefined, onFact);
      return state === "running";
    }

    /** One stamped step, ready for the wire. */
    interface Begun {
      readonly step: Step;
      readonly reviewed?: DocumentMark;
      readonly reviewedSince?: number;
      readonly intentSha: Sha256;
      readonly act: DocumentActTarget | null;
      /** Derived command provenance forwarded on `/op` (`null` suppresses `via`). */
      readonly commandVia: string | null;
      readonly route: StepRoute;
    }
    const send = (id: string, begun: Begun) =>
      Effect.gen(function* () {
        const { step, route } = begun;
        const dispatch: Effect.Effect<Dispatched> =
          "runner" in route
            ? route.runner
                .dispatch({ requestId: step.id, key: step.key, input: step.input })
                .pipe(
                  Effect.flatMap((outcome) =>
                    witness(step.id, outcome).pipe(
                      Effect.map((evidence) => ({ outcome, ranOn: null, evidence })),
                    ),
                  ),
                )
            : fleet.dispatch({
                requestId: step.id,
                intentSha: begun.intentSha,
                sessionId: route.session,
                key: step.key,
                body: step.input,
                target: begun.act,
                reviewed: begun.reviewed,
                ...(begun.reviewedSince !== undefined && { reviewedSince: begun.reviewedSince }),
                via: begun.commandVia,
              });
        const fiber = yield* Effect.forkChild(
          Effect.sync(() => {
            startedDispatch.add(step.id);
          }).pipe(Effect.andThen(dispatch)),
        );
        // Let the send register before re-reading the flag: a cancel that committed between the
        // stamp and the send is re-signalled here, so it can never fall into the gap.
        yield* Effect.yieldNow;
        const flagged = yield* db.read((tx) => load(tx, id)?.draft.cancellationRequested === true);
        if (flagged && !signalledInFlight.has(step.id)) yield* signal(step);
        return yield* Fiber.join(fiber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              startedDispatch.delete(step.id);
              signalledInFlight.delete(step.id);
            }),
          ),
        );
      });

    /* ── `execute`: a typed `Command` whose run adds its steps as it goes ─────────────────── */

    const wait = (id: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          for (;;) {
            const row = yield* db.read((tx) => load(tx, id)).pipe(Effect.mapError(storage));
            if (!row) return yield* notFound(id);
            if (row.draft.state !== "running") return asReceipt(row.draft);
            while ((yield* PubSub.take(subscription)) !== id);
          }
        }),
      );

    /** What the command is told: the Fleet's answer, unless the journal could not trust it. */
    const told = (answer: Dispatched, step: Step | undefined): Dispatched =>
      step?.state === "unknown" && answer.outcome.kind !== "unknown"
        ? {
            outcome: { kind: "unknown", dispatched: true, message: step.error ?? blocked.unproven },
            ranOn: null,
            evidence: null,
          }
        : answer;

    /** Settles one step from an answer in its own transaction and says what the command sees. */
    const settleStep = (
      id: string,
      stepId: string,
      answer: Dispatched,
      sha: Sha256 | null,
      via: "live" | "recovery",
    ) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const step = yield* db
          .tx("journal.step-settle", (tx) => {
            settle(tx, id, stepId, answer.outcome, sha, at, via);
            return load(tx, id)?.draft.steps.find((s) => s.id === stepId);
          })
          .pipe(Effect.mapError(storage));
        yield* announce([id]);
        return told(answer, step);
      });

    /**
     * One `execute` step. In one transaction: run admission, the cancel flag and the route are
     * read, and the attempt row is written, stamped (ADR 0050: the stamp commits before the wire
     * send) or, when it cannot be sent, recorded as blocked. A blocked step stays on the receipt,
     * so a run that swallows the refusal still cannot conclude `succeeded` or retire its cells.
     */
    const runStep = (
      id: string,
      spec: {
        readonly key: string;
        readonly input: unknown;
        readonly requestId: string | undefined;
        /** Who sends it, or why nothing on this host can. */
        readonly route: StepRoute | Refused;
        readonly via?: string;
        /** Derived command provenance for native Revit dispatches (`undefined` stamps `draft.key`). */
        readonly commandVia?: string | null;
        readonly act: DocumentActTarget | null;
      },
    ) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const begun = yield* db
          .tx("journal.step-add", (tx): Begun | Refused => {
            const row = load(tx, id);
            if (!row || row.draft.state !== "running" || !executing.has(id))
              return new Refused({
                problem: "action.settled",
                message: `Action ${id} is no longer running; it takes no more steps`,
                status: 409,
              });
            const sealed = spec.act
              ? row.draft.consumes.find((item) => item.kind === "document-mark")?.probe
              : undefined;
            const chain = sealed && chainedReview(tx, id, row.draft.steps, sealed);
            const stepId = spec.requestId ?? crypto.randomUUID();
            if (row.draft.steps.some((s) => s.id === stepId))
              return new Refused({
                problem: "step.duplicate",
                message: `Step ${stepId} was already sent; a step is never sent twice`,
                status: 409,
              });
            const { route } = spec;
            // The run book first: it names a Stop (`run.stopped`) even before `cancelRun` flags the row.
            const stopped =
              book.refusal(row.draft.caller, "continue") ??
              (row.draft.cancellationRequested
                ? new Refused({
                    problem: "action.cancelled",
                    message: "Cancelled before this step was sent.",
                    status: CANCELLED,
                  })
                : null);
            const refusal = stopped ?? (route instanceof Refused ? route : null);
            const step: Step = {
              id: stepId,
              key: spec.key,
              kind: "native",
              ...(spec.via !== undefined && { via: spec.via }),
              ...(!(route instanceof Refused) && "session" in route && { session: route.session }),
              input: spec.input ?? null,
              ...(refusal
                ? {
                    state: stopped ? "cancelled" : "failed",
                    error: refusal.message,
                    status: stopped ? CANCELLED : refusal.status,
                    notDispatched: true,
                  }
                : { state: "running", dispatchedAt: iso(at) }),
            };
            tx.insert(opAttempt)
              .values({
                commandId: id,
                id: stepId,
                ord: row.draft.steps.length,
                kind: "native",
                opKey: spec.key,
                incarnation: db.incarnation,
                openFence: spec.act ? JSON.stringify(spec.act.fence) : null,
                state: attemptState(step),
                dispatchedMs: refusal ? null : at,
                evidenceSha: null,
              })
              .returning({ id: opAttempt.id })
              .all();
            row.draft.steps.push(step);
            save(tx, row, at, undefined, onFact);
            if (refusal) return refusal;
            const commandVia = spec.commandVia === undefined ? row.draft.key : spec.commandVia;
            const stepIntentSha =
              commandVia === row.draft.key
                ? (row.intentSha as Sha256)
                : sha256Hex(canonicalJson({ intentSha: row.intentSha, via: commandVia }));
            return route instanceof Refused
              ? route
              : {
                  step: { ...step },
                  intentSha: stepIntentSha,
                  act: spec.act,
                  commandVia,
                  route,
                  reviewed: chain?.reviewed,
                  ...(chain?.since !== undefined && { reviewedSince: chain.since }),
                };
          })
          .pipe(Effect.mapError(storage));
        yield* announce([id]);
        if (begun instanceof Refused) return yield* begun;
        const answer = yield* send(id, begun).pipe(Effect.mapError(storage));
        const settled = yield* settleStep(
          id,
          begun.step.id,
          answer,
          yield* proven(answer.evidence),
          "live",
        );
        return { ...settled, stepId: begun.step.id };
      });

    const unavailable = (kind: string) =>
      new Refused({
        problem: "step.unavailable",
        message: `This host has no runner for ${kind} steps`,
        status: 422,
      });

    const appendConfirmed = (
      tx: CoreDb,
      draft: Draft,
      bindId: symbol | undefined,
      entries: ReadonlyArray<ConfirmedToken>,
      strict: boolean,
    ): Refused | null => {
      const br = draft.boundRetirement;
      if (!br || br.mode !== "tokens" || !bindId)
        return strict
          ? refuse("retirement.invalid-token", "Command has no bound token authority")
          : null;
      for (const { token, evidence } of entries) {
        const rec = readConfirmationToken(token, bindId);
        if (!rec) {
          if (strict)
            return refuse("retirement.invalid-token", "Invalid or foreign confirmation token");
          continue;
        }
        const badStep =
          rec.stepId !== undefined &&
          (evidence.kind !== "op-attempt" || evidence.stepId !== rec.stepId);
        if (badStep || !verifyWriteEvidence(tx, draft, rec.work, evidence)) {
          if (strict) return refuse("retirement.unproven", "Write evidence could not be verified");
          continue;
        }
        if (!br.confirmed.some((c) => c.cellIndex === rec.index))
          br.confirmed.push({ cellIndex: rec.index, evidence });
        if (evidence.kind === "home-write") recordClaimedHomeWrite(br, evidence.seq);
      }
      return null;
    };

    const stepRunner = (id: string): StepRunner => ({
      native: (step) =>
        runStep(id, {
          key: step.key,
          input: step.body,
          requestId: step.requestId,
          route: step.sessionId
            ? { session: step.sessionId }
            : new Refused({
                problem: "target.no-session",
                message: "A Revit step needs a session id",
                status: 422,
              }),
          commandVia: step.via,
          act: step.target,
        }),
      contributed: (step) => {
        const runner = runners.get(step.kind);
        return runStep(id, {
          key: step.key,
          input: step.input,
          requestId: step.requestId,
          route: runner ? { runner } : unavailable(step.kind),
          via: step.kind,
          act: null,
        });
      },
      confirm: (entries) =>
        Effect.gen(function* () {
          if (!entries.length) return;
          const at = yield* Clock.currentTimeMillis;
          const err = yield* db
            .tx("journal.confirm", (tx) => {
              const row = load(tx, id);
              if (!row) return refuse("action.unknown", `Action ${id} not found`, 404);
              const bad = appendConfirmed(tx, row.draft, liveBindIds.get(id), entries, true);
              if (bad) return bad;
              save(tx, row, at, undefined, onFact);
              return null;
            })
            .pipe(Effect.mapError(storage));
          if (err) return yield* err;
        }),
    });

    /** Recovery reads for one command's own steps: `opState` only, never a second send. */
    const stepRecovery = (id: string): StepRecovery => {
      const reread = (
        requestId: string,
        read: Effect.Effect<{ readonly answer: Dispatched; readonly sha: Sha256 | null }>,
      ) =>
        Effect.gen(function* () {
          const known = yield* db
            .read((tx) => load(tx, id)?.draft.steps.some((s) => s.id === requestId) === true)
            .pipe(Effect.mapError(storage));
          if (!known)
            return yield* new Refused({
              problem: "step.not-found",
              message: `Action ${id} sent no step ${requestId}`,
              status: 404,
            });
          const { answer, sha } = yield* read;
          return yield* settleStep(id, requestId, answer, sha, "recovery");
        });
      return {
        opState: (sessionId, requestId) =>
          reread(
            requestId,
            fleet
              .opState(sessionId, requestId)
              .pipe(
                Effect.flatMap((answer) =>
                  proven(answer.evidence).pipe(Effect.map((sha) => ({ answer, sha }))),
                ),
              ),
          ),
        contributedOpState: (kind, requestId) => {
          const runner = runners.get(kind);
          if (!runner) return Effect.fail(unavailable(kind));
          return reread(
            requestId,
            runner.opState(requestId).pipe(
              Effect.flatMap((outcome) =>
                witness(requestId, outcome).pipe(
                  Effect.flatMap((evidence) =>
                    proven(evidence).pipe(
                      Effect.map((sha) => ({
                        answer: { outcome, ranOn: null, evidence } satisfies Dispatched,
                        sha,
                      })),
                    ),
                  ),
                ),
              ),
            ),
          );
        },
      };
    };

    /** A run's failure as the receipt tells it: its `Refused`, or an honest defect. */
    const failureOf = (cause: Cause.Cause<Refused>) => {
      const error = Cause.squash(cause);
      return error instanceof Refused
        ? error
        : new Refused({
            problem: "command.defect",
            message: `The command failed unexpectedly: ${String(error)}`,
            status: 500,
          });
    };

    /**
     * What settling an `execute` row needs: its run's (or recovery's) answer, whether the run
     * returned at all (`ran`), and its `recover`.
     */
    interface Parked {
      readonly exit: Exit.Exit<CommandRunResult, Refused>;
      readonly ran: boolean;
      readonly recover: Effect.Effect<CommandRunResult, Refused> | null;
    }
    /**
     * Concludes an `execute` row from its steps (the truth) and its run's answer, in one
     * transaction with the retirement, and parks an `unknown` outcome for `reconcile`. A run
     * that failed after a step landed is `incomplete`. Retirement requires a bound token and
     * verified write evidence for each cell. `retireWork` keeps cells edited after `consumedAt`.
     */
    const finish = (id: string, park: Parked) =>
      Effect.gen(function* () {
        const { exit, ran } = park;
        const at = yield* Clock.currentTimeMillis;
        yield* db
          .tx("journal.execute-settle", (tx) => {
            // Ownership passes from the run to the parked recovery inside this transaction, so no
            // `reconcile` ever sees this row unowned (and strands it) in between.
            executing.delete(id);
            parked.delete(id);
            const row = load(tx, id);
            if (!row || (row.draft.state !== "running" && row.draft.state !== "unknown"))
              return null;
            const { draft } = row;
            decide(draft);
            if (Exit.isFailure(exit) && draft.state === "succeeded") {
              const failure = failureOf(exit.cause);
              const cancelled = draft.cancellationRequested === true;
              // Every step here succeeded, so any step means a write landed.
              const landed = draft.steps.length > 0;
              delete draft.result;
              Object.assign(draft, {
                state: landed ? "incomplete" : cancelled ? "cancelled" : "failed",
                error: failure.message,
                status: cancelled ? CANCELLED : failure.status,
                ...(landed ? { result: null } : { notDispatched: true }),
              });
              if (draft.retirements === "undecided") draft.retirements = [];
            }
            const answer = Exit.isSuccess(exit) ? exit.value : undefined;
            const br = draft.boundRetirement;
            if (answer?.confirmedTokens?.length)
              appendConfirmed(tx, draft, liveBindIds.get(id), answer.confirmedTokens, false);
            if (draft.state === "succeeded") {
              if (answer?.result !== undefined) draft.result = answer.result;
              if (br?.mode === "tokens") {
                const retired = retireConfirmedCells(tx, draft, workRoutes, at, onFact);
                draft.retirements =
                  Array.isArray(retired) && retired.length
                    ? retired
                    : br.cells.length
                      ? []
                      : "none";
              } else {
                draft.retirements = "none";
              }
            } else if (
              br?.mode === "tokens" &&
              br.confirmed.length > 0 &&
              (draft.state === "incomplete" ||
                draft.state === "cancelled" ||
                draft.state === "failed")
            ) {
              // ADR 0050 exception (Shape E-B addendum): multi-leaf batches retire only leaves backed
              // by BOTH a genuine ConfirmationToken and verified AuthorityDb evidence (`op_attempt` or
              // `home_write`) with untouched valueHash; unconfirmed leaves stay staged.
              const retired = retireConfirmedCells(tx, draft, workRoutes, at, onFact);
              if (Array.isArray(retired) && retired.length) draft.retirements = retired;
            }
            remark(tx, draft, ran);
            save(tx, row, at, undefined, onFact);
            if (draft.state === "unknown") parked.set(id, park);
            else liveBindIds.delete(id);
          })
          .pipe(Effect.mapError(storage));
        yield* announce([id]);
      });

    const uncertain = (id: string) =>
      db
        .read((tx) => load(tx, id)?.draft.steps.some((step) => step.state === "unknown") === true)
        .pipe(Effect.orElseSucceed(() => false));

    /**
     * A parked row's later settling: its own `recover`, or one `opState` read per open step. The
     * caller marks it `executing` first: the recovery owns the row as its run did, so its reads
     * settle steps and only `finish` concludes it.
     */
    const resume = (id: string, park: Parked) =>
      Effect.gen(function* () {
        if (park.recover) {
          const recovered = yield* Effect.exit(park.recover);
          return yield* finish(
            id,
            Exit.isSuccess(recovered) ? { ...park, exit: recovered, ran: true } : park,
          );
        }
        const open = yield* db
          .read((tx) => load(tx, id)?.draft.steps.filter((step) => step.state === "unknown") ?? [])
          .pipe(Effect.mapError(storage));
        const recovery = stepRecovery(id);
        yield* Effect.forEach(
          open,
          (step) =>
            Effect.ignore(
              step.via
                ? recovery.contributedOpState(step.via, step.id)
                : recovery.opState(step.session ?? "", step.id),
            ),
          { discard: true },
        );
        return yield* finish(id, park);
      }).pipe(
        Effect.ensuring(Effect.sync(() => executing.delete(id))),
        Effect.catchCause((cause) =>
          Effect.logError(`journal: command ${id} recovery stopped`, cause),
        ),
      );

    const interrupted = new Refused({
      problem: "command.interrupted",
      message: "The command's run was interrupted before it finished.",
      status: 503,
    });

    /**
     * The journal-owned run: `run`, then `recover` when a step is left uncertain, then `finish`.
     * Only `run` and `recover` are interruptible: an interrupted run (its own `Effect.interrupt`,
     * or host shutdown) still settles its row from its steps, never left `running` unowned.
     */
    const execution = (
      id: string,
      run: Effect.Effect<CommandRunResult, Refused>,
      recover: Effect.Effect<CommandRunResult, Refused> | null,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let exit = yield* Effect.exit(restore(run));
          const ran = !(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          if (!ran) exit = Exit.fail(interrupted);
          else if (recover && (yield* uncertain(id))) {
            // A recovery that answers replaces the run's answer; one that fails leaves the steps to speak.
            const recovered = yield* Effect.exit(restore(recover));
            if (Exit.isSuccess(recovered)) exit = recovered;
          }
          yield* finish(id, { exit, ran, recover });
        }),
      ).pipe(
        // A run that parked its row has handed it on (`finish`); a recovery may own it by now.
        Effect.ensuring(Effect.sync(() => parked.has(id) || executing.delete(id))),
        Effect.catchCause((cause) => Effect.logError(`journal: command ${id} run stopped`, cause)),
      );

    const execute: ActionJournal["Service"]["execute"] = (cmd, input, by, options) =>
      Effect.gen(function* () {
        const { caller } = by;
        const id = options?.id ?? crypto.randomUUID();
        const intentSha =
          options?.intentSha ??
          sha256Hex(
            canonicalJson({
              key: cmd.key,
              ...(options?.target !== undefined ? { target: options.target } : {}),
              ...(options?.previewRef !== undefined ? { previewRef: options.previewRef } : {}),
              input,
            }),
          );
        const answer = (receipt: ActionReceipt) =>
          options?.wait === false ? Effect.succeed(receipt) : wait(id);
        // Replay first: an id already admitted answers from its row and never binds again.
        const prior = yield* db
          .read((tx) => replayOf(tx, id, intentSha, caller))
          .pipe(Effect.mapError(storage));
        if (prior?.kind === "refused") return yield* prior.refused;
        if (prior) return yield* answer(asReceipt(prior.draft));
        const fence = yield* db.fence.pipe(Effect.mapError(storage));
        if (!fence.open)
          return yield* new Refused({
            problem: "journal.discarded",
            message: fence.reason,
            status: 409,
          });
        const resendRefusal = checkResendTimestamp(
          id,
          options,
          yield* Clock.currentTimeMillis,
          fence.discardedAt,
        );
        if (resendRefusal) return yield* resendRefusal;

        const bound = yield* cmd
          .bind(input, {
            by,
            requestId: by.requestId,
            admissionId: id,
            ...(options?.target !== undefined ? { target: options.target } : {}),
            ...(options?.previewRef !== undefined ? { previewRef: options.previewRef } : {}),
            incarnation: db.incarnation,
            readReceipts: (query) =>
              db.read((tx) => queryVisibleReceipts(tx, query, caller)).pipe(Effect.orDie),
          })
          .pipe(Effect.provideService(RequestIdentity, by));

        const at = yield* Clock.currentTimeMillis;
        const agent = agentOf(caller);
        const runRef = agent?.run ? runKey(agent.run) : null;
        const authority = readBoundAuthority(bound);
        const previewRef = bound.previewRef ?? options?.previewRef;
        const claims: Claim[] = [...bound.claims];
        if (
          bound.previewRef &&
          !claims.some((c) => c.kind === "receipt" && c.id === bound.previewRef)
        ) {
          claims.push({ kind: "receipt", id: bound.previewRef });
        }
        const draft: Draft = {
          id,
          key: cmd.key,
          caller,
          target: bound.target ?? options?.target ?? { kind: "host" },
          input:
            input !== null && typeof input === "object" && !Array.isArray(input)
              ? (input as Record<string, unknown>)
              : { value: input },
          startedAt: iso(at),
          effects: bound.footprint,
          consumes: bound.consumes,
          claims,
          // The prepared value lives in this process only: it is the run's, never a receipt field.
          prepared: { state: "unprepared" },
          recovery: [],
          retirements: (authority?.cells.length ?? 0) > 0 ? "undecided" : "none",
          ...(previewRef !== undefined ? { previewRef } : {}),
          state: "running",
          steps: [],
        };
        // Admission and the fork share one uninterruptible region: an admitted row always has its run.
        const admitted = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const result = yield* db
              .tx("journal.execute", (tx) => {
                const replay = replayOf(tx, id, intentSha, caller);
                if (replay) return replay;
                // Run admission, claims and the single-use receipt burn: one transaction, no await.
                const refused = book.refusal(caller, "admit") ?? claimConflict(tx, draft.claims);
                if (refused) return { kind: "refused" as const, refused };
                if (authority) {
                  draft.boundRetirement = {
                    mode: "tokens",
                    admittedHomeWriteSeq: maxHomeWriteSeq(tx),
                    cells: authority.cells.map(({ bindId: _, index: __, ...cell }) => cell),
                    confirmed: [],
                  };
                  liveBindIds.set(id, authority.bindId);
                }
                record(tx, draft, intentSha, runRef, at, onFact);
                remark(tx, draft, false);
                executing.add(id);
                return { kind: "admitted" as const };
              })
              .pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    executing.delete(id);
                    liveBindIds.delete(id);
                  }),
                ),
                Effect.mapError(storage),
              );
            if (result.kind !== "admitted") return result;
            const { run, recover } = cmd;
            yield* FiberMap.run(
              live,
              id,
              execution(
                id,
                Effect.suspend(() => run(bound.prepared, stepRunner(id))),
                recover ? Effect.suspend(() => recover(bound.prepared, stepRecovery(id))) : null,
              ),
            );
            return result;
          }),
        );
        if (admitted.kind === "refused") return yield* admitted.refused;
        yield* announce([id]);
        return yield* answer(
          admitted.kind === "replay" ? asReceipt(admitted.draft) : asReceipt(draft),
        );
      });

    const cancelRun = (run: { readonly thread: string; readonly turn: string }) =>
      Effect.gen(function* () {
        const family = book.family(run);
        // Kick off non-blocking Revit cancel signals for already-dispatched steps so Stop reaches
        // Revit even if another writer holds SQLite, WITHOUT awaiting Revit before committing the
        // durable `cancellationRequested` flag (P-024, P-072).
        const preSignalled = yield* db.read((tx) =>
          tx
            .select({ id: command.id })
            .from(command)
            .where(eq(command.state, "running"))
            .all()
            .flatMap(({ id }) => {
              const row = load(tx, id);
              if (!row) return [];
              const agent = agentOf(row.draft.caller);
              const lineage = [agent?.run, agent?.root].flatMap((ref) =>
                ref ? [runKey(ref)] : [],
              );
              if (!lineage.some((key) => family.has(key))) return [];
              return row.draft.steps
                .filter((s) => s.state === "running" && s.dispatchedAt !== undefined)
                .map((s) => ({ id: s.id, via: s.via }));
            }),
        );
        const signalledIds = new Set<string>();
        const preFibers: Array<Fiber.Fiber<void>> = [];
        for (const target of preSignalled) {
          signalledIds.add(target.id);
          if (startedDispatch.has(target.id)) signalledInFlight.add(target.id);
          preFibers.push(yield* Effect.forkChild(signal(target)));
        }
        const at = yield* Clock.currentTimeMillis;
        const hits = yield* db.tx("journal.cancel-run", (tx) =>
          tx
            .select({ id: command.id })
            .from(command)
            .where(eq(command.state, "running"))
            .all()
            .flatMap(({ id }) => {
              const row = load(tx, id)!;
              const agent = agentOf(row.draft.caller);
              const lineage = [agent?.run, agent?.root].flatMap((ref) =>
                ref ? [runKey(ref)] : [],
              );
              return lineage.some((key) => family.has(key))
                ? [
                    requestCancel(
                      tx,
                      row,
                      at,
                      "Stopped: the turn or an ancestor turn was stopped.",
                      executing.has(id),
                      onFact,
                    ),
                  ]
                : [];
            }),
        );
        const remaining = hits
          .flatMap((hit) => hit.inFlight)
          .filter((target) => !signalledIds.has(target.id));
        if (remaining.length > 0) {
          for (const target of remaining) {
            if (startedDispatch.has(target.id)) signalledInFlight.add(target.id);
          }
          yield* Effect.forEach(remaining, signal, { concurrency: "unbounded", discard: true });
        }
        if (preFibers.length > 0) {
          yield* Effect.forEach(preFibers, Fiber.join, { concurrency: "unbounded", discard: true });
        }
        yield* announce(hits.map((hit) => hit.receipt.id));
        return hits.length;
      }).pipe(Effect.orDie);

    const reconcile = (sessionId?: string) =>
      Effect.gen(function* () {
        // `execute` rows this process parked `unknown`: their own `recover` settles them.
        for (const [id, park] of [...parked]) {
          if (executing.has(id)) continue; // another recovery of this row is in flight
          executing.add(id);
          yield* resume(id, park);
        }
        const open = yield* db.read((tx) =>
          tx
            .select({ commandId: opAttempt.commandId, id: opAttempt.id, state: opAttempt.state })
            .from(opAttempt)
            .innerJoin(command, eq(command.id, opAttempt.commandId))
            .where(
              and(
                inArray(command.state, ["running", "unknown"]),
                inArray(opAttempt.state, ["pending", "dispatched", "open"]),
              ),
            )
            .orderBy(opAttempt.commandId, opAttempt.ord)
            .all(),
        );
        for (const attempt of open) {
          // A live runner owns its pending and dispatched steps; an `open` step it already left.
          // A live or parked `execute` row is its run's (or its parked recovery's) to settle.
          if (attempt.state !== "open" && FiberMap.hasUnsafe(live, attempt.commandId)) continue;
          if (owned(attempt.commandId)) continue;
          const at = yield* Clock.currentTimeMillis;
          if (attempt.state === "pending") {
            yield* db.tx("journal.recover-unsent", (tx) => {
              const row = load(tx, attempt.commandId);
              if (!row || row.draft.state !== "running") return;
              blockPending(row.draft, blocked.restart);
              decide(row.draft);
              strand(tx, row.draft, workRoutes, at, onFact);
              save(tx, row, at, undefined, onFact);
            });
            continue;
          }
          const row = yield* db.read((tx) => load(tx, attempt.commandId));
          const step = row?.draft.steps.find((s) => s.id === attempt.id);
          if (!row || !step) continue;
          const session = step.session ?? sessionOf(row.draft.target);
          const runner = step.via ? runners.get(step.via) : undefined;
          let answer: { readonly outcome: AttemptOutcome; readonly sha: Sha256 | null };
          if (step.via) {
            if (!runner) continue;
            // The contributed runner's one recovery read; the step is never re-dispatched.
            const outcome = yield* runner.opState(step.id);
            answer = { outcome, sha: yield* proven(yield* witness(step.id, outcome)) };
          } else {
            if (!session || (sessionId !== undefined && session !== sessionId)) continue;
            // The one recovery read: ask Revit about the id; the body is never re-sent.
            const state = yield* fleet.opState(session, step.id);
            answer = { outcome: state.outcome, sha: yield* proven(state.evidence) };
          }
          const settledAt = yield* Clock.currentTimeMillis;
          yield* db.tx("journal.recover-settle", (tx) =>
            settle(
              tx,
              attempt.commandId,
              attempt.id,
              answer.outcome,
              answer.sha,
              settledAt,
              "recovery",
            ),
          );
          yield* announce([attempt.commandId]);
        }
        // A stranded `execute` row with no step left to read: its run died between steps.
        const stranded = yield* db.read((tx) =>
          tx
            .select({ id: command.id })
            .from(command)
            .innerJoin(kv, and(eq(kv.ns, EXECUTE_NS), eq(kv.key, command.id)))
            .where(eq(command.state, "running"))
            .all(),
        );
        for (const { id } of stranded) {
          if (owned(id) || FiberMap.hasUnsafe(live, id)) continue;
          const at = yield* Clock.currentTimeMillis;
          yield* db.tx("journal.recover-stranded", (tx) => {
            const row = load(tx, id);
            if (!row || row.draft.state !== "running") return;
            decide(row.draft);
            strand(tx, row.draft, workRoutes, at, onFact);
            save(tx, row, at, undefined, onFact);
          });
          yield* announce([id]);
        }
      }).pipe(Effect.orDie);

    const journal = ActionJournal.of({
      execute,
      recover: (id, intentSha, caller, options) =>
        Effect.gen(function* () {
          const stored = yield* db
            .read((tx) =>
              tx
                .select({ intentSha: command.intentSha, json: command.receiptJson })
                .from(command)
                .where(eq(command.id, id))
                .get(),
            )
            .pipe(Effect.mapError(storage));
          if (!stored) {
            const fence = yield* db.fence.pipe(Effect.mapError(storage));
            if (!fence.open)
              return yield* new Refused({
                problem: "journal.discarded",
                message: fence.reason,
                status: 409,
              });
            const bad = checkResendTimestamp(
              id,
              options,
              yield* Clock.currentTimeMillis,
              fence.discardedAt,
            );
            return bad ? yield* bad : null;
          }
          const draft = parseDraft(stored.json);
          if (authorOf(draft.caller) !== authorOf(caller))
            return yield* foreignCallerRefusal(id, caller, draft.caller);
          const receipt = asReceipt(draft);
          const matched =
            stored.intentSha === intentSha ||
            (isLegacyAdmissionHash(stored.intentSha, draft) &&
              options?.matchesLegacy?.(receipt) === true);
          return matched ? receipt : yield* reusedRefusal(id);
        }),
      wait,

      read: (query) =>
        Effect.gen(function* () {
          const { caller } = yield* RequestIdentity;
          return yield* db.read((tx) => queryVisibleReceipts(tx, query, caller)).pipe(Effect.orDie);
        }),

      cancel: (id, by) =>
        Effect.gen(function* () {
          const { caller } = by;
          const at = yield* Clock.currentTimeMillis;
          const hit = yield* db
            .tx("journal.cancel", (tx) => {
              const row = load(tx, id);
              if (!row || !visible(caller, row.draft.caller)) return null;
              if (row.draft.state !== "running")
                return { receipt: row.draft, inFlight: [], queued: 0 };
              return requestCancel(
                tx,
                row,
                at,
                "Cancelled before this step was sent.",
                executing.has(id),
                onFact,
              );
            })
            .pipe(Effect.mapError(storage));
          if (!hit) return yield* notFound(id);
          // Straight to Revit: `RevitFleet.cancel` bypasses the session's serial slot.
          yield* Effect.forEach(hit.inFlight, signal, { concurrency: "unbounded", discard: true });
          yield* announce([id]);
          return {
            receipt: asReceipt(hit.receipt),
            // A live `execute` run is reached too: its next step is refused before it is sent.
            signalled: hit.inFlight.length + hit.queued > 0 || executing.has(id),
          };
        }),

      cancelRun,
      reconcile,
    });

    const registry = RunRegistry.of({
      open: (run, ancestors, stopRequested) =>
        Effect.suspend(() => {
          book.open(run, ancestors, stopRequested);
          return stopRequested ? Effect.asVoid(cancelRun(run)) : Effect.void;
        }),
      apply: (event) =>
        Effect.suspend(() => {
          // The book flips first and synchronously: any admission after this line is refused.
          if (event.type === "stop-requested") book.stop(event);
          else book.end(event, event.reason);
          const ends = event.type === "stop-requested" || event.reason !== "completed";
          return ends ? Effect.asVoid(cancelRun(event)) : Effect.void;
        }),
      assertRunAdmission: (caller) =>
        Effect.suspend(() => {
          const refusal = book.refusal(caller, "admit");
          return refusal ? Effect.fail(refusal) : Effect.void;
        }),
    });

    // Selection and commit consult every consuming receipt, including other writers and older
    // running actions outside the 500-row activity window. Only Timeline facts leave core.
    const consuming = (tx: CoreDb) =>
      tx
        .select({ json: command.receiptJson })
        .from(command)
        .where(sql`json_array_length(${command.receiptJson}, '$.consumes') > 0`)
        .orderBy(command.firstSeq)
        .all()
        .map(({ json }) => asReceipt(parseDraft(json)));
    const workRead = WorkRead.of({
      timeline: (keys, author, home) =>
        db
          .read((tx) =>
            projectWorks(
              keys.map((key) => {
                const stored = readWork(tx, key, workRoutes);
                return { key, ...stored, edits: workHistory(tx, stored) };
              }),
              keys.length ? consuming(tx) : [],
              author,
              home,
            ),
          )
          .pipe(Effect.mapError(storage)),
      get: (key) =>
        Effect.gen(function* () {
          // The dep is recorded before the read, so a write racing it moves the reader's seq.
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          const stored = yield* db
            .read((tx) => readWork(tx, key, workRoutes))
            .pipe(Effect.mapError(storage));
          // The stamper: the exact revision and content this answer consumed, frozen beside it.
          yield* (yield* FeedDeps).consume(workInput(key, stored.revision, stored.doc));
          return { doc: stored.doc, revision: stored.revision };
        }),
      history: (key) =>
        Effect.gen(function* () {
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          return yield* db
            .read((tx) => workHistory(tx, readWork(tx, key, workRoutes)))
            .pipe(Effect.mapError(storage));
        }),
      list: db.read((tx) => listWorks(tx, workRoutes)).pipe(Effect.mapError(storage)),
      landedMoves: db.read((tx) => landedMoves(tx)).pipe(Effect.mapError(storage)),
    });

    /** Every Work write checks its caller's run inside its own transaction (ADR 0038). */
    const guarded = <A>(
      label: string,
      by: Writer,
      write: (tx: CoreDb, caller: Caller, at: number) => A | Refused,
    ) =>
      Effect.gen(function* () {
        const { caller } = by;
        const at = yield* Clock.currentTimeMillis;
        const result = yield* db
          .tx(
            label,
            (tx) => (book.refusal(caller, "admit") ?? write(tx, caller, at)) as Sync<A | Refused>,
          )
          .pipe(Effect.mapError(storage));
        return yield* result instanceof Refused ? Effect.fail(result) : Effect.succeed(result as A);
      });
    const published = (tx: CoreDb, key: WorkKey, revision: number, at: number) => {
      const address = workAddress(key);
      return fact(
        tx,
        "work",
        null,
        { kind: "work", key: address, revision, deps: [feedDep.work(address)] },
        at,
        onFact,
      );
    };

    /** Every put or none, in one transaction; a fact for each Work whose revision moved. */
    const publish = (
      label: string,
      puts: ReadonlyArray<{ readonly key: WorkKey; readonly update: WorkPut }>,
      by: Writer,
      adoption?: WorkAdoption,
    ) =>
      guarded(label, by, (tx, caller, at) => {
        // Fence the chosen revision under the same lock as the live Work revisions.
        const head = adoption && adoptionHead(tx, adoption.alternative);
        if (head === null)
          return refuse("alternative.stale", "The chosen alternative moved. Read it again.");
        if (
          head &&
          puts.some(({ key }) => key.binding !== "document" || key.target !== head.document)
        )
          return refuse(
            "alternative.wrong-document",
            "Work does not belong to this alternative's document.",
          );
        const batch =
          head && adoption
            ? puts.map(({ key, update }) => ({
                key,
                update: {
                  ...update,
                  label: `Adopt ${head.name}`,
                  meta: { adoptedFrom: adoption.alternative },
                },
              }))
            : puts;
        const before = puts.map(({ key }) => readWork(tx, key, workRoutes).revision);
        const stored = putWorks(tx, batch, caller, workRoutes, at);
        if (stored instanceof Refused) return stored;
        const written = stored.map((entry, i) => {
          const key = puts[i]!.key;
          if (entry.revision !== before[i]) published(tx, key, entry.revision, at);
          return { key, doc: entry.doc, revision: entry.revision };
        });
        if (head && adoption) {
          recordAdoption(tx, adoption, written, at);
          for (const { dep, seq } of insertReadingFacts(tx, [feedDep.document(head.document)], at))
            onFact([dep], seq);
        }
        return written;
      });

    const workWrite = WorkWrite.of({
      put: (key, update, by) =>
        publish("work.put", [{ key, update }], by).pipe(
          Effect.map(([written]) => ({ doc: written!.doc, revision: written!.revision })),
        ),
      putAll: (puts, by, adoption) => publish("work.put-all", puts, by, adoption),
      undo: (key, by, options) =>
        guarded("work.undo", by, (tx, caller, at) => {
          const stored = restoreWork(tx, key, options ?? {}, caller, workRoutes, at, consuming(tx));
          if (stored instanceof Refused) return stored;
          published(tx, key, stored.revision, at);
          return { doc: stored.doc, revision: stored.revision };
        }),
      move: (input) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          return yield* db
            .tx("work.save-as", (tx) => moveWorks(tx, input, at))
            .pipe(Effect.mapError(storage));
        }),
      settleMove: (lineage) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* db
            .tx("work.settle-lineage", (tx) => settleMove(tx, lineage, at))
            .pipe(Effect.mapError(storage));
        }),
      retireRoutes: (routes) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* db
            .tx("work.retire-routes", (tx) => retireRoutes(tx, routes, at))
            .pipe(Effect.mapError(storage));
        }),
    });

    // Stop reaches the journal from the verifier's lifecycle stream as well as from the doors.
    yield* Stream.runForEach(verifier.runs, registry.apply).pipe(Effect.forkScoped);
    // Boot recovery: settle what a previous incarnation left open (one `opState` read each).
    yield* reconcile().pipe(Effect.forkScoped);

    return Context.make(ActionJournal, journal).pipe(
      Context.add(RunRegistry, registry),
      Context.add(WorkRead, workRead),
      Context.add(WorkWrite, workWrite),
    );
  });

/** The journal slice: `ActionJournal`, `RunRegistry`, `WorkRead` and `WorkWrite` from one build. */
export const journalLayer = () => Layer.effectContext(makeJournal());
/** One host's Work route registry, shared by the journal and checkpoint history. */
export const workRoutesLayer = Layer.sync(WorkRoutes, makeWorkRoutes);
