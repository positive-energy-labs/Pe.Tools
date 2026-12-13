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
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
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
  ActionAdmission,
  ActionReceipt,
  Caller,
  Claim,
  CommandRefusal,
  Consumed,
  DocumentActTarget,
  ExecutionTarget,
  FeedDep,
  Footprint,
  NativeReceipt,
  Observed,
  Touched,
  WorkKey,
  WorkPath,
} from "@pe/host-contracts/agent";
import { claimSchema } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
// The desktop pe.db DDL is the one schema (relative: `@pe/host-internal` itself is Node-bound).
import { command, opAttempt } from "../../../host-internal/src/sqlite/schema-journal.ts";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import { kv } from "../../../host-internal/src/sqlite/schema-meta.ts";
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
  type CommandRetirementPlan,
  type CommandRunResult,
  type Dispatched,
  type FleetRoster,
  type ProbeConsumed,
  type StepRecovery,
  type StepRunner,
} from "../services.ts";
import { FactClock } from "../reads/fact-clock.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson, sameJson, valueAt, workAddress } from "./json.ts";
import { agentOf, makeRunBook, runKey } from "./runs.ts";
import {
  authorOf,
  landedMoves,
  listWorks,
  moveWorks,
  putWork,
  readWork,
  restoreWork,
  retireRoutes,
  retireWork,
  settleMove,
  workHistory,
} from "./work-rows.ts";

/* ── Command declarations a shell registers ───────────────────────────────────────────────── */

export interface JournalStep {
  readonly key: string;
  /** `native` runs on `RevitFleet`; any other kind names a `HostContributions.steps` entry. */
  readonly kind?: string;
  readonly body?: unknown;
}
/** What a command consumed from Work, frozen at admission inside the admission transaction. */
export interface RetirementDeclaration {
  readonly work: WorkKey;
  readonly consumedAt: number;
  readonly paths: ReadonlyArray<WorkPath>;
}
export interface JournalCommand {
  /** Default: one native step named by the admission key, with the input as its body. */
  readonly steps?: (input: Record<string, unknown>) => ReadonlyArray<JournalStep>;
  /**
   * Declarative retirement: `declare` names candidate cells at admission; `confirm` picks the
   * paths a verified success proves applied (e.g. Family Foundry's per-family receipts). Only a
   * fully succeeded command retires, and only cells untouched since `consumedAt`.
   */
  readonly retirement?: {
    readonly declare: (input: Record<string, unknown>) => RetirementDeclaration | null;
    readonly confirm: (
      declared: RetirementDeclaration,
      results: ReadonlyArray<unknown>,
    ) => ReadonlyArray<WorkPath>;
  };
}
export interface JournalOptions {
  readonly commands?: Readonly<Record<string, JournalCommand>>;
}

/* ── The stored receipt ───────────────────────────────────────────────────────────────────── */

type StepState = "running" | "succeeded" | "failed" | "unknown" | "cancelled";
/** A command also settles `incomplete`: a known succeeded step is never erased by a later failure. */
type CommandState = StepState | "incomplete";
interface Step {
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
  transport?: "bridge" | "sdk";
  touched?: Touched;
  nativeEvidence?: Observed;
  opReceipt?: NativeReceipt;
  bridgeReply?: "touched" | "missing-touched" | "invalid-touched";
}
interface Draft {
  readonly id: string;
  readonly key: string;
  readonly caller: Caller;
  readonly target: ExecutionTarget;
  readonly input: Record<string, unknown>;
  readonly startedAt: string;
  readonly basis: null;
  readonly effects: Footprint;
  readonly consumes: ReadonlyArray<Consumed>;
  readonly claims: ReadonlyArray<Claim>;
  refusal?: CommandRefusal;
  readonly prepared: { readonly state: "unprepared" };
  readonly recovery: [];
  steps: Step[];
  state: CommandState;
  retirements: ActionReceipt["retirements"];
  cancellationRequested?: true;
  result?: unknown;
  error?: string;
  status?: number;
  notDispatched?: true;
}
const asReceipt = (draft: Draft): ActionReceipt => draft as unknown as ActionReceipt;
/** Strip internal `claims` when projecting a receipt onto `host_fact` for `/feed` (`persistedReceiptSchema`). */
const asFactReceipt = (draft: Draft): ActionReceipt => {
  const { claims: _claims, ...receipt } = draft;
  return receipt as unknown as ActionReceipt;
};

const CANCELLED = 499;
const encoder = new TextEncoder();
const RETIRE_NS = "journal.retire";
/**
 * One row per `execute` command until its steps are all settled: `ran` says whether its run
 * returned. It is how a later boot tells an `execute` row (whose run died with the process) from
 * an `admit` row (whose steps are its whole plan).
 */
const EXECUTE_NS = "journal.execute";
const claimsSchema = claimSchema.array();
const blocked = {
  failed: "An earlier step did not succeed, so this step was never sent.",
  restart:
    "The host restarted before this step was sent; a recovered action only settles what was sent.",
  unproven:
    "Revit's answer carried no verified evidence; the step stays open until its op state is read.",
  unrouted: "This step has no Revit session or runner on this host, so it was never sent.",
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
const actOf = (target: ExecutionTarget): DocumentActTarget | null =>
  target.kind === "document" && "fence" in target ? { key: target.key, fence: target.fence } : null;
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
        ["wrote", "unauthorized", "unknown", "restoreFailed"].includes(s.touched.kind)),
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

const parseDraft = (json: string): Draft => JSON.parse(json) as Draft;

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

/** Intent dedupe: the stored row when `id` replays the same intent by the same caller, else refused. */
function replayOf(db: CoreDb, id: string, intentSha: Sha256, caller: Caller) {
  const stored = db
    .select({ intentSha: command.intentSha, json: command.receiptJson })
    .from(command)
    .where(eq(command.id, id))
    .get();
  if (!stored) return null;
  const draft = parseDraft(stored.json);
  if (authorOf(draft.caller) !== authorOf(caller)) {
    return {
      kind: "refused" as const,
      refused: new Refused({
        problem: "context.foreign-caller",
        message: "Original command belongs to another caller",
        status: 403,
      }),
    };
  }
  return stored.intentSha === intentSha
    ? { kind: "replay" as const, draft }
    : {
        kind: "refused" as const,
        refused: new Refused({
          problem: "action.id-reused",
          message: `Action id ${id} already names a different command`,
          status: 409,
        }),
      };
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
 * An uncertain write owns targets until its native session ends. A receipt is single-use even
 * after reconciliation, unless the command was provably refused before any dispatch stamp.
 */
function heldClaims(db: CoreDb, draft: Draft): ReadonlyArray<Claim> {
  const spent = !(
    (draft.state === "failed" || draft.state === "cancelled") &&
    draft.notDispatched === true &&
    !draft.steps.some((step) => step.dispatchedAt)
  );
  const exclusive =
    draft.state === "running" ||
    (draft.state === "unknown" && unsettled(draft) && !executeMark(db, draft.id)?.released);
  return draft.claims.filter((claim) => (claim.kind === "receipt" ? spent : exclusive));
}

/** The first of `claims` another stored row still holds, as a refusal; null when all are free. */
function claimConflict(db: CoreDb, claims: ReadonlyArray<Claim>): Refused | null {
  if (!claims.length) return null;
  const wanted = new Set(claims.map(canonicalJson));
  const receiptIds = claims.flatMap((claim) => (claim.kind === "receipt" ? [claim.id] : []));
  // Keep the command_state index usable even for an apply that also burns a plan.
  const check = (where: SQL) => {
    const rows = db.select({ json: command.receiptJson }).from(command).where(where).all();
    for (const { json } of rows) {
      const holder = parseDraft(json);
      for (const claim of heldClaims(db, holder)) {
        if (!wanted.has(canonicalJson(claim))) continue;
        const consumed = claim.kind === "receipt" && holder.state !== "running";
        return new Refused({
          problem: consumed ? "action.receipt-consumed" : "action.claimed",
          evidence: { kind: "claimed", claim, by: holder.id },
          message: consumed
            ? `An earlier action (${holder.id}) already used this plan. Generate a fresh plan before trying again.`
            : `Action ${holder.id} holds this ${claim.kind} claim. Try again when that action finishes.`,
          status: 409,
        });
      }
    }
    return null;
  };
  const active = inArray(command.state, ["running", "unknown"]);
  const conflict = check(
    sql`${active} AND json_array_length(${command.receiptJson}, '$.claims') > 0`,
  );
  if (conflict || !receiptIds.length) return conflict;
  // Only receipts outlive settlement. Let SQLite discard unrelated history before decoding drafts.
  return check(sql`NOT (${active}) AND EXISTS (
    SELECT 1 FROM json_each(${command.receiptJson}, '$.claims') AS held
    WHERE json_extract(held.value, '$.kind') = 'receipt'
      AND json_extract(held.value, '$.id') IN (SELECT value FROM json_each(${JSON.stringify(receiptIds)}))
  )`);
}

/**
 * Retires each confirmed plan's cells (only those untouched since `consumedAt`) in the settling
 * transaction, stamps the consumed edits with the receipt, and publishes each Work that moved.
 */
function retireCells(
  db: CoreDb,
  draft: Pick<Draft, "id" | "caller">,
  plans: ReadonlyArray<CommandRetirementPlan>,
  routes: WorkRoutes["Service"],
  at: number,
  onFact?: FactCollector,
): ActionReceipt["retirements"] {
  return plans.map((plan) => {
    const { fulfilled, retired, revision } = retireWork(
      db,
      plan.key,
      { consumedAt: plan.consumedAt, paths: plan.paths, receiptId: draft.id },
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

/**
 * The plans a confirmed success may retire. A run's `confirmedRetirement` only narrows the bound
 * plans: same Work, same `consumedAt`, paths within the bound ones. Anything else retires nothing;
 * with no bound plan a run can retire nothing at all.
 */
function narrowed(
  bound: ReadonlyArray<CommandRetirementPlan>,
  confirmed: ReadonlyArray<CommandRetirementPlan> | undefined,
): ReadonlyArray<CommandRetirementPlan> {
  if (confirmed === undefined) return bound;
  return confirmed.flatMap((plan) => {
    const outer = bound.find(
      (held) => sameJson(held.key, plan.key) && held.consumedAt === plan.consumedAt,
    );
    if (!outer) return [];
    const within = (path: WorkPath) =>
      outer.paths.some(
        (prefix) =>
          prefix.length <= path.length && prefix.every((segment, i) => segment === path[i]),
      );
    const paths = plan.paths.filter(within);
    return paths.length ? [{ ...plan, paths }] : [];
  });
}

const executeMark = (db: CoreDb, id: string) => {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, EXECUTE_NS), eq(kv.key, id)))
    .get();
  return row
    ? (JSON.parse(row.value) as {
        readonly ran: boolean;
        readonly released?: true;
        readonly replaced?: true;
      })
    : null;
};

/** Death ends exclusivity, never proves a result. Track `released` (session absent or replaced:
 * frees exclusive claims) separately from `replaced` (new incarnation on the same session id:
 * permanently fences recovery reads so a replacement process cannot falsely settle `unknown`). */
function releaseEndedClaims(db: CoreDb, roster: FleetRoster) {
  if (!roster.complete) return;
  const rows = db
    .select({ json: command.receiptJson, mark: kv.value })
    .from(command)
    .innerJoin(kv, and(eq(kv.ns, EXECUTE_NS), eq(kv.key, command.id)))
    .where(
      and(
        eq(command.state, "unknown"),
        sql`(json_extract(${kv.value}, '$.released') IS NULL OR json_extract(${kv.value}, '$.replaced') IS NULL)`,
      ),
    )
    .all();
  for (const { json, mark } of rows) {
    const parsedMark = JSON.parse(mark) as { readonly released?: true; readonly replaced?: true };
    const draft = parseDraft(json);
    const open = draft.steps.filter((step) => step.state === "unknown");
    if (!open.length) continue;
    let allEnded = true;
    let anyReplaced = false;
    for (const step of open) {
      const session = step.session ?? sessionOf(draft.target);
      if (step.via || !step.dispatchedAt || !session) {
        allEnded = false;
        continue;
      }
      const live = roster.sessions.find((ref) => ref.sessionId === session);
      if (!live) continue;
      if (!live.incarnationId) {
        allEnded = false;
        continue;
      }
      const attempt = db
        .select({ fence: opAttempt.openFence })
        .from(opAttempt)
        .where(and(eq(opAttempt.commandId, draft.id), eq(opAttempt.id, step.id)))
        .get();
      if (!attempt?.fence) {
        allEnded = false;
        continue;
      }
      const { incarnationId } = JSON.parse(attempt.fence) as DocumentActTarget["fence"];
      if (!!incarnationId && incarnationId !== live.incarnationId) {
        anyReplaced = true;
      } else {
        allEnded = false;
      }
    }
    const setReleased = allEnded && !parsedMark.released;
    const setReplaced = allEnded && anyReplaced && !parsedMark.replaced;
    if (setReleased || setReplaced) {
      const next = {
        ...parsedMark,
        ...(setReleased ? { released: true as const } : {}),
        ...(setReplaced ? { replaced: true as const } : {}),
      };
      db.update(kv)
        .set({ value: JSON.stringify(next) })
        .where(and(eq(kv.ns, EXECUTE_NS), eq(kv.key, draft.id)))
        .returning({ key: kv.key })
        .all();
    }
  }
}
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

/**
 * An `execute` row no live process owns: the `Command` (and its `recover` and per-family
 * retirement) died with the process. Settled steps still settle, but a run that never returned
 * cannot conclude success, and no success retires: the evidence stays, the cells stay for the
 * person (`unrecorded`: no retirement authority).
 */
function strand(db: CoreDb, draft: Draft) {
  const mark = executeMark(db, draft.id);
  if (!mark || draft.state === "running") return;
  if (draft.state === "succeeded" && !mark.ran) {
    delete draft.result;
    Object.assign(draft, { state: "unknown", error: blocked.stranded, status: 503 });
  }
  if (draft.state === "succeeded" || draft.retirements === "undecided")
    draft.retirements = "unrecorded";
  remark(db, draft, mark.ran);
}

/* ── The service ──────────────────────────────────────────────────────────────────────────── */

/** The route registry's Work rules, as each route's owner registers them (latest wins). */
export function makeWorkRoutes(): WorkRoutes["Service"] {
  const rules = new Map<
    string,
    { readonly check: (doc: unknown) => string | null; readonly schemaVersion: number }
  >();
  return WorkRoutes.of({
    check: (route, doc) => {
      const problem = rules.get(route)?.check(doc);
      return problem
        ? new Refused({ problem: "work.invalid", message: problem, status: 422 })
        : null;
    },
    schemaVersion: (route) => rules.get(route)?.schemaVersion ?? 1,
    register: (route, entry) => {
      rules.set(route, entry);
      return () => {
        if (rules.get(route) === entry) rules.delete(route);
      };
    },
  });
}

export const makeJournal = (options: JournalOptions = {}) =>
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
    const commands = options.commands ?? {};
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
      refusal?: Refused,
    ) {
      const row = load(tx, id);
      const step = row?.draft.steps.find((s) => s.id === stepId);
      if (!row || !step || (step.state !== "running" && step.state !== "unknown")) return false;
      // A complete roster may have retired the original session during this recovery read.
      if (via === "recovery" && executeMark(tx, id)?.replaced) return false;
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
      if (refusal?.evidence) row.draft.refusal = refusal.evidence;
      Object.assign(step, next);
      if (next.state !== "succeeded") blockPending(row.draft, blocked.failed);
      if (via === "recovery") blockPending(row.draft, blocked.restart);
      // A live `execute` run concludes its own command (`finish`); a stranded one is `strand`ed.
      const state = decide(row.draft, executing.has(id));
      if (state === "succeeded") retire(tx, row.draft, at);
      if (!owned(id)) strand(tx, row.draft);
      save(tx, row, at, sha && trusted ? { step: stepId, sha } : undefined, onFact);
      return state === "running";
    }

    /**
     * Applies the declared retirement of a succeeded command in its settling transaction. It
     * passes no run gate on purpose: it only records a Revit write that already landed (a
     * stopped turn's confirmed apply still retires its cells). Cell safety holds in `retireWork`.
     */
    function retire(tx: CoreDb, draft: Draft, at: number) {
      const stored = tx
        .select({ value: kv.value })
        .from(kv)
        .where(and(eq(kv.ns, RETIRE_NS), eq(kv.key, draft.id)))
        .get();
      const spec = commands[draft.key]?.retirement;
      if (!stored || !spec) return;
      const declared = JSON.parse(stored.value) as RetirementDeclaration;
      let paths: ReadonlyArray<WorkPath>;
      try {
        paths = spec.confirm(
          declared,
          draft.steps.map((step) => step.result),
        );
      } catch {
        draft.retirements = "unrecorded";
        return;
      }
      draft.retirements = retireCells(
        tx,
        draft,
        [{ key: declared.work, consumedAt: declared.consumedAt, paths }],
        workRoutes,
        at,
        onFact,
      );
    }

    /** Stamps the next queued step in one transaction, or blocks the rest; null when done. */
    const begin = (id: string, at: number) =>
      db.tx("journal.step-begin", (tx) => {
        const row = load(tx, id);
        if (!row || row.draft.state !== "running") return null;
        const step = row.draft.steps.find((s) => s.state === "running" && !s.dispatchedAt);
        if (!step) return null;
        const session = sessionOf(row.draft.target);
        const runner = step.via ? runners.get(step.via) : undefined;
        // A Revit step with no session is refused here, never sent to the Fleet with an empty id.
        const route: StepRoute | null = runner
          ? { runner }
          : !step.via && session
            ? { session }
            : null;
        const refusal = row.draft.cancellationRequested
          ? "Cancelled before this step was sent."
          : route
            ? book.refusal(row.draft.caller, "continue")?.message
            : blocked.unrouted;
        if (refusal || !route) {
          blockPending(row.draft, refusal ?? blocked.unrouted);
          decide(row.draft);
          save(tx, row, at, undefined, onFact);
          return null;
        }
        // ADR 0050: the dispatch stamp commits strictly before the first wire send.
        step.dispatchedAt = iso(at);
        save(tx, row, at, undefined, onFact);
        return {
          step: { ...step },
          intentSha: row.intentSha as Sha256,
          act: actOf(row.draft.target),
          commandVia: row.draft.key,
          route,
        };
      });

    /** A guarded step commits its stamp only when the runner is ready to send it. */
    interface Begun {
      readonly beforeDispatch?: Effect.Effect<Refused | null>;
      readonly step: Step;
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
                beforeDispatch: begun.beforeDispatch,
                requestId: step.id,
                intentSha: begun.intentSha,
                sessionId: route.session,
                key: step.key,
                body: step.input,
                target: begun.act,
                via: begun.commandVia,
              });
        const fiber = yield* Effect.forkChild(
          Effect.sync(() => {
            startedDispatch.add(step.id);
          }).pipe(
            Effect.andThen(
              "runner" in route && begun.beforeDispatch
                ? begun.beforeDispatch.pipe(
                    Effect.flatMap((refusal) =>
                      refusal
                        ? Effect.succeed<Dispatched>({
                            refusal,
                            outcome: { kind: "refused", message: refusal.message },
                            ranOn: null,
                            evidence: null,
                          })
                        : dispatch,
                    ),
                  )
                : dispatch,
            ),
          ),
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

    const runner = (id: string) =>
      Effect.gen(function* () {
        for (;;) {
          const begun = yield* begin(id, yield* Clock.currentTimeMillis);
          yield* announce([id]);
          if (!begun) return;
          const answer = yield* send(id, begun);
          const sha = yield* proven(answer.evidence);
          const at = yield* Clock.currentTimeMillis;
          const more = yield* db.tx("journal.step-settle", (tx) =>
            settle(tx, id, begun.step.id, answer.outcome, sha, at, "live"),
          );
          yield* announce([id]);
          if (!more) return;
        }
      }).pipe(
        // Rows stay as they were: the next boot's `reconcile` settles whatever is open.
        Effect.catchCause((cause) =>
          Effect.logError(`journal: command ${id} runner stopped`, cause),
        ),
      );

    const resolveTarget = (target: ExecutionTarget) =>
      Effect.gen(function* () {
        if (sessionOf(target)) return target;
        if (target.kind !== "document")
          return yield* new Refused({
            problem: "target.no-session",
            message: "A Revit step needs a session or document target",
            status: 422,
          });
        const { documents } = yield* fleet.roster;
        const matches = documents.filter(
          (doc) =>
            doc.act.key === target.key &&
            (!("fence" in target) || sameJson(doc.act.fence, target.fence)),
        );
        if (matches.length !== 1)
          return yield* new Refused({
            problem: matches.length ? "target.ambiguous" : "target.document-closed",
            message: matches.length
              ? `${target.key} is open in several Revit sessions; name one`
              : `${target.key} is not open in this exact lifetime`,
            status: 409,
          });
        return { ...target, session: matches[0]!.sessionId };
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
            settle(tx, id, stepId, answer.outcome, sha, at, via, answer.refusal);
            return load(tx, id)?.draft.steps.find((s) => s.id === stepId);
          })
          .pipe(Effect.mapError(storage));
        yield* announce([id]);
        return told(answer, step);
      });

    /** External I/O precedes the transaction. Work, receipts and live mark predicates are
     * checked in the very transaction that commits the dispatch stamp (ADR 0050). */
    const verifyConsumes = (
      id: string,
      stepId: string,
      facts: readonly Consumed[],
      probe: ProbeConsumed | undefined,
    ) =>
      Effect.gen(function* () {
        const checks: Array<(tx: CoreDb) => boolean> = [];
        for (const fact of facts) {
          switch (fact.kind) {
            case "document-mark":
              checks.push(() => sameJson(fleet.documentEpoch(fact.probe.key), fact.expected));
              break;
            case "work": {
              const { handle, paths, edits } = fact.probe;
              checks.push((tx) => {
                const live = readWork(tx, handle.key, workRoutes);
                const selected = [...paths, ...(edits ?? [])];
                if (live.doc === null) return false;
                if (!selected.length) return live.revision === handle.revision;
                return selected.every((path) => {
                  const actual = valueAt(live.doc, path);
                  const expected = valueAt(fact.expected, path);
                  return actual === undefined || expected === undefined
                    ? actual === expected
                    : sameJson(actual, expected);
                });
              });
              break;
            }
            case "receipt":
              checks.push((tx) => {
                const prior = load(tx, fact.probe.id)?.draft;
                return prior?.state === "succeeded" && prior.key === fact.probe.key;
              });
              break;
            case "capture": {
              const { digest, size } = fact.probe.blob;
              const bytes = yield* blobs
                .get(digest as Sha256)
                .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
              const valid =
                Option.isSome(bytes) && bytes.value.length === size && digest === fact.expected;
              checks.push(() => valid);
              break;
            }
            default: {
              // Missing or unavailable authority cannot verify a write.
              const valid = probe
                ? yield* Effect.suspend(() => probe(fact)).pipe(Effect.orElseSucceed(() => false))
                : false;
              checks.push(typeof valid === "function" ? valid : () => valid);
            }
          }
        }
        const at = yield* Clock.currentTimeMillis;
        return yield* db.tx("journal.dispatch", (tx) => {
          const row = load(tx, id);
          const step = row?.draft.steps.find((s) => s.id === stepId);
          if (
            !row ||
            row.draft.state !== "running" ||
            !executing.has(id) ||
            row.draft.cancellationRequested ||
            step?.state !== "running" ||
            step.dispatchedAt
          )
            return new Refused({
              problem: "action.cancelled",
              message: "The step is no longer pending.",
              status: CANCELLED,
            });
          const stopped = book.refusal(row.draft.caller, "continue");
          if (stopped) return stopped;
          // A run cannot swallow a stale refusal and send another step after the input reverts.
          if (row.draft.refusal?.kind === "stale")
            return new Refused({
              problem: "precondition.stale",
              message: "A previous step found stale inputs. Plan the action again.",
              status: 409,
              evidence: row.draft.refusal,
            });
          const stale = facts.filter((_, i) => !checks[i]!(tx));
          if (stale.length)
            return new Refused({
              problem: "precondition.stale",
              message: "The action's inputs changed. Read them again before applying.",
              status: 409,
              evidence: { kind: "stale", consumed: stale },
            });
          step.dispatchedAt = iso(at);
          save(tx, row, at, undefined, onFact);
          return null;
        });
      }).pipe(Effect.catch((error) => Effect.succeed(storage(error))));

    /** A guarded attempt stays pending through the Fleet FIFO. A blocked step remains on
     * the receipt even if the caller swallows the refusal. */
    const runStep = (
      id: string,
      probe: ProbeConsumed | undefined,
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
            const guarded = row.draft.consumes.length > 0;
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
                : { state: "running", ...(!guarded && { dispatchedAt: iso(at) }) }),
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
                dispatchedMs: refusal || guarded ? null : at,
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
                  beforeDispatch: guarded
                    ? verifyConsumes(id, stepId, row.draft.consumes, probe)
                    : undefined,
                };
          })
          .pipe(Effect.mapError(storage));
        yield* announce([id]);
        if (begun instanceof Refused) return yield* begun;
        const answer = yield* send(id, begun).pipe(Effect.mapError(storage));
        const result = yield* settleStep(
          id,
          begun.step.id,
          answer,
          yield* proven(answer.evidence),
          "live",
        );
        if (answer.refusal) return yield* answer.refusal;
        return result;
      });

    const unavailable = (kind: string) =>
      new Refused({
        problem: "step.unavailable",
        message: `This host has no runner for ${kind} steps`,
        status: 422,
      });

    const stepRunner = (id: string, probe?: ProbeConsumed): StepRunner => ({
      native: (step) =>
        runStep(id, probe, {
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
        return runStep(id, probe, {
          key: step.key,
          input: step.input,
          requestId: step.requestId,
          route: runner ? { runner } : unavailable(step.kind),
          via: step.kind,
          act: null,
        });
      },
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
     * returned at all (`ran`), its `recover`, and its bound plan.
     */
    interface Parked {
      readonly exit: Exit.Exit<CommandRunResult, Refused>;
      readonly ran: boolean;
      readonly recover: Effect.Effect<CommandRunResult, Refused> | null;
      readonly plan: ReadonlyArray<CommandRetirementPlan>;
    }
    /**
     * Concludes an `execute` row from its steps (the truth) and its run's answer, in one
     * transaction with the retirement, and parks an `unknown` outcome for `reconcile`. A run
     * that failed after a step landed is `incomplete`, never `failed`. Only a confirmed success
     * retires: the bound plan, narrowed by the run's `confirmedRetirement` (`narrowed`);
     * `retireWork` keeps every cell edited after `consumedAt`. Like the declared retirement
     * above, it passes no run gate: it records a Revit write that already landed.
     */
    const finish = (id: string, park: Parked) =>
      Effect.gen(function* () {
        const { exit, plan, ran } = park;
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
            if (row.draft.state === "unknown" && executeMark(tx, id)?.replaced) return null;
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
            if (draft.state === "succeeded") {
              const answer = Exit.isSuccess(exit) ? exit.value : {};
              if (answer.result !== undefined) draft.result = answer.result;
              const confirmed = narrowed(plan, answer.confirmedRetirement);
              draft.retirements = confirmed.length
                ? retireCells(tx, draft, confirmed, workRoutes, at, onFact)
                : plan.length
                  ? []
                  : "none";
            }
            remark(tx, draft, ran);
            save(tx, row, at, undefined, onFact);
            if (draft.state === "unknown") parked.set(id, park);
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
      plan: ReadonlyArray<CommandRetirementPlan>,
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
          yield* finish(id, { exit, ran, recover, plan });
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
            canonicalJson(
              options?.target !== undefined
                ? { key: cmd.key, target: options.target, input }
                : { key: cmd.key, input },
            ),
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
          .bind(input, { by, requestId: by.requestId })
          .pipe(Effect.provideService(RequestIdentity, by));
        // Two-guard held acts (ADR 0038 / ADR 0052): refused before any row, run or Revit call.
        if (bound.held)
          return yield* new Refused({
            problem: "action.held",
            message: `${bound.held.kind} is held for the person: ${bound.held.message}`,
            status: 409,
          });

        const at = yield* Clock.currentTimeMillis;
        const agent = agentOf(caller);
        const runRef = agent?.run ? runKey(agent.run) : null;
        const plan = bound.retire ?? [];
        // Bindings supply plain objects. Normalize GUID spelling before comparison and storage.
        const claims = claimsSchema.safeParse(bound.claims);
        if (!claims.success)
          return yield* new Refused({
            problem: "action.invalid-claim",
            message: claims.error.message,
            status: 422,
          });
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
          basis: null,
          effects: bound.footprint,
          consumes: bound.consumes,
          claims: claims.data,
          // The prepared value lives in this process only: it is the run's, never a receipt field.
          prepared: { state: "unprepared" },
          recovery: [],
          retirements: plan.length ? "undecided" : "none",
          state: "running",
          steps: [],
        };
        // Admission and the fork share one uninterruptible region: an admitted row always has its run.
        const admitted = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const roster = draft.claims.length ? yield* fleet.roster : null;
            const result = yield* db
              .tx("journal.execute", (tx) => {
                const replay = replayOf(tx, id, intentSha, caller);
                if (replay) return replay;
                // Run admission, claims and the single-use receipt burn: one transaction, no await.
                if (roster) releaseEndedClaims(tx, roster);
                const refused = book.refusal(caller, "admit") ?? claimConflict(tx, draft.claims);
                if (refused) return { kind: "refused" as const, refused };
                record(tx, draft, intentSha, runRef, at, onFact);
                remark(tx, draft, false);
                executing.add(id);
                return { kind: "admitted" as const };
              })
              .pipe(
                Effect.tapError(() => Effect.sync(() => executing.delete(id))),
                Effect.mapError(storage),
              );
            if (result.kind !== "admitted") return result;
            const { run, recover } = cmd;
            yield* FiberMap.run(
              live,
              id,
              execution(
                id,
                Effect.suspend(() => run(bound.prepared, stepRunner(id, cmd.probeConsumed))),
                recover ? Effect.suspend(() => recover(bound.prepared, stepRecovery(id))) : null,
                plan,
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
        const roster = yield* fleet.roster;
        if (roster.complete)
          yield* db.tx("journal.release-ended", (tx) => releaseEndedClaims(tx, roster));
        // `execute` rows this process parked `unknown`: their own `recover` settles them.
        for (const [id, park] of [...parked]) {
          if (yield* db.read((tx) => executeMark(tx, id)?.replaced)) {
            parked.delete(id);
            continue;
          }
          if (executing.has(id) || !parked.has(id)) continue;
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
              strand(tx, row.draft);
              save(tx, row, at, undefined, onFact);
            });
            continue;
          }
          const row = yield* db.read((tx) =>
            executeMark(tx, attempt.commandId)?.replaced ? null : load(tx, attempt.commandId),
          );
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
            strand(tx, row.draft);
            save(tx, row, at, undefined, onFact);
          });
          yield* announce([id]);
        }
      }).pipe(Effect.orDie);

    const journal = ActionJournal.of({
      admit: (
        admission: ActionAdmission,
        by: Writer,
        options?: { readonly resent?: boolean; readonly sentAt?: string },
      ) =>
        Effect.gen(function* () {
          const { caller } = by;
          const intentSha = sha256Hex(
            canonicalJson({ key: admission.key, target: admission.target, input: admission.input }),
          );
          // Replay first (P-076): an already-recorded id returns its stored receipt even if the
          // sending device clock is >5 min ahead or the database was later discarded.
          const prior = yield* db
            .read((tx) => replayOf(tx, admission.id, intentSha, caller))
            .pipe(Effect.mapError(storage));
          if (prior?.kind === "refused") return yield* prior.refused;
          if (prior) return asReceipt(prior.draft);
          const fence = yield* db.fence.pipe(Effect.mapError(storage));
          if (!fence.open)
            return yield* new Refused({
              problem: "journal.discarded",
              message: fence.reason,
              status: 409,
            });
          const resendRefusal = checkResendTimestamp(
            admission.id,
            options,
            yield* Clock.currentTimeMillis,
            fence.discardedAt,
          );
          if (resendRefusal) return yield* resendRefusal;
          const spec = commands[admission.key];
          const planned = spec?.steps?.(admission.input) ?? [
            { key: admission.key, body: admission.input },
          ];
          const native = planned.some((step) => (step.kind ?? "native") === "native");
          const unrun = planned.find(
            (step) => step.kind && step.kind !== "native" && !runners.has(step.kind),
          );
          if (unrun)
            return yield* new Refused({
              problem: "step.unavailable",
              message: `This host has no runner for ${unrun.kind} steps`,
              status: 422,
            });
          const target = native ? yield* resolveTarget(admission.target) : admission.target;
          const declared = spec?.retirement
            ? yield* Effect.try({
                try: () => spec.retirement!.declare(admission.input),
                catch: (error) =>
                  new Refused({
                    problem: "retirement.undeclarable",
                    message: String(error),
                    status: 422,
                  }),
              })
            : null;
          const at = yield* Clock.currentTimeMillis;
          const agent = agentOf(caller);
          const runRef = agent?.run ? runKey(agent.run) : null;
          const draft: Draft = {
            id: admission.id,
            key: admission.key,
            caller,
            target,
            input: admission.input,
            startedAt: iso(at),
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            prepared: { state: "unprepared" },
            recovery: [],
            retirements: declared ? "undecided" : "none",
            state: "running",
            steps: planned.map((step) => ({
              id: crypto.randomUUID(),
              key: step.key,
              kind: "native" as const,
              ...(step.kind && step.kind !== "native" && { via: step.kind }),
              input: step.body ?? null,
              state: "running",
            })),
          };
          const result = yield* db
            .tx("journal.admit", (tx) => {
              const prior = replayOf(tx, admission.id, intentSha, caller);
              if (prior) return prior;
              // Run admission reads the run book inside this transaction: no await between them.
              const refusal = book.refusal(caller, "admit");
              if (refusal) return { kind: "refused" as const, refused: refusal };
              record(tx, draft, intentSha, runRef, at, onFact);
              const act = actOf(target);
              tx.insert(opAttempt)
                .values(
                  draft.steps.map((step, ord) => ({
                    commandId: draft.id,
                    id: step.id,
                    ord,
                    kind: step.kind,
                    opKey: step.key,
                    incarnation: db.incarnation,
                    openFence: !step.via && act ? JSON.stringify(act.fence) : null,
                    state: "pending" as const,
                    dispatchedMs: null,
                    evidenceSha: null,
                  })),
                )
                .returning({ id: opAttempt.id })
                .all();
              if (declared)
                tx.insert(kv)
                  .values({ ns: RETIRE_NS, key: draft.id, value: JSON.stringify(declared) })
                  .returning({ key: kv.key })
                  .all();
              return { kind: "admitted" as const };
            })
            .pipe(Effect.mapError(storage));
          if (result.kind === "refused") return yield* result.refused;
          if (result.kind === "replay") return asReceipt(result.draft);
          yield* FiberMap.run(live, draft.id, runner(draft.id));
          return asReceipt(draft);
        }),

      execute,
      wait,

      read: (query) =>
        Effect.gen(function* () {
          const { caller } = yield* RequestIdentity;
          const rows = yield* db
            .read((tx) =>
              tx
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
                .all(),
            )
            .pipe(Effect.orDie);
          return rows
            .map(({ json }) => parseDraft(json))
            .filter((draft) => visible(caller, draft.caller))
            .map(asReceipt);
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

    const workRead = WorkRead.of({
      get: (key) =>
        Effect.gen(function* () {
          // The dep is recorded before the read, so a write racing it moves the reader's seq.
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          const stored = yield* db
            .read((tx) => readWork(tx, key, workRoutes))
            .pipe(Effect.mapError(storage));
          return { doc: stored.doc, revision: stored.revision };
        }),
      history: (key) =>
        Effect.gen(function* () {
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          return yield* db
            .read((tx) => workHistory(tx, key, workRoutes))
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

    const workWrite = WorkWrite.of({
      put: (key, update, by) =>
        guarded("work.put", by, (tx, caller, at) => {
          const before = readWork(tx, key, workRoutes).revision;
          const stored = putWork(tx, key, update, caller, workRoutes, at);
          if (stored instanceof Refused) return stored;
          if (stored.revision !== before) published(tx, key, stored.revision, at);
          return { doc: stored.doc, revision: stored.revision };
        }),
      undo: (key, by, options) =>
        guarded("work.undo", by, (tx, caller, at) => {
          const stored = restoreWork(tx, key, options ?? {}, caller, workRoutes, at);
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
export const journalLayer = (options?: JournalOptions) => Layer.effectContext(makeJournal(options));
/** One host's Work route registry, shared by the journal and checkpoint history. */
export const workRoutesLayer = Layer.sync(WorkRoutes, makeWorkRoutes);
