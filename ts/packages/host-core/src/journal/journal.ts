import { Work } from "../staged-plan.ts";
import type { NativeStepEvidence } from "../ports.ts";
import { evidenceFor } from "./cell-proof.ts";
import { z } from "zod";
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
  CellLike,
  Claim,
  Consumed,
  DocumentActTarget,
  DocumentMark,
  ExecutionTarget,
  FeedDep,
  Footprint,
  WorkKey,
  WorkPath,
  RefusalCode,
} from "@pe/host-contracts/agent";
import {
  documentChangeSpanSchema,
  isRecord,
  normalizePersistedReceipt,
  retainedAttempt,
  workKeySchema,
  writeEvidenceSchema,
  sameOpenFence,
  SPACE_PROPOSALS_ROUTE,
} from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { productPathNames } from "@pe/host-contracts/contracts";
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
  type Dispatched,
  type RetirementCellSpec,
  type StepRecovery,
  type StepRunner,
  type WorkAdoption,
  type WorkPut,
  type WorkRestore,
  type WriteEvidence,
} from "../services.ts";
import { FactClock } from "../reads/fact-clock.ts";
import { workInput } from "../selection/inputs.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson, sameJson, valueAt, workAddress, overlaps } from "./json.ts";
import { projectWorks } from "./work-timeline.ts";
import { agentOf, makeRunBook, runKey } from "./runs.ts";
import {
  authorOf,
  landedMoves,
  listWorks,
  moveWorks,
  putWorks,
  readWork,
  restoreWorks,
  retireRoutes,
  retireWork,
  settleMove,
  workHistory,
} from "./work-rows.ts";
import { introducedProblem, problemText, usableWork } from "./work-problems.ts";

type StepState = "running" | "succeeded" | "failed" | "unknown" | "cancelled";
type CommandState = StepState | "incomplete";
interface Step extends NativeStepEvidence {
  readonly id: string;
  readonly key: string;
  readonly kind: "native";
  readonly via?: string;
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
  readonly runId?: string;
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
  targets?: ActionReceipt["targets"];
  suggestionsWaiting?: number;
  extraSuggestionsWaiting?: number;
  retirements: ActionReceipt["retirements"];
  previewRef?: string;
  stagedPlan?: ActionReceipt["stagedPlan"];
  boundRetirement?: PersistedBoundRetirement;
  cancellationRequested?: true;
  result?: unknown;
  error?: string;
  status?: number;
  notDispatched?: true;
}
const asReceipt = ({ extraSuggestionsWaiting: _, ...r }: Draft): ActionReceipt =>
  normalizePersistedReceipt(r) as unknown as ActionReceipt;
const asFactReceipt = ({
  claims: _,
  boundRetirement: __,
  extraSuggestionsWaiting: ___,
  ...r
}: Draft): ActionReceipt => r as unknown as ActionReceipt;

const retirementCellsSchema = retainedAttempt.shape.boundRetirement
  .unwrap()
  .shape.cells.element.extend({
    work: workKeySchema,
    path: z.array(z.string()).min(1),
    stepId: z.string().regex(/\S/).optional(),
  })
  .array();

const CANCELLED = 499;
const cancellationRefusal = (draft: Draft, message: string) =>
  draft.cancellationRequested
    ? new Refused({
        next: { kind: "person" },
        problem: "action.cancelled",
        message,
        status: CANCELLED,
      })
    : null;
const encoder = new TextEncoder();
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
type StepRoute = { readonly runner: StepContribution } | { readonly session: string };

const storage = (error: DbError) =>
  new Refused({
    next: { kind: "again" },
    problem: "journal.storage",
    message: `pe.db ${error.label} failed (${error.code})`,
    status: 503,
    mayHaveRun: true,
  });
const notFound = (id: string) =>
  new Refused({
    next: { kind: "again" },
    problem: "action.not-found",
    message: `No action ${id}`,
    status: 404,
  });
const iso = (ms: number) => new Date(ms).toISOString();
const sessionOf = (target: ExecutionTarget) =>
  ((target.kind === "session" || target.kind === "document") && target.session) || null;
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

function attemptState(step: Step) {
  switch (step.state) {
    case "running":
      return step.dispatchedAt ? "dispatched" : "pending";
    case "failed":
    case "cancelled":
      if (step.notDispatched)
        return step.dispatchedAt ? "unknown" : step.state === "failed" ? "refused" : "cancelled";
      return step.state;
    case "unknown":
      return step.dispatchedAt ? "open" : "unknown";
    default:
      return step.state;
  }
}

function conclude(draft: Draft, open = false) {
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
  if (bad.state !== "unknown" && steps.some((step) => step.state === "succeeded")) {
    draft.state = "incomplete";
    draft.result = null;
  }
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

const parseDraft = (json: string): Draft => {
  const draft = JSON.parse(json) as Draft;
  if (draft.boundRetirement?.mode !== "tokens") delete draft.boundRetirement;
  return draft;
};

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
  settlement: "verified" | "interrupted" | "source" = "interrupted",
) {
  const { draft } = row;
  if (
    settlement !== "source" &&
    draft.previewRef &&
    draft.previewRef !== draft.id &&
    draft.claims.some((c) => c.kind === "receipt" && c.id === draft.previewRef) &&
    draft.state !== "running"
  ) {
    const original = load(db, draft.previewRef);
    const plan = original?.draft.stagedPlan;
    if (
      original &&
      plan?.state === "staged" &&
      original.draft.state === "succeeded" &&
      original.draft.previewRef !== draft.id
    ) {
      original.draft.stagedPlan =
        settlement !== "verified" || draft.state !== "succeeded"
          ? Work.invalidatePlan(
              plan,
              draft.id,
              draft.error ?? "Write outcome uncertain. Inspect Revit before restaging.",
            )
          : draft.key === "work.discardPlan"
            ? Work.discardPlan(plan, draft.id)
            : draft.stagedPlan
              ? Work.invalidatePlan(plan, draft.id, "Superseded by a newly reviewed draft.")
              : Work.commitPlan(plan, draft.id);
      save(db, original, at, undefined, onFact, "source");
    }
  }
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
  conclude(row.draft, open);
  save(db, row, at, undefined, onFact);
  const inFlight = row.draft.steps.filter((step) => step.state === "running" && step.dispatchedAt);
  return { receipt: row.draft, inFlight, queued };
}

const reusedRefusal = (id: string) =>
  new Refused({
    next: { kind: "again" },
    problem: "action.id-reused",
    message: `Action id ${id} already names a different command`,
    status: 409,
    mayHaveRun: true,
  });
function replayOf(db: CoreDb, id: string, intentSha: Sha256, caller: Caller) {
  const stored = db
    .select({ intentSha: command.intentSha, json: command.receiptJson })
    .from(command)
    .where(eq(command.id, id))
    .get();
  if (!stored) return null;
  const draft = parseDraft(stored.json);
  return stored.intentSha === intentSha && authorOf(draft.caller) === authorOf(caller)
    ? { kind: "replay" as const, draft }
    : { kind: "refused" as const, refused: reusedRefusal(id) };
}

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
      next: { kind: "again" },
      problem: "journal.future-send",
      message: `Action '${id}' has a first-send time more than five minutes ahead of the host clock. Nothing was run.`,
      status: 409,
    });
  }
  if (discardedAt !== null) {
    const parsedDiscard = Date.parse(discardedAt);
    if (Number.isNaN(parsedSent) || !(parsedSent > parsedDiscard)) {
      return new Refused({
        next: { kind: "again" },
        problem: "journal.discarded",
        message: `The host cannot verify whether action '${id}' already ran. Check its result before submitting a new action.`,
        status: 409,
      });
    }
  }
  return null;
}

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
        next: { kind: "again" },
        problem: consumed ? "action.receipt-consumed" : "action.claimed",
        message: consumed
          ? `An earlier action (${holder.id}) already used this plan. Generate a fresh plan before trying again.`
          : `Action ${holder.id} holds this ${claim.kind} claim. Try again when that action finishes.`,
        status: 409,
      });
    }
  return null;
}

function retireCells(
  db: CoreDb,
  draft: Pick<Draft, "id" | "caller">,
  plans: ReadonlyArray<{
    readonly key: WorkKey;
    readonly consumedAt: number;
    readonly paths: ReadonlyArray<WorkPath>;
    readonly valueHashes: ReadonlyArray<Sha256>;
  }>,
  at: number,
  onFact?: FactCollector,
): ActionReceipt["retirements"] {
  return plans.map((plan) => {
    const { changed, retired, revision } = retireWork(
      db,
      plan.key,
      {
        consumedAt: plan.consumedAt,
        paths: plan.paths,
        valueHashes: plan.valueHashes,
        receiptId: draft.id,
      },
      draft.caller,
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
    return {
      work: plan.key,
      route: plan.key.route,
      paths: retired.map((path) => [...path]),
      ...(changed.length && { changed }),
    };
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

const refuse = (problem: RefusalCode, message: string, status = 409) =>
  new Refused({ next: { kind: "again" }, problem, status, message });
function suggestionsWaiting(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if ((value as CellLike).suggestion?.by === "pea") return 1;
  if ("edit" in value) return 0;
  return Object.values(value).reduce<number>((n, v) => n + suggestionsWaiting(v), 0);
}

function waitingSuggestionsFor(db: CoreDb, draft: Draft): number {
  const seen = new Set<string>();
  let total = draft.extraSuggestionsWaiting ?? 0;
  for (const item of draft.consumes) {
    if (item.kind !== "work") continue;
    const address = workAddress(item.probe.handle.key);
    if (seen.has(address)) continue;
    seen.add(address);
    total += suggestionsWaiting(readWork(db, item.probe.handle.key).doc);
  }
  return total;
}

function recordSuggestionsWaiting(db: CoreDb, draft: Draft): void {
  if (
    (draft.state === "succeeded" || draft.state === "incomplete") &&
    (draft.effects.length > 0 || draft.stagedPlan !== undefined || draft.previewRef !== undefined)
  ) {
    const waiting = waitingSuggestionsFor(db, draft);
    if (waiting > 0) draft.suggestionsWaiting = waiting;
    else delete draft.suggestionsWaiting;
  }
}

function workRefusal(db: CoreDb, draft: Draft) {
  if (!draft.effects.length && !draft.previewRef) return null;
  for (const item of draft.consumes) {
    if (item.kind !== "work") continue;
    const { handle, paths } = item.probe;
    const live = readWork(db, handle.key);
    const scope = paths.map((path) => (path.at(-1) === "edit" ? path.slice(0, -1) : path));
    if (live.revision === handle.revision) continue;
    const history = workHistory(db, live);
    const changed = history.some(
      ({ revision, record }) =>
        revision > handle.revision &&
        record.changes.some((change) => scope.some((path) => overlaps(change.path, path))),
    );
    if (!scope.length || (history[0]?.base ?? live.revision) > handle.revision || changed)
      return refuse(
        "preview.stale",
        `Work moved to revision ${live.revision} before this could write. Read route:${handle.key.route} again and send its handle as input.work${draft.previewRef ? ", with a new plan's receipt id as input.previewRef" : ""}.`,
      );
  }
  return null;
}
const maxHomeWriteSeq = (db: CoreDb) =>
  Number(
    db
      .select({ s: sql<number>`coalesce(max(${homeWrite.seq}), 0)` })
      .from(homeWrite)
      .get()?.s ?? 0,
  );
const hasExactSucceededOpAttempt = (db: CoreDb, commandId: string, stepId: string) =>
  db
    .select({ id: opAttempt.id })
    .from(opAttempt)
    .where(
      and(
        eq(opAttempt.commandId, commandId),
        eq(opAttempt.id, stepId),
        eq(opAttempt.state, "succeeded"),
        sql`length(${opAttempt.evidenceSha}) = 64 AND ${opAttempt.evidenceSha} NOT GLOB '*[^0-9a-f]*'`,
      ),
    )
    .get() !== undefined;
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
  cell: RetirementCellSpec,
  ev: WriteEvidence,
  extraStep?: string,
) =>
  ev.kind === "op-attempt"
    ? (cell.stepId === undefined || cell.stepId === ev.stepId) &&
      typeof ev.stepId === "string" &&
      ev.stepId.trim().length > 0 &&
      (ev.stepId === extraStep || hasExactSucceededOpAttempt(db, draft.id, ev.stepId))
    : cell.stepId === undefined && findValidHomeWrite(db, draft, cell.work, ev) !== null;
function settleCells(
  db: CoreDb,
  draft: Draft,
  at: number,
  onFact?: FactCollector,
  extraStep?: string,
): ActionReceipt["retirements"] {
  const br = draft.boundRetirement;
  if (!br) return "none";
  if (
    draft.state === "succeeded" &&
    br.cells.some((c) => c.proof) &&
    br.cells.some(
      (c, i) => c.work.binding === "file" && !br.confirmed.some((e) => e.cellIndex === i),
    )
  )
    Object.assign(draft, {
      state: "incomplete",
      error: "The parameter step settled, but the settings write was not confirmed.",
      status: 409,
    });
  const proofs = new Map(
    draft.steps.filter((s) => s.state === "succeeded").map((s) => [s.id, evidenceFor(s)]),
  );
  const targets = br.cells.flatMap(({ proof, stepId, path }, cellIndex) => {
    if (!proof) return [];
    const step = draft.steps.find((s) => s.id === stepId);
    const state =
      proof === "refused" || step?.state === "failed" || step?.state === "cancelled"
        ? ("refused" as const)
        : (proofs.get(stepId ?? "")?.(proof) ?? ("unknown" as const));
    const states = Array.isArray(state) ? state : [state];
    if (
      stepId &&
      states.every((s) => s === "committed") &&
      !br.confirmed.some((c) => c.cellIndex === cellIndex)
    )
      br.confirmed.push({ cellIndex, evidence: { kind: "op-attempt", stepId } });
    return states.map((state, i) => ({
      path: states.length === 1 ? [...path] : [...path, "value", "values", i],
      state,
    }));
  });
  if (targets.length) draft.targets = targets;
  if (unsettled(draft)) return draft.retirements;

  const grouped = new Map<
    string,
    { key: WorkKey; consumedAt: number; paths: WorkPath[]; valueHashes: Sha256[] }
  >();
  for (const { cellIndex, evidence } of br.confirmed) {
    const cell = br.cells[cellIndex];
    if (!cell || !verifyWriteEvidence(db, draft, cell, evidence, extraStep)) continue;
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
  return grouped.size ? retireCells(db, draft, [...grouped.values()], at, onFact) : [];
}

function strand(
  db: CoreDb,
  draft: Draft,
  at: number,
  onFact?: FactCollector,
  extraEvidencedStepId?: string,
) {
  const mark = executeMark(db, draft.id);
  if (!mark || draft.state === "running") return;
  const bound = draft.boundRetirement?.cells.some((c) => c.proof);
  if (draft.state === "succeeded" && !mark.ran) {
    if (bound) Object.assign(draft, { state: "incomplete", error: blocked.stranded, status: 503 });
    else {
      delete draft.result;
      Object.assign(draft, { state: "unknown", error: blocked.stranded, status: 503 });
    }
  }
  draft.retirements =
    !bound &&
    !draft.boundRetirement?.confirmed.length &&
    draft.retirements === "undecided" &&
    draft.state === "unknown"
      ? "unrecorded"
      : settleCells(db, draft, at, onFact, extraEvidencedStepId);
  recordSuggestionsWaiting(db, draft);
  remark(db, draft, mark.ran);
}

export function makeWorkRoutes(): WorkRoutes["Service"] {
  const rules = new Map<string, Parameters<WorkRoutes["Service"]["register"]>[1]>();
  let derived: Parameters<WorkRoutes["Service"]["derive"]>[0] = () => undefined;
  const ruleOf = (route: string) => rules.get(route) ?? derived(route);
  return WorkRoutes.of({
    derive: (lookup) => void (derived = lookup),
    check: (route, doc, prior) => {
      if (route === SPACE_PROPOSALS_ROUTE)
        return new Refused({
          next: { kind: "again" },
          problem: "work.alternative-only",
          status: 409,
          message: "Stage spatial proposals on a design alternative revision.",
        });
      const rule = ruleOf(route);
      if (!rule)
        return new Refused({
          next: { kind: "again" },
          problem: "work.route-unknown",
          status: 409,
          message: `Nothing here declares '${route}' Work. It stays readable, but cannot be changed.`,
        });
      if (rule.closed)
        return new Refused({
          next: { kind: "again" },
          problem: "work.closed",
          status: 409,
          message: rule.closed,
        });
      const problem = introducedProblem(rule.problems, prior, doc);
      return problem
        ? new Refused({
            next: { kind: "again" },
            problem: "work.invalid",
            message: problemText(problem),
            status: 422,
          })
        : null;
    },
    read: (route, doc) => {
      const problems = ruleOf(route)?.problems ?? (() => []);
      return {
        doc: usableWork(problems, doc),
        problems: problems(doc).map((problem) => ({
          ...problem,
          stored: valueAt(doc, problem.path),
        })),
      };
    },
    defaults: (route) => ruleOf(route)?.defaults?.() ?? {},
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
    const executing = new Set<string>();
    const parked = new Map<string, Parked>();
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

    const proven = (evidence: { readonly sha256: Sha256 } | null) =>
      !evidence || !/^[0-9a-f]{64}$/.test(evidence.sha256)
        ? Effect.succeed(null)
        : blobs.stat(evidence.sha256).pipe(
            Effect.map((found) => (Option.isSome(found) ? evidence.sha256 : null)),
            Effect.orElseSucceed(() => null),
          );

    const witness = (requestId: string, outcome: AttemptOutcome) =>
      outcome.kind === "succeeded" ||
      outcome.kind === "failed" ||
      (outcome.kind === "cancelled" && !outcome.notDispatched)
        ? blobs
            .put(encoder.encode(canonicalJson({ requestId, outcome })), true)
            .pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null);

    const startedDispatch = new Set<string>();
    const signalledInFlight = new Set<string>();
    const signal = (step: Pick<Step, "id" | "via">) =>
      step.via ? (runners.get(step.via)?.cancel(step.id) ?? Effect.void) : fleet.cancel(step.id);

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
      const evidenceFields = (o: AttemptOutcome): Partial<Step> => {
        const ev = o as NativeStepEvidence;
        return {
          ...(ev.transport !== undefined ? { transport: ev.transport } : {}),
          ...(ev.touched !== undefined ? { touched: ev.touched } : {}),
          ...(ev.nativeEvidence !== undefined ? { nativeEvidence: ev.nativeEvidence } : {}),
          ...(ev.opReceipt !== undefined ? { opReceipt: ev.opReceipt } : {}),
          ...(ev.bridgeReply !== undefined ? { bridgeReply: ev.bridgeReply } : {}),
        };
      };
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
              : outcome.kind === "refused" || (via === "live" && !outcome.dispatched)
                ? row.draft.cancellationRequested
                  ? {
                      state: "cancelled",
                      error: "Cancelled before it was sent.",
                      status: CANCELLED,
                      notDispatched: true,
                    }
                  : { state: "failed", error: outcome.message, status: 409, notDispatched: true }
                : { ...unproven, error: outcome.message, ...evidenceFields(outcome) };
      if (via === "recovery" && next.state === "unknown") {
        if (!trusted) return false;
        const ev = evidenceFields(outcome);
        const existing = tx
          .select({ evidenceSha: opAttempt.evidenceSha })
          .from(opAttempt)
          .where(and(eq(opAttempt.commandId, id), eq(opAttempt.id, stepId)))
          .get();
        if (
          step.state === "unknown" &&
          existing?.evidenceSha === sha &&
          step.error === next.error &&
          sameJson(
            {
              touched: step.touched,
              nativeEvidence: step.nativeEvidence,
              opReceipt: step.opReceipt,
            },
            {
              touched: ev.touched,
              nativeEvidence: ev.nativeEvidence,
              opReceipt: ev.opReceipt,
            },
          )
        ) {
          return false;
        }
      }
      delete step.error;
      delete step.status;
      Object.assign(step, next);
      if (next.state !== "succeeded") blockPending(row.draft, blocked.failed);
      if (via === "recovery") blockPending(row.draft, blocked.restart);
      conclude(row.draft, executing.has(id));
      if (!owned(id))
        strand(
          tx,
          row.draft,
          at,
          onFact,
          next.state === "succeeded" && sha && trusted ? stepId : undefined,
        );
      save(tx, row, at, sha && trusted ? { step: stepId, sha } : undefined, onFact);
      return row.draft.state === "running";
    }

    interface Begun {
      readonly step: Step;
      readonly reviewed?: DocumentMark;
      readonly reviewedSince?: number;
      readonly intentSha: Sha256;
      readonly act: DocumentActTarget | null;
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

    const told = (answer: Dispatched, step: Step | undefined): Dispatched =>
      step?.state === "unknown" && answer.outcome.kind !== "unknown"
        ? {
            outcome: { kind: "unknown", dispatched: true, message: step.error ?? blocked.unproven },
            ranOn: null,
            evidence: null,
          }
        : answer;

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

    const runStep = (
      id: string,
      spec: {
        readonly key: string;
        readonly input: unknown;
        readonly requestId: string | undefined;
        readonly cells?: readonly RetirementCellSpec[];
        readonly route: StepRoute | Refused;
        readonly via?: string;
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
                next: { kind: "again" },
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
                next: { kind: "again" },
                problem: "step.duplicate",
                message: `Step ${stepId} was already sent; a step is never sent twice`,
                status: 409,
              });
            if (spec.cells?.length) {
              const cells = new Map(
                row.draft.boundRetirement?.cells.map((c) => [canonicalJson(c), c]),
              );
              for (const cell of spec.cells) {
                const bound = cells.get(canonicalJson(cell));
                if (!bound?.proof || bound.stepId)
                  return refuse(
                    "retirement.unbound",
                    "This step has no unspent proof for that Work cell",
                  );
                Object.assign(bound, { stepId });
              }
            }
            const { route } = spec;
            const stopped =
              book.refusal(row.draft.caller, "continue") ??
              cancellationRefusal(row.draft, "Cancelled before this step was sent.");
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
        next: { kind: "again" },
        problem: "step.unavailable",
        message: `This host has no runner for ${kind} steps`,
        status: 422,
      });

    const retire =
      (id: string): StepRunner["retire"] =>
      (cells, evidence) =>
        Effect.gen(function* () {
          if (!cells.length) return;
          const at = yield* Clock.currentTimeMillis;
          const err = yield* db
            .tx("journal.retire", (tx) => {
              const row = load(tx, id);
              if (
                !row ||
                !executing.has(id) ||
                (row.draft.state !== "running" && row.draft.state !== "unknown")
              )
                return refuse("action.settled", `Action ${id} is no longer running`);
              const br = row.draft.boundRetirement;
              if (!br) return refuse("retirement.unbound", "No Work cells were bound");
              if (!writeEvidenceSchema.safeParse(evidence).success)
                return refuse("retirement.unproven", "Invalid write evidence");
              const indices = new Map(br.cells.map((cell, i) => [canonicalJson(cell), i]));
              const seen = new Set(br.confirmed.map((entry) => entry.cellIndex));
              for (const cell of cells) {
                const cellIndex = indices.get(canonicalJson(cell));
                if (cellIndex === undefined || cell.proof)
                  return refuse("retirement.unbound", "This Work cell was not bound to the action");
                if (!verifyWriteEvidence(tx, row.draft, br.cells[cellIndex]!, evidence))
                  return refuse("retirement.unproven", "Write evidence could not be verified");
                if (seen.has(cellIndex)) continue;
                seen.add(cellIndex);
                br.confirmed.push({ cellIndex, evidence });
                if (evidence.kind === "home-write") recordClaimedHomeWrite(br, evidence.seq);
              }
              save(tx, row, at, undefined, onFact);
              return null;
            })
            .pipe(Effect.mapError(storage));
          if (err) return yield* err;
        });

    const stepRunner = (id: string): StepRunner => ({
      native: (step) =>
        runStep(id, {
          key: step.key,
          input: step.body,
          requestId: step.requestId,
          cells: step.cells,
          route: step.sessionId
            ? { session: step.sessionId }
            : new Refused({
                next: { kind: "again" },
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
          cells: step.cells,
          route: runner ? { runner } : unavailable(step.kind),
          via: step.kind,
          act: null,
        });
      },
      retire: retire(id),
    });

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
              next: { kind: "again" },
              problem: "step.not-found",
              message: `Action ${id} sent no step ${requestId}`,
              status: 404,
            });
          const { answer, sha } = yield* read;
          return yield* settleStep(id, requestId, answer, sha, "recovery");
        });
      return {
        retire: retire(id),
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

    const failureOf = (cause: Cause.Cause<Refused>) => {
      const error = Cause.squash(cause);
      return error instanceof Refused
        ? error
        : new Refused({
            next: { kind: "internal" },
            problem: "command.defect",
            message: `The command failed unexpectedly: ${String(error)}`,
            status: 500,
          });
    };

    interface Parked {
      readonly exit: Exit.Exit<CommandRunResult, Refused>;
      readonly ran: boolean;
      readonly recover: Effect.Effect<CommandRunResult, Refused> | null;
    }
    const finish = (id: string, park: Parked) =>
      Effect.gen(function* () {
        const { exit, ran } = park;
        const at = yield* Clock.currentTimeMillis;
        yield* db
          .tx("journal.execute-settle", (tx) => {
            executing.delete(id);
            parked.delete(id);
            const row = load(tx, id);
            if (!row || (row.draft.state !== "running" && row.draft.state !== "unknown"))
              return null;
            const { draft } = row;
            conclude(draft);
            if (Exit.isFailure(exit) && draft.state === "succeeded") {
              const failure = failureOf(exit.cause);
              const cancelled = draft.cancellationRequested === true;
              const landed = draft.steps.length > 0;
              delete draft.result;
              Object.assign(draft, {
                state: landed ? "incomplete" : cancelled ? "cancelled" : "failed",
                error: failure.message,
                status: cancelled ? CANCELLED : failure.status,
                ...(landed ? { result: failure.result ?? null } : { notDispatched: true }),
              });
            }
            if (
              draft.state === "succeeded" &&
              Exit.isSuccess(exit) &&
              exit.value.result !== undefined
            )
              draft.result = exit.value.result;
            if (draft.state === "succeeded" && Exit.isSuccess(exit) && exit.value.stagedPlan)
              draft.stagedPlan = exit.value.stagedPlan;
            draft.retirements = settleCells(tx, draft, at, onFact);
            recordSuggestionsWaiting(tx, draft);
            remark(tx, draft, ran);
            save(tx, row, at, undefined, onFact, Exit.isSuccess(exit) ? "verified" : "interrupted");
            if (draft.state === "unknown") parked.set(id, park);
          })
          .pipe(Effect.mapError(storage));
        yield* announce([id]);
      });

    const uncertain = (id: string) =>
      db
        .read((tx) => load(tx, id)?.draft.steps.some((step) => step.state === "unknown") === true)
        .pipe(Effect.orElseSucceed(() => false));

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
        const failed =
          Exit.isFailure(park.exit) && failureOf(park.exit.cause).problem === "step.unknown";
        return yield* finish(id, failed ? { ...park, exit: Exit.succeed({}) } : park);
      }).pipe(
        Effect.ensuring(Effect.sync(() => executing.delete(id))),
        Effect.catchCause((cause) =>
          Effect.logError(`journal: command ${id} recovery stopped`, cause),
        ),
      );

    const interrupted = new Refused({
      next: { kind: "again" },
      problem: "command.interrupted",
      message: "The command's run was interrupted before it finished.",
      status: 503,
    });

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
            const recovered = yield* Effect.exit(restore(recover));
            if (Exit.isSuccess(recovered)) exit = recovered;
          }
          yield* finish(id, { exit, ran, recover });
        }),
      ).pipe(
        Effect.ensuring(Effect.sync(() => parked.has(id) || executing.delete(id))),
        Effect.catchCause((cause) => Effect.logError(`journal: command ${id} run stopped`, cause)),
      );

    const read: ActionJournal["Service"]["read"] = (query) =>
      db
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
            .all()
            .map(({ json }) => asReceipt(parseDraft(json))),
        )
        .pipe(Effect.orDie);

    const recoverIntent: ActionJournal["Service"]["recover"] = (id, intentSha, caller, options) =>
      Effect.gen(function* () {
        const prior = yield* db
          .read((tx) => replayOf(tx, id, intentSha, caller))
          .pipe(Effect.mapError(storage));
        if (prior?.kind === "refused") return yield* prior.refused;
        if (prior) return asReceipt(prior.draft);
        const fence = yield* db.fence.pipe(Effect.mapError(storage));
        if (!fence.open)
          return yield* new Refused({
            next: { kind: "again" },
            problem: "journal.discarded",
            message: fence.reason,
            status: 409,
            mayHaveRun: true,
          });
        const bad = checkResendTimestamp(
          id,
          options,
          yield* Clock.currentTimeMillis,
          fence.discardedAt,
        );
        return bad ? yield* bad : null;
      });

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
        const prior = yield* recoverIntent(id, intentSha, caller, options);
        if (prior) return yield* answer(prior);

        const requested =
          isRecord(input) && typeof input.previewRef === "string"
            ? input.previewRef
            : options?.previewRef;
        const bound = yield* cmd
          .bind(input, {
            by,
            requestId: by.requestId,
            admissionId: id,
            ...(options?.target !== undefined ? { target: options.target } : {}),
            previewRef: requested,
            incarnation: db.incarnation,
            readReceipts: read,
          })
          .pipe(Effect.provideService(RequestIdentity, by));

        const at = yield* Clock.currentTimeMillis;
        const agent = agentOf(caller);
        const runRef = agent?.run ? runKey(agent.run) : null;
        const cells = retirementCellsSchema.safeParse(bound.retirementCells ?? []);
        if (!cells.success)
          return yield* refuse("retirement.invalid-cell", cells.error.message, 422);
        const previewRef = bound.previewRef;
        const claims: Claim[] = [...bound.claims];
        if (
          bound.previewRef &&
          !claims.some((c) => c.kind === "receipt" && c.id === bound.previewRef)
        ) {
          claims.push({ kind: "receipt", id: bound.previewRef });
        }
        const draft: Draft = {
          id,
          ...(by.runId && { runId: by.runId }),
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
          prepared: { state: "unprepared" },
          recovery: [],
          retirements: cells.data.length ? "undecided" : "none",
          ...(bound.extraSuggestionsWaiting
            ? { extraSuggestionsWaiting: bound.extraSuggestionsWaiting }
            : {}),
          ...(previewRef !== undefined ? { previewRef } : {}),
          state: "running",
          steps: [],
        };
        const admitted = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const result = yield* db
              .tx("journal.execute", (tx) => {
                const replay = replayOf(tx, id, intentSha, caller);
                if (replay) return replay;
                const refused =
                  book.refusal(caller, "admit") ??
                  claimConflict(tx, draft.claims) ??
                  workRefusal(tx, draft) ??
                  (draft.previewRef && load(tx, draft.previewRef)?.draft.stagedPlan?.settlement
                    ? refuse("preview.stale", "This plan already settled. Inspect its receipt.")
                    : null);
                if (refused) return { kind: "refused" as const, refused };
                if (cells.data.length) {
                  draft.boundRetirement = {
                    mode: "tokens",
                    admittedHomeWriteSeq: maxHomeWriteSeq(tx),
                    cells: cells.data.map((cell) => ({
                      ...cell,
                      valueHash: cell.valueHash as Sha256,
                    })),
                    confirmed: [],
                  };
                }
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

    const activeRuns = new Map<() => void, Caller>();
    const cancelRun = (run: { readonly thread: string; readonly turn: string }) =>
      Effect.gen(function* () {
        const family = book.family(run);
        for (const [stop, caller] of activeRuns) {
          const agent = agentOf(caller);
          if ([agent?.run, agent?.root].some((ref) => ref && family.has(runKey(ref)))) stop();
        }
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
        for (const [id, park] of [...parked]) {
          if (executing.has(id)) continue;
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
          if (attempt.state !== "open" && FiberMap.hasUnsafe(live, attempt.commandId)) continue;
          if (owned(attempt.commandId)) continue;
          const at = yield* Clock.currentTimeMillis;
          if (attempt.state === "pending") {
            yield* db.tx("journal.recover-unsent", (tx) => {
              const row = load(tx, attempt.commandId);
              if (!row || row.draft.state !== "running") return;
              blockPending(row.draft, blocked.restart);
              conclude(row.draft);
              strand(tx, row.draft, at, onFact);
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
            const outcome = yield* runner.opState(step.id);
            answer = { outcome, sha: yield* proven(yield* witness(step.id, outcome)) };
          } else {
            if (!session || (sessionId !== undefined && session !== sessionId)) continue;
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
            conclude(row.draft);
            strand(tx, row.draft, at, onFact);
            save(tx, row, at, undefined, onFact);
          });
          yield* announce([id]);
        }
      }).pipe(Effect.orDie);

    const journal = ActionJournal.of({
      execute,
      recover: recoverIntent,
      wait,
      read,
      cancel: (id) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const hit = yield* db
            .tx("journal.cancel", (tx) => {
              const row = load(tx, id);
              if (!row) return null;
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
          if (!hit)
            return yield* refuse("action.unknown", `Action '${id}' has no admitted receipt`, 404);
          yield* Effect.forEach(hit.inFlight, signal, { concurrency: "unbounded", discard: true });
          yield* announce([id]);
          return {
            receipt: asReceipt(hit.receipt),
            signalled: hit.inFlight.length + hit.queued > 0 || executing.has(id),
          };
        }),

      cancelRun,
      reconcile,
    });

    const registry = RunRegistry.of({
      onStop: (caller, stop) => {
        if (book.refusal(caller, "admit")) stop();
        else activeRuns.set(stop, caller);
        return () => activeRuns.delete(stop);
      },
      open: (run, ancestors, stopRequested) =>
        Effect.suspend(() => {
          book.open(run, ancestors, stopRequested);
          return stopRequested ? Effect.asVoid(cancelRun(run)) : Effect.void;
        }),
      apply: (event) =>
        Effect.suspend(() => {
          if (event.type === "stop-requested") book.stop(event);
          else book.end(event, event.reason);
          const ends = event.type === "stop-requested" || event.reason !== "completed";
          return ends ? Effect.asVoid(cancelRun(event)) : Effect.void;
        }),
      assertRunAdmission: Effect.fn("RunRegistry.assertRunAdmission")(
        function* (caller, admissionId) {
          const refusal = book.refusal(caller, "admit");
          if (refusal) return yield* refusal;
          if (admissionId === undefined) return;
          const row = yield* db.read((tx) => load(tx, admissionId)).pipe(Effect.mapError(storage));
          if (!row) return yield* notFound(admissionId);
          if (row.draft.state !== "running" || !executing.has(admissionId))
            return yield* refuse("action.settled", `Action ${admissionId} is no longer running`);
          const stopped = cancellationRefusal(row.draft, "Cancelled before the file was written.");
          if (stopped) return yield* stopped;
        },
      ),
    });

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
                const stored = readWork(tx, key);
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
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          const stored = yield* db.read((tx) => readWork(tx, key)).pipe(Effect.mapError(storage));
          yield* (yield* FeedDeps).consume(workInput(key, stored.revision, stored.doc));
          const read =
            stored.id === null
              ? { doc: null, problems: [] }
              : workRoutes.read(key.route, stored.doc);
          return { ...read, stored: stored.doc, revision: stored.revision };
        }),
      history: (key) =>
        Effect.gen(function* () {
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          return yield* db
            .read((tx) => workHistory(tx, readWork(tx, key)))
            .pipe(Effect.mapError(storage));
        }),
      list: db.read((tx) => listWorks(tx)).pipe(Effect.mapError(storage)),
      landedMoves: db.read((tx) => landedMoves(tx)).pipe(Effect.mapError(storage)),
    });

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

    const publish = (
      label: string,
      puts: ReadonlyArray<{ readonly key: WorkKey; readonly update: WorkPut }>,
      by: Writer,
      adoption?: WorkAdoption,
    ) =>
      guarded(label, by, (tx, caller, at) => {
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
        const before = puts.map(({ key }) => readWork(tx, key).revision);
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

    const restore = (restores: ReadonlyArray<WorkRestore>, by: Writer) =>
      guarded("work.undo", by, (tx, caller, at) => {
        const stored = restoreWorks(tx, restores, caller, workRoutes, at, consuming(tx));
        if (stored instanceof Refused) return stored;
        return stored.map(({ doc, revision }, i) => {
          const key = restores[i]!.key;
          published(tx, key, revision, at);
          return { key, doc, revision };
        });
      });

    const workWrite = WorkWrite.of({
      put: (key, update, by) =>
        publish("work.put", [{ key, update }], by).pipe(
          Effect.map(([written]) => ({ doc: written!.doc, revision: written!.revision })),
        ),
      putAll: (puts, by, adoption) => publish("work.put-all", puts, by, adoption),
      undo: (key, by, options) =>
        restore(
          [
            {
              key,
              expectedRevision: options?.expectedRevision,
              revisions: options?.restoreOf === undefined ? undefined : [options.restoreOf],
              inverse: options?.inverse,
            },
          ],
          by,
        ).pipe(Effect.map(([written]) => ({ doc: written!.doc, revision: written!.revision }))),
      undoAll: restore,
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

    yield* Stream.runForEach(verifier.runs, registry.apply).pipe(Effect.forkScoped);
    yield* reconcile().pipe(Effect.forkScoped);

    return Context.make(ActionJournal, journal).pipe(
      Context.add(RunRegistry, registry),
      Context.add(WorkRead, workRead),
      Context.add(WorkWrite, workWrite),
    );
  });

export const journalLayer = () => Layer.effectContext(makeJournal());
export const workRoutesLayer = Layer.sync(WorkRoutes, makeWorkRoutes);
