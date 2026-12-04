import { documentKeySchema } from "@pe/agent-contracts";
import type { ActionExecution, AttemptHost } from "@pe/host-internal/action-execution";
import type { HostInputContext } from "./input-context.ts";
import type {
  CommandContext,
  CommandBinding,
  CommandExecutor,
  RecordedOutcome,
} from "@pe/host-internal/command-executor";
import { claimRejected, type CommandEnvironment } from "./command-executor.ts";
import {
  CommandRejected,
  StepFailure,
  bindingStep,
  io,
  refused,
} from "@pe/host-internal/command-executor";
import { journalSnapshotSchema, readJournalSnapshot } from "./journal-snapshot.ts";
import { recordRead, writeAct } from "./read-fences.ts";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { commandCatalogAxes } from "@pe/agent-contracts/command-axes";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";

const noRetirementRecord =
  "Work retirement was not recorded with the action answer; staged Work was preserved";
const recoveredOnly = "A recovered action only retires its Work; submit a new action for the rest";
/** The load's verdict on a row it found running: its attempt never reached its own exit. */
const interruptedOutcome = "Host restarted before the executor recorded an outcome";
/** What a recovered row says once every step is answered and its retirement is still owed. */
const retirementPending =
  "Revit answered every step in that session, and each step's report says what it did there; the host restarted before this action's follow-up (such as retiring its Work) ran, and nothing here says whether that session's changes were saved";
/** A recorded proven effect: a succeeded file step, or a succeeded native step that dispatched. */
const provenOutcomes = (steps: readonly ActionStep[]) =>
  steps.flatMap((step): RecordedOutcome[] =>
    step.state === "succeeded" &&
    (step.kind === "file" || (step.kind === "native" && step.dispatchedAt))
      ? [{ kind: step.kind, key: step.key, input: step.input, result: step.result }]
      : [],
  );
const declareRetirements = (
  executor: CommandExecutor | undefined,
  row: Pick<ActionReceipt, "prepared" | "input">,
  steps: readonly ActionStep[],
) => {
  if (!executor?.retire || row.prepared.state !== "ready") throw Error(noRetirementRecord);
  return actionRetirementsSchema.parse(
    executor.retire(
      executor.prepared.parse(structuredClone(row.prepared.value)),
      structuredClone(provenOutcomes(steps)),
      structuredClone(row.input),
    ),
  );
};
/** Only a recorded completion of the same scope, for a path its own input named, discharges a stored retirement. */
function owedRetirements<W>({
  steps,
  retirements,
}: {
  steps: readonly ActionStep[];
  retirements: readonly { work: W; route: string; paths: WorkPath[] }[] | string;
}) {
  if (typeof retirements === "string") return [];
  const pathKey = (work: unknown, route: string, path: WorkPath) =>
    canonicalRouteInput([work, route, path]);
  const fulfilled = new Set(
    steps.flatMap((step) => {
      if (step.state !== "succeeded" || step.kind !== "publication" || step.key !== "work.retire")
        return [];
      const scope = actionRetirementsSchema.safeParse([step.input]).data?.[0];
      if (
        !scope ||
        !step.result ||
        typeof step.result !== "object" ||
        !("fulfilled" in step.result)
      )
        return [];
      const completion = actionRetirementsSchema.safeParse([
        { ...scope, paths: step.result.fulfilled },
      ]).data?.[0];
      const declared = new Set(scope.paths.map((path) => canonicalRouteInput(path)));
      return (
        completion?.paths
          .filter((path) => declared.has(canonicalRouteInput(path)))
          .map((path) => pathKey(scope.work, scope.route, path)) ?? []
      );
    }),
  );
  return retirements.flatMap(({ work, route, paths }) => {
    const owed = paths.filter((path) => !fulfilled.has(pathKey(work, route, path)));
    return owed.length ? [{ work, route, paths: owed }] : [];
  });
}

const retirementRecorded = ({ steps, retirements }: Pick<ActionReceipt, "steps" | "retirements">) =>
  Array.isArray(retirements) &&
  owedRetirements({ steps, retirements }).length === 0 &&
  steps.some(
    (step) =>
      step.state === "succeeded" && step.kind === "publication" && step.key === "work.retire",
  );

function retirementDeclarationFailure(stepInput: { stepId?: string }, error: unknown): ActionStep {
  return {
    id: randomUUID(),
    kind: "publication",
    key: "work.retirement-declaration",
    input: stepInput,
    state: "failed",
    error: messageOf(error),
    status: 503,
  };
}
// A row key is any command's: widen the catalog so an uncatalogued key reads undefined.
const catalogAxes: Readonly<Record<string, { readonly effect: string }>> = commandCatalogAxes;
import { validateNativeInput } from "./native-input.ts";
import type { ReadOwner } from "./reads/read-ownership.ts";
import { bindActionDispatch, type DispatchRefusal } from "./action-dispatch.ts";
import { open, readdir } from "node:fs/promises";
import { stateDirectory } from "@pe/host-contracts/service-identity";
import {
  stateKind,
  read as readStoredFile,
  StateRejected,
  createStateCache,
  fenceKind,
  updateFence,
  updateState,
} from "@pe/host-contracts/kinds";
const decodeJournal = (bytes: Buffer) => {
  const snapshot = readJournalSnapshot(bytes);
  if (!snapshot || (snapshot.dropped && !snapshot.receipts.length && !snapshot.mappings.length))
    throw Error("Action journal contains no current-format rows");
  return { snapshot, size: bytes.length, needsNewline: bytes.at(-1) !== 0x0a };
};
class JournalChanged extends Error {}
export const journalKind = fenceKind({
  schema: z.strictObject({
    snapshot: journalSnapshotSchema,
    size: z.int().nonnegative(),
    needsNewline: z.boolean(),
  }),
  parseBytes: decodeJournal,
  place: (_name: string) => "Action journal",
  segments: (name: string) => [name],
});
const outputKind = stateKind({
  schema: z.unknown(),
  place: (_id: string, ..._parts: string[]) => "Action outputs",
  segments: (id: string, ...parts: string[]) => [
    "action-outputs",
    createHash("sha256").update(id).digest("hex"),
    ...parts,
  ],
});
/**
 * K2: a captured `sourceBundle` is stored once, as `bundles/<sha256>.json` in the action's output
 * store. Journal lines and exports carry `{ sha256 }` in its place, and a load swaps the bytes back.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const swapBundles = (value: unknown, swap: (bundle: Record<string, unknown>) => unknown): unknown =>
  Array.isArray(value)
    ? value.map((item) => swapBundles(item, swap))
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            key === "sourceBundle" && isRecord(item) ? swap(item) : swapBundles(item, swap),
          ]),
        )
      : value;
const canonicalHash = (value: unknown) =>
  createHash("sha256").update(canonicalRouteInput(value)).digest("hex");
const actionIntentHash = ({
  key,
  target,
  input,
}: Pick<ActionReceipt, "key" | "target" | "input">) => canonicalHash({ key, target, input });
/** Compaction runs once the file holds twice what its last compaction wrote, and at least this. */
const COMPACT_BYTES = 1 << 20;
import { dirname, join, relative, win32 } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Demand, type DemandValue } from "@pe/runtime";
import { withInvocationContext } from "@pe/runtime/context";
import { Cause, Effect, Exit, FiberMap, type Fiber } from "effect";
import type { CausalParentId } from "../../../packages/agent-contracts/src/route-kernel-page.ts";
import type { RequestIdentityData, ValidatedOwner } from "@pe/host-internal/request-contracts";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { z } from "zod";
import {
  canonicalRouteInput,
  sameCaller,
  parseContributionKey,
  actionReceiptSchema,
  executableActionReceiptSchema,
  actionRetirementsSchema,
  persistActionReceipt,
  persistReceipt,
  actionStepSchema,
  touchedSchema,
  observedSchema,
  actionAdmissionSchema,
  type ActionAdmission,
  type Consumed,
  type Claim,
  type WorkKey,
  type RouteStatePatch,
  editableCells,
  type Command,
  type ExecutionTarget,
  type WorkHandle,
  workBinding,
  workHandleSchema,
  workKey,
  cellPatches,
  type CellLike,
  type WorkPath,
  type ActionStep,
  type Basis,
  type Caller,
  type DocumentActTarget,
  type DocumentKey,
  sameOpenFence,
  type ActionReceipt,
  type ExecutableActionReceipt,
  receiptSchema,
  receiptBodySchema,
  receiptJoinSchema,
  receiptQuerySchema,
  receiptStampSchema,
  receiptMatches,
  type Receipt,
  type ReceiptFact,
  type ReceiptJoin,
  type ReceiptQuery,
  type ReceiptReader,
  type ReceiptStamp,
} from "@pe/agent-contracts";
import { commands } from "@pe/mcps/product-actions";
import {
  live,
  originOf,
  assertRunAdmission,
  commandCheckpoint,
  subscribeRunChanges,
  validateFootprintCaller,
  retainActionCaller,
  pagePressOf,
  type PanePress,
  readsOnly,
} from "./control.ts";
import { sourceBundleSchema } from "./operation-script.ts";
import { scriptSourceBundleRevision } from "@pe/host-contracts/script-revision";
import { Refused } from "@pe/host-internal/refused";
import { computeBridgeSessionId } from "@pe/host-contracts/contracts";

function matchesPanePress(
  press: PanePress,
  action: Pick<ActionReceipt, "id" | "key" | "input" | "target">,
) {
  if (
    action.id !== press.actionId ||
    action.key !== "scripting.execute" ||
    action.input.sourcePath !== parseContributionKey(press.script)?.path ||
    action.input.scriptContent != null ||
    canonicalRouteInput(action.target) !== canonicalRouteInput(press.target)
  )
    return false;
  const bundle = sourceBundleSchema.safeParse(action.input.sourceBundle).data;
  return !!bundle && scriptSourceBundleRevision(bundle) === press.sourceRevision;
}

/** Who crossed and why it was admitted: host-minted, stamped on the receipt beside the admission. */
export type Crossing = {
  readonly caller: Caller;
  readonly basis: Basis | null;
  /** The submitting request's id: the owned attempt's causal parent, never its context. */
  readonly parent?: string;
  /** The caller says an earlier send of this admission may have arrived (`ADMISSION_RESEND_HEADER`). */
  readonly resent?: boolean;
  readonly sentAt?: string;
};

const messageOf = (error: unknown) =>
  error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
/** Every step answered without reaching its owner; vacuously true for no steps. */
const undispatched = (steps: readonly ActionStep[]) =>
  steps.every(
    (step) =>
      !step.dispatchedAt &&
      (step.state === "failed" || step.state === "cancelled") &&
      step.notDispatched === true,
  );
/**
 * K1b: a reply about the model settles a step forever, so recovery asks only a step without one.
 * An `unknown` step is asked whatever it carries; a bridge step was dispatched, and its reply counts
 * only with a valid `touched`. The SDK lane stamps dispatch after its answer, so no stamp is no proof.
 */
const unanswered = (step: ActionStep) =>
  step.state === "unknown" || (step.transport === "bridge" && step.bridgeReply !== "touched");
/** A connect may recover a receipt even when its document has closed or changed keys. */
async function targetsSession(row: ActionReceipt, session: string) {
  if (row.target.kind === "session" && row.target.session === session) return true;
  for (const { process } of row.steps) {
    if (
      process &&
      (await computeBridgeSessionId({
        processId: process.pid,
        processStartUtcUnixMs: Date.parse(process.processStartUtc),
      })) === session
    )
      return true;
  }
  return false;
}
/** Only native terminal evidence can clear a possible document write. */
const effected = (step: ActionStep) =>
  step.kind !== "publication" &&
  (step.kind === "native"
    ? (!("touched" in step) ||
        !step.touched ||
        ["wrote", "unauthorized", "unknown", "restoreFailed"].includes(step.touched.kind)) &&
      !("notDispatched" in step && step.notDispatched)
    : step.state === "succeeded");
// K3: a cancel settles incomplete only on evidence of a write. Unlike `effected`, a step with no touched
// report (an SDK step, a 499 before a runner saw it) is not evidence; `touched` decides when present.
const wroteBefore = (step: ActionStep) =>
  step.kind !== "publication" &&
  ("touched" in step && step.touched
    ? ["wrote", "unauthorized", "unknown", "restoreFailed"].includes(step.touched.kind)
    : step.state === "succeeded");
// Only a running action holds a claim (K1a, K1c): every terminal state ends it, except a plan's
// `receipt` (claimsOf). A live Revit's year is guarded by the SDK, which refuses a start beside a
// live session row before it dispatches.
const holdsClaims = (row: ActionReceipt) => row.state === "running";
const patchSnapshot = (snapshot: unknown, patch: RouteStatePatch): void => {
  if (!snapshot || typeof snapshot !== "object" || !patch.path.length) return;
  let parent = snapshot as Record<string | number, unknown>;
  for (const segment of patch.path.slice(0, -1)) {
    const child = parent[segment];
    if (!child || typeof child !== "object") parent[segment] = {};
    parent = parent[segment] as Record<string | number, unknown>;
  }
  const key = patch.path.at(-1);
  if (key === undefined) throw Error("A Work patch must name a field");
  if (patch.value === undefined) delete parent[key];
  else parent[key] = structuredClone(patch.value);
};
/** One path writes the other when either is a prefix of the other. */
const overlaps = (a: readonly (string | number)[], b: readonly (string | number)[]) =>
  a.slice(0, b.length).every((part, i) => part === b[i]) ||
  b.slice(0, a.length).every((part, i) => part === a[i]);
const valueAt = (root: unknown, path: WorkPath): unknown =>
  path.reduce<unknown>(
    (value, segment) =>
      value && typeof value === "object"
        ? (value as Record<string | number, unknown>)[segment]
        : undefined,
    root,
  );
/** Wildcards keep dictionary membership in the projection, including added/deleted keys. */
const project = (
  document: unknown,
  paths: readonly (readonly (string | number)[])[],
): unknown[] => {
  const at = (value: unknown, path: readonly (string | number)[]): unknown => {
    if (!path.length) return value;
    if (!value || typeof value !== "object") return null;
    const [head, ...tail] = path;
    if (head === "*")
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, at(child, tail)]),
      );
    return at((value as Record<string, unknown>)[String(head)], tail);
  };
  return paths.map((path) => at(document, path));
};
const selectDocument = (document: unknown, paths: readonly WorkPath[]) => {
  const wanted = (path: WorkPath) =>
    paths.filter((pattern) =>
      path.every((part, i) => i < pattern.length && (pattern[i] === "*" || pattern[i] === part)),
    );
  const visit = (value: unknown, path: WorkPath): unknown => {
    const matching = wanted(path);
    if (matching.some((pattern) => pattern.length === path.length)) return value;
    if (!value || typeof value !== "object") return undefined;
    const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
    for (const [key, child] of Object.entries(value)) {
      const at = [...path, Array.isArray(value) ? Number(key) : key];
      if (wanted(at).length) (result as Record<string, unknown>)[key] = visit(child, at);
    }
    return result;
  };
  return z.json().parse(JSON.parse(JSON.stringify(visit(document, []) ?? {})));
};
const selectedEdits = (document: unknown, paths: readonly WorkPath[]) =>
  editableCells(document, paths)
    .filter(({ cell }) => cell.edit != null)
    .map(({ path, cell }) => ({ path, edit: cell.edit }))
    .sort((a, b) => canonicalRouteInput(a.path).localeCompare(canonicalRouteInput(b.path)));

const pathInside = (root: string, path: string) => {
  const relative = win32.relative(win32.resolve(root), win32.resolve(path));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative))
  );
};
const effectsOverlap = (a: ActionReceipt["effects"], b: ActionReceipt["effects"]) =>
  a.some((x) =>
    b.some((y) => {
      // ponytail: a document effect names no session (ADR 0060), so a session act waits behind every
      // running document act. Join the roster here if two Revits ever need to run them side by side.
      if (
        (x.kind === "document" && y.kind === "session") ||
        (x.kind === "session" && y.kind === "document")
      )
        return true;
      if (x.kind === "member" && y.kind === "member" && x.pod === y.pod && x.path === y.path)
        return true;
      const xPath =
        x.kind === "member"
          ? x.location
          : x.kind === "file" || x.kind === "directory"
            ? x.path
            : undefined;
      const yPath =
        y.kind === "member"
          ? y.location
          : y.kind === "file" || y.kind === "directory"
            ? y.path
            : undefined;
      if (xPath && yPath)
        return x.kind === "directory"
          ? pathInside(xPath, yPath) || (y.kind === "directory" && pathInside(yPath, xPath))
          : y.kind === "directory"
            ? pathInside(yPath, xPath)
            : win32.relative(xPath, yPath) === "";
      if (
        (x.kind === "member" && !x.location && (y.kind === "file" || y.kind === "directory")) ||
        (y.kind === "member" && !y.location && (x.kind === "file" || x.kind === "directory"))
      )
        return true;
      return canonicalRouteInput(x) === canonicalRouteInput(y);
    }),
  );

/** Fibers by key in the journal Layer's scope; a fork under a running key joins it, never replaces it. */
export type FiberOwner = {
  readonly map: FiberMap.FiberMap<string, unknown, unknown>;
  readonly fork: (
    key: string,
    effect: Effect.Effect<unknown, unknown, AttemptHost>,
  ) => Fiber.Fiber<unknown, unknown>;
};
/** Attempts by action id and op.cancel sends by step id: never one map, so neither key reaches the other. */
export type Owners = { readonly attempts: FiberOwner; readonly cancels: FiberOwner };
const joined = (fiber: Fiber.Fiber<unknown, unknown>) =>
  new Promise<Exit.Exit<unknown, unknown>>((resolve) => fiber.addObserver(resolve));
/** Rule 14: the journal owns the attempt; the submitting request is only its causal parent. */
const ownerIdentity = (row: ActionReceipt, parent?: string): RequestIdentityData => {
  const identity = admittedRequestIdentity(
    row.caller,
    row.target.kind === "document"
      ? { documentKey: row.target.key, bridgeSessionId: row.target.session }
      : row.target.kind === "session"
        ? { bridgeSessionId: row.target.session }
        : {},
  );
  return Object.freeze({
    ...identity,
    ownership: Object.freeze({
      ...identity.ownership,
      owner: row.id as ValidatedOwner,
      causalParent: parent as CausalParentId | undefined,
    }),
  });
};
/** A step whose effect returned but whose `check` threw; live and recovery reads share it (K1b). */
export const checkFailure = (error: unknown, result: unknown): DispatchFailure =>
  error instanceof StepFailure && error.outcome !== "refused"
    ? failure(error)
    : {
        state: "failed",
        error: messageOf(error),
        status: 409,
        evidence: { result: structuredClone(result) },
      };
/** The bridge answers a cancelled request 499 (BridgeOperationExceptions.CancelledStatusCode). */
const CANCELLED_STATUS = 499;
type DispatchFailure =
  | Pick<
      Extract<ActionReceipt, { state: "failed" }>,
      "state" | "error" | "status" | "nativeOutcome" | "issues" | "notDispatched" | "evidence"
    >
  | Pick<
      Extract<ActionReceipt, { state: "unknown" }>,
      "state" | "error" | "status" | "nativeOutcome" | "issues" | "evidence"
    >
  | Pick<
      Extract<ActionReceipt, { state: "cancelled" }>,
      "state" | "error" | "status" | "notDispatched"
    >;
/** One error's step-level answer: refused before dispatch, cancelled, or uncertain. */
const failure = (error: unknown): DispatchFailure => {
  if (error instanceof ActionIncomplete)
    return {
      state: "failed",
      error: error.message,
      status: 409,
      notDispatched: true,
      evidence: { result: error.result },
    };
  // CommandRejected is raised only on the host, before the step's own native send (the script door's send is its
  // last statement; bridge and SDK paths raise StepFailure). That is why it may settle as notDispatched (D38).
  if (error instanceof CommandRejected)
    return { state: "failed", error: error.message, status: error.status, notDispatched: true };
  if (error instanceof StepFailure) {
    const detail = {
      error: error.message,
      status: error.status,
      ...(error.result === undefined ? {} : { evidence: { result: error.result } }),
      ...(error.details?.nativeOutcome ? { nativeOutcome: error.details.nativeOutcome } : {}),
      ...(error.details?.issues ? { issues: [...error.details.issues] } : {}),
    };
    if (error.outcome === "refused")
      return error.status === CANCELLED_STATUS
        ? { state: "cancelled", error: error.message, status: error.status, notDispatched: true }
        : { ...detail, state: "failed", notDispatched: true };
    if (error.outcome === "cancelled")
      return { state: "cancelled", error: error.message, status: error.status };
    return { ...detail, state: error.outcome === "failed" ? "failed" : "unknown" };
  }
  const problem = error as { message?: string; statusCode?: number } | null;
  // A thrown value's own spelling and flags are not independent evidence of a completed effect.
  return {
    state: "unknown",
    error: problem?.message ?? String(error),
    status: problem?.statusCode ?? 503,
  };
};

const interruptedSteps = (steps: readonly ActionStep[]): ActionStep[] =>
  steps.map((step) =>
    step.state === "running"
      ? {
          ...step,
          state: "unknown",
          error: "Execution ended without a durable step outcome",
          status: 503,
        }
      : step,
  );

export class ActionIncomplete extends Error {
  constructor(
    message: string,
    readonly result: unknown,
  ) {
    super(message);
  }
}

/** What ended an attempt: its executor returned or threw, recovery read receipts, or the host stopped. */
type SettleCause =
  | { kind: "returned"; result: unknown }
  | { kind: "threw"; error: unknown }
  | { kind: "recovered" }
  | { kind: "interrupted" };
/** A terminal state and its fields; every caller parses the whole receipt against the schema. */
type Settled = { state: Exclude<ActionReceipt["state"], "running"> } & Record<string, unknown>;
// ponytail: a result names its picture by convention (`capture.sha256`, or a taking's `capture.sha`).
// A command that declares `emits` replaces this when the first command keeps a reading.
const pictureSha = z.string().regex(/^[0-9a-f]{64}$/);
const producedPicture = z.object({
  capture: z.union([
    z.object({ sha256: pictureSha, sha: z.undefined().optional() }),
    z.object({ sha: pictureSha, sha256: z.undefined().optional() }),
  ]),
});

/**
 * The one terminal decision for an attempt, from its preparation, its recorded steps, and what ended
 * it. Every effect is a recorded step, so:
 * - an uncertain step is never hidden: the attempt is unknown and nothing redispatches it;
 * - cancelled is a settled answer, never a rollback claim, and only with no evidence of a write (`wroteBefore`);
 * - a known succeeded effect is never erased: a later failure makes the attempt incomplete;
 * - a native terminal that proves no remaining change keeps a later refusal known;
 * - with no effect, a failure is failed, and not dispatched only when no step reached its owner.
 * `null` means recovery proved nothing new and the attempt keeps its state.
 */
function settle(
  prepared: boolean,
  steps: readonly ActionStep[],
  cause: SettleCause,
): Settled | null {
  const thrown = cause.kind === "threw" ? failure(cause.error) : undefined;
  const reason =
    thrown ??
    (cause.kind === "interrupted" ? { error: interruptedOutcome, status: 503 } : undefined);
  const uncertain = steps.find((step) => step.state === "unknown" || step.state === "running");
  if (uncertain) {
    if (cause.kind === "recovered")
      return {
        state: "unknown",
        error:
          "error" in uncertain ? uncertain.error : `Step '${uncertain.key}' has no proven outcome`,
        status: "status" in uncertain ? uncertain.status : 503,
      };
    const detail =
      thrown?.state === "unknown"
        ? thrown
        : {
            error: `Step '${uncertain.key}' has no proven outcome${reason ? `; ${reason.error}` : ""}`,
            status: 503,
          };
    return { ...detail, state: "unknown" };
  }
  if (thrown?.state === "cancelled") {
    if (steps.some(wroteBefore))
      return { state: "incomplete", error: thrown.error, status: thrown.status, result: null };
    const { notDispatched: _notDispatched, ...cancelled } = thrown;
    return {
      ...cancelled,
      ...(thrown.notDispatched && undispatched(steps) ? { notDispatched: true } : {}),
    };
  }
  if (!prepared)
    return {
      state: "failed",
      error: reason?.error ?? "Preparation did not finish",
      status: 409,
      notDispatched: true,
      ...(thrown && "issues" in thrown && thrown.issues ? { issues: thrown.issues } : {}),
    };
  if (cause.kind === "returned") {
    // The one place a succeeded action has what it produced: the picture its result names.
    const picture = producedPicture.safeParse(cause.result).data?.capture;
    return {
      state: "succeeded",
      result: cause.result ?? null,
      ...(picture ? { emitted: [{ store: "picture", sha: picture.sha256 ?? picture.sha }] } : {}),
    };
  }
  const cancelled =
    cause.kind !== "threw" ? steps.find((step) => step.state === "cancelled") : undefined;
  if (cancelled?.state === "cancelled")
    return {
      state: steps.some(wroteBefore) ? "incomplete" : "cancelled",
      error: cancelled.error,
      status: cancelled.status,
    };
  const failedStep = [...steps].reverse().find((step) => step.state === "failed");
  const why = reason ?? (failedStep?.state === "failed" ? failedStep : undefined);
  const partial =
    cause.kind === "threw" && cause.error instanceof ActionIncomplete ? cause.error : undefined;
  // A successful idempotent step can establish part of the outcome without changing any bytes.
  if (steps.some(effected) || (partial && steps.some((step) => step.state === "succeeded"))) {
    if (!why) return null;
    return {
      state: "incomplete",
      error: why.error,
      status: why.status,
      result: partial?.result ?? null,
    };
  }
  if (!why) return null;
  return {
    state: "failed",
    error: why.error,
    status: why.status,
    ...(undispatched(steps) ? { notDispatched: true } : {}),
    ...(thrown && "nativeOutcome" in thrown && thrown.nativeOutcome
      ? { nativeOutcome: thrown.nativeOutcome }
      : {}),
    ...(thrown && "issues" in thrown && thrown.issues ? { issues: thrown.issues } : {}),
    ...((failedStep?.state === "failed" && failedStep.evidence) ||
    (why && "evidence" in why && why.evidence)
      ? {
          evidence:
            failedStep?.state === "failed"
              ? failedStep.evidence
              : thrown && "evidence" in thrown
                ? thrown.evidence
                : undefined,
        }
      : {}),
  };
}

/** The attempt without its terminal fields, so a new settlement never inherits a stale one. */
const unsettled = (row: ActionReceipt) => {
  const {
    state: _state,
    error: _error,
    status: _status,
    notDispatched: _notDispatched,
    result: _result,
    nativeOutcome: _nativeOutcome,
    issues: _issues,
    evidence: _evidence,
    ...attempt
  } = row as ActionReceipt & Record<string, unknown>;
  return attempt;
};

/** Telemetry facts kept by compaction; command identities and outcomes never expire. */
const RETAIN_RECEIPTS = 10_000;

/**
 * One host journal. Execution never holds the authored Work lock or the journal write tail.
 *
 * Storage is append-only lines: a `{"version":8}` header (`"discarded":"<at>"` beside it once a
 * journal at this path was discarded), then one `{receipt}` per committed
 * revision and one `{mapping}` per minted opaque id; the last revision of an id wins. A commit
 * appends only what it changed, and compaction rewrites the newest {@link RETAIN_RECEIPTS} telemetry
 * facts plus every command once the file holds twice what is live, counted in lines or, past
 * {@link COMPACT_BYTES}, in bytes against what the last compaction wrote.
 */
/** Every Work selection is fenced by the current SDK document key. */
function admitWorkTarget(
  target: ExecutionTarget,
  observed: string | null | void,
  { key }: WorkHandle,
  workspace?: boolean,
) {
  if (target.kind !== "document") return;
  if (workspace === undefined && key.binding !== "document") return;
  if (!workBinding(key).admits(documentKeySchema.safeParse(observed).data ?? null, workspace))
    throw refused("Work belongs to another document", "work.target");
}

export class ActionJournal implements ReceiptReader {
  private readonly rows = new Map<string, ActionReceipt>();
  private readonly receipts = new Map<string, Receipt>();
  private readonly mappings = new Map<string, string>();
  /** Action id to its receipt id, and step id to its action id. */
  private readonly actionReceipt = new Map<string, string>();
  private readonly stepAction = new Map<string, string>();
  /** Rows this load found running and interrupted: each asks for its answers once (K1b). */
  private readonly interrupted = new Set<string>();
  /** Mapping keys minted since the last append, and since the last compaction. */
  private fresh: string[] = [];
  private minted = new Set<string>();
  private lines = 0;
  /** The committed byte boundary, and what the last compaction wrote (0 until one runs). */
  private bytes = 0;
  private compacted = 0;
  private factCount = 0;
  private header = false;
  private needsNewline = false;
  private pendingRecovery: readonly ActionReceipt[] = [];
  private committed: Receipt[] = [];
  private readonly subscribers = new Set<(receipt: Receipt) => void>();
  private readonly saved: ReturnType<
    typeof createStateCache<ReturnType<typeof decodeJournal>, true>
  >;
  private diskWrite?: Promise<void>;
  private verificationBuffer?: Buffer;
  private tail: Promise<unknown> = Promise.resolve();
  /** `closing` refuses admission; `flushed` refuses every write after the final flush. */
  private closing = false;
  private flushed = false;
  // Page authority is a host-minted object capability, never reconstructed from persisted data.
  private readonly activeCallers = new Map<string, Caller>();
  private readonly readOwners = new Map<string, ReadOwner>();
  private environment?: CommandEnvironment;
  private inputContext?: HostInputContext["Service"];
  bindInputContext(inputs: HostInputContext["Service"]): void {
    if (this.inputContext) throw Error("Journal input context is already bound");
    this.inputContext = inputs;
  }
  private readonly listeners = new Set<() => void>();
  private readonly reads = new Demand();
  constructor(
    private readonly file: ReturnType<typeof journalKind.in>,
    /** The host runtime's clock: every event time this journal produces reads it. */
    private readonly now: () => number,
    private readonly stamp: () => ReceiptStamp | null = () => null,
    private readonly retain = RETAIN_RECEIPTS,
    /** Absent only on a read-side journal (a restart reader); such a journal admits nothing. */
    private readonly owners?: Owners,
  ) {
    this.saved = createStateCache(file, (decoded) => this.install(decoded));
  }
  private get path() {
    return this.file.path;
  }
  private get storage() {
    return stateDirectory(
      this.file.machine,
      ...relative(this.file.machine.state, dirname(this.path))
        .split(/[\\\\/]/)
        .filter(Boolean),
    );
  }
  /** Bound once when the host/demo/test runtime acquires its exact bridge and Work owner. */
  bindCommands(environment: CommandEnvironment): void {
    if (this.environment) throw Error("This journal already has its command environment");
    this.environment = Object.freeze(environment);
  }

  /**
   * When a journal at this path was last discarded, or null. It is the replay guard's only record,
   * so it rides the journal itself: the header carries it, and every write of the header (the
   * reset, a first commit, a compaction) writes it again.
   */
  private discarded: string | null = null;
  private unreadable = false;
  private blockedActions = new Set<string>();
  private headerLine(): string {
    return `${JSON.stringify({ version: 8, ...(this.discarded ? { discarded: this.discarded } : {}), ...(this.blockedActions.size ? { blocked: [...this.blockedActions] } : {}) })}\n`;
  }

  async read(query: ReceiptQuery): Promise<Receipt[]> {
    const q = receiptQuerySchema.parse(query);
    await this.load();
    await this.tail;
    return structuredClone([...this.receipts.values()].filter((r) => receiptMatches(r, q)));
  }
  subscribe(query: ReceiptQuery, consume: (receipt: Receipt) => void): () => void {
    const q = receiptQuerySchema.parse(query);
    const listener = (r: Receipt) => {
      if (receiptMatches(r, q)) consume(structuredClone(r));
    };
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }
  private mapped(kind: string, localId: string, recovered?: string): string {
    const key = JSON.stringify([kind, localId]);
    let id = this.mappings.get(key);
    if (!id) {
      id = recovered ?? randomUUID();
      this.mappings.set(key, id);
      this.fresh.push(key);
      this.minted.add(key);
    }
    return id;
  }
  async opaqueId(
    kind: "thread" | "turn" | "process" | "request",
    localId: string,
  ): Promise<string> {
    return this.serial(async () => {
      const id = this.mapped(kind, localId);
      await this.commit();
      this.notify();
      return id;
    });
  }
  async turnReceipts(thread: string, turn: string): Promise<Receipt[]> {
    await this.load();
    await this.tail;
    const id = this.mappings.get(JSON.stringify(["turn", `${thread}:${turn}`]));
    const threadId = this.mappings.get(JSON.stringify(["thread", thread]));
    if (!id || !threadId) return [];
    return structuredClone(
      [...this.receipts.values()].filter(
        ({ join, body }) =>
          join.threadId === threadId &&
          join.turnId === id &&
          (body.kind === "action" || body.kind === "document-read"),
      ),
    );
  }
  private callerJoin(
    caller?: Caller,
    recovered?: ReceiptJoin,
    mapped = this.mapped.bind(this),
  ): Partial<ReceiptJoin> {
    return caller?.kind === "pea"
      ? {
          threadId: mapped("thread", caller.run?.thread ?? caller.thread, recovered?.threadId),
          ...(caller.run && {
            turnId: mapped("turn", `${caller.run.thread}:${caller.run.turn}`, recovered?.turnId),
          }),
        }
      : {};
  }
  async recordTurnDocumentRead(
    caller: Extract<Caller, { kind: "pea" }>,
    target: DocumentActTarget,
  ) {
    const { run } = caller;
    if (!run) return;
    await this.serial(async () => {
      const id = this.mapped("turn-document-read", canonicalRouteInput([run, target]));
      if (this.receipts.has(id)) return;
      await this.appendFact(
        {
          body: { kind: "document-read", target, run },
          join: { requestId: randomUUID(), ...this.callerJoin(caller) },
          stamp: this.stamp(),
        },
        { id, at: new Date(this.now()).toISOString() },
      );
    });
  }
  async callerReceiptJoin(caller?: Caller): Promise<Partial<ReceiptJoin>> {
    if (caller?.kind !== "pea") return {};
    return this.serial(async () => {
      const join = this.callerJoin(caller);
      await this.commit();
      this.notify();
      return join;
    });
  }
  private rootJoin(
    id: string,
    caller?: Caller,
    recovered?: ReceiptJoin,
    mapped = this.mapped.bind(this),
  ): ReceiptJoin {
    return {
      actionId: mapped("action", id, recovered?.actionId),
      requestId: mapped("action-request", id, recovered?.requestId),
      ...this.callerJoin(caller, recovered, mapped),
    };
  }
  async actionJoin(id: string): Promise<ReceiptJoin> {
    return this.serial(async () => {
      const join = this.rootJoin(id, this.rows.get(id)?.caller);
      await this.commit();
      this.notify();
      return join;
    });
  }
  private joinForRequest(id: string): ReceiptJoin {
    const action = this.stepAction.get(id);
    const root = action ? this.rootJoin(action, this.rows.get(action)?.caller) : null;
    return {
      requestId: z.uuid().safeParse(id).success ? id : this.mapped("request", id),
      ...(root
        ? {
            actionId: root.actionId,
            parentRequestId: root.requestId,
            threadId: root.threadId,
            turnId: root.turnId,
          }
        : {}),
    };
  }
  async requestJoin(id: string): Promise<ReceiptJoin> {
    return this.serial(async () => {
      const join = this.joinForRequest(id);
      await this.commit();
      this.notify();
      return join;
    });
  }
  /** Only owner code admits stamps. HTTP producers submit facts through a verified adapter. */
  async recordFact(
    body: ReceiptFact,
    join: ReceiptJoin = { requestId: randomUUID() },
    stamp: ReceiptStamp | null = this.stamp(),
    source?: Pick<Receipt, "id" | "at">,
  ): Promise<Receipt> {
    const fact = receiptBodySchema.parse(body);
    if (fact.kind === "action") throw Error("Only action execution can settle an action receipt");
    const admitted = {
      body: fact,
      join: receiptJoinSchema.parse(join),
      stamp: stamp === null ? null : receiptStampSchema.parse(stamp),
    };
    const identity = source
      ? { id: z.uuid().parse(source.id), at: z.iso.datetime().parse(source.at) }
      : undefined;
    return this.serial(
      () => this.appendFact(admitted, identity),
      this.header && !identity ? "owned" : "refresh",
    );
  }
  private async appendFact(
    fact: Pick<Receipt, "body" | "join" | "stamp">,
    source?: Pick<Receipt, "id" | "at">,
  ): Promise<Receipt> {
    const receipt = receiptSchema.parse({
      schema: 1,
      id: randomUUID(),
      revision: 1,
      at: new Date(this.now()).toISOString(),
      ...source,
      ...fact,
    });
    const previous = this.receipts.get(receipt.id);
    if (previous) {
      if (canonicalRouteInput(previous) !== canonicalRouteInput(receipt))
        throw Error("Receipt id conflicts with its committed fact");
      return structuredClone(previous);
    }
    await this.commit([], [receipt]);
    this.notify();
    return structuredClone(receipt);
  }
  async recordQueue(
    op: string,
    requestId: string,
    session: string,
    phase: "queued" | "started",
    depth: number,
    waitMs?: number,
  ): Promise<Receipt> {
    return this.serial(
      () =>
        this.appendFact({
          body: {
            kind: "queue",
            op,
            phase,
            depth,
            ...(waitMs === undefined ? {} : { waitMs }),
            processSessionId: this.mapped("process", session),
          },
          join: this.joinForRequest(requestId),
          stamp: this.stamp(),
        }),
      this.header ? "owned" : "refresh",
    );
  }

  /** The committed step index also fences native work after it has waited in the bridge queue. */
  async validateDispatch(requestId: string): Promise<DispatchRefusal | null> {
    const action = this.stepAction.get(requestId);
    try {
      if (action) await this.gate(this.rows.get(action)!, "dispatch");
    } catch (error) {
      return {
        kind: error instanceof StepFailure && error.status === 499 ? "cancelled" : "refused",
        message: messageOf(error),
      };
    }
    return this.dispatchRefusal(requestId);
  }
  async markDispatched(requestId: string, transport: "bridge" | "sdk") {
    await this.serial(async () => {
      const action = this.stepAction.get(requestId),
        row = action ? this.rows.get(action) : undefined;
      if (!row) return;
      await this.commit([
        {
          ...row,
          steps: row.steps.map((step) => {
            if (step.id !== requestId) return step;
            if (step.transport && step.transport !== transport)
              throw Error("Dispatch cannot change a step's recorded transport");
            return actionStepSchema.parse({
              ...step,
              transport,
              dispatchedAt: new Date(this.now()).toISOString(),
            });
          }),
        },
      ]);
      this.notify();
    }, "owned");
  }
  async dispatchRefusal(requestId: string): Promise<DispatchRefusal | null> {
    const action = this.stepAction.get(requestId);
    const retained = action ? this.rows.get(action) : undefined;
    if (!retained) return null;
    const executable = executableActionReceiptSchema.safeParse(retained);
    if (!executable.success)
      return { kind: "refused", message: "Original execution identity is unavailable" };
    const row = executable.data;
    const inputRefusal = this.inputContext?.check({ kind: "command", key: row.key });
    if (inputRefusal) return { kind: "refused", message: inputRefusal.message };
    if (row.cancellationRequested)
      return { kind: "cancelled", message: "Action cancelled before dispatch" };
    if (row.state === "unknown")
      return {
        kind: "refused",
        message: "Action checkpoint is uncertain; resolve before dispatch",
      };
    try {
      commandCheckpoint(originOf(row.caller));
    } catch (error) {
      return { kind: "cancelled", message: messageOf(error) };
    }
    try {
      validateFootprintCaller(
        this.activeCallers.get(row.id) ?? row.caller,
        row.effects,
        row.target,
      );
    } catch (error) {
      return { kind: "refused", message: messageOf(error) };
    }
    const dead = await live(row.basis, "native dispatch");
    return dead ? { kind: "refused", message: dead.message } : null;
  }

  async list(target?: DocumentKey, id?: string): Promise<ActionReceipt[]> {
    await this.load();
    // Rows enter this map after durable append. Readers need the committed snapshot, not the
    // writer's tail: a binder may read Machine, whose acquisition census reads this journal.
    const rows = id ? [this.rows.get(id)].filter((row) => row !== undefined) : this.rows.values();
    return structuredClone(
      [...rows].filter(
        (row) =>
          (!target ||
            // A receipt is matched by key: it still answers after a close, a reopen or a restart.
            (row.target.kind === "document" && row.target.key === target)) &&
          (!id || row.id === id),
      ),
    );
  }
  /**
   * Each committed row through `project`, in journal (append) order, again after every change. No
   * row is copied: `project` reads the live row and must build a value that shares none of it, so
   * a reader that wants a few fields never pays for a row's results (a Page capture's bytes). While
   * the journal on disk cannot be read, the listener is told `undefined`: the rows held are not
   * ones it can vouch for.
   */
  observeProjected<T>(
    project: (row: Readonly<ActionReceipt>) => T | undefined,
    listener: (values: T[] | undefined) => void,
  ): () => void {
    let live = true;
    let loaded = false;
    // A change notice means the rows are already current (an install notifies after it indexed
    // them), so it projects without loading: a load from inside an install's notice would read and
    // install the file again before the first install finished. Nothing is told before the first
    // load settles, so a listener is never called before its subscriber holds the release.
    const emit = () => {
      if (live && loaded) listener(this.unreadable ? undefined : this.projected(project));
    };
    this.listeners.add(emit);
    void this.load()
      .catch((error) =>
        // An unreadable journal is told as such below; the journal's own readers report why.
        console.error("Action journal projection could not read the journal", error),
      )
      .finally(() => {
        // Told even when the read failed: a reader waiting on the first answer is never left so.
        loaded = true;
        emit();
      });
    return () => {
      live = false;
      this.listeners.delete(emit);
    };
  }
  /** The committed rows through `project` once, as the journal on disk now stands; rejects when
   *  the journal cannot be read. */
  async readProjected<T>(project: (row: Readonly<ActionReceipt>) => T | undefined): Promise<T[]> {
    await this.load();
    return this.projected(project);
  }
  private projected<T>(project: (row: Readonly<ActionReceipt>) => T | undefined): T[] {
    return [...this.rows.values()].flatMap((row) => {
      const value = project(row);
      return value === undefined ? [] : [value];
    });
  }
  observe(
    target: DocumentKey | undefined,
    id: string | undefined,
    listener: (value: DemandValue<ActionReceipt[]>) => void,
  ): () => void {
    return this.reads.observe(
      canonicalRouteInput([target ?? null, id ?? null]),
      () => this.list(target, id),
      (notify) => {
        this.listeners.add(notify);
        return () => {
          this.listeners.delete(notify);
        };
      },
      listener,
    );
  }
  private notify() {
    const committed = this.committed.splice(0);
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("Action receipt listener failed", error);
      }
    }
    for (const receipt of committed)
      for (const listener of this.subscribers) {
        try {
          listener(receipt);
        } catch (error) {
          console.error("Receipt subscriber failed", error);
        }
      }
  }
  async wait(id: string): Promise<ActionReceipt> {
    if (!this.rows.has(id)) await this.load();
    const attempt = this.owners && FiberMap.getUnsafe(this.owners.attempts.map, id);
    const exit = attempt?._tag === "Some" ? await joined(attempt.value) : undefined;
    if (exit) {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return actionReceiptSchema.parse(exit.value);
    }
    const row = this.rows.get(id);
    if (!row) throw Error(`Action '${id}' has no admitted receipt`);
    return structuredClone(row);
  }
  /**
   * Exported inputs of one action, keyed by its original ID. Structured request evidence the host
   * serialized before dispatch, never a settled outcome. `bundles/` is not derived: it holds the
   * only copy of each captured source bundle its receipts name by hash.
   */
  async outputs(id: string): Promise<{ id: string; home: string; files: Record<string, unknown> }> {
    const home = this.home(id);
    const names = await readdir(home, { recursive: true, withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    const files: Record<string, unknown> = {};
    for (const entry of names)
      if (entry.isFile() && entry.name.endsWith(".json")) {
        const path = join(entry.parentPath, entry.name);
        // A failed output decode resets that file;
        // a discarded bundle leaves its receipts holding the bare hash, which the script door refuses.
        const read = readStoredFile(
          outputKind.in(this.storage, id, ...path.slice(home.length + 1).split(/[\\\\/]/)),
        );
        if (read.kind === "ok")
          files[path.slice(home.length + 1).replaceAll("\\", "/")] = read.value;
      }
    return { id, home, files };
  }
  /** One output home per action ID; hashed because IDs are caller text, not safe path segments. */
  private home(id: string) {
    return join(
      dirname(this.path),
      "action-outputs",
      createHash("sha256").update(id).digest("hex"),
    );
  }
  private async export(id: string, name: string, value: unknown) {
    updateState(
      outputKind.in(this.storage, id, ...name.split(/[\\\\/]/)),
      () => JSON.stringify(this.seal(id, value), null, 2),
      (bytes) => bytes,
    );
  }
  private seal(id: string, value: unknown) {
    return swapBundles(value, (bundle) => {
      if (!Array.isArray(bundle.files)) return bundle;
      const sha256 = canonicalHash(bundle);
      const file = outputKind.in(this.storage, id, "bundles", `${sha256}.json`);
      // Written before any line names it: a crash leaves bytes no line names, never the reverse.
      updateState(file, (current) =>
        isRecord(current) && Array.isArray(current.files) && canonicalHash(current) === sha256
          ? current
          : bundle,
      );
      return { sha256 };
    });
  }
  private unseal(id: string, value: unknown) {
    return swapBundles(value, (bundle) => {
      // Only a hash this journal could have written is looked up. Anything else is the caller's own
      // data and stays as given.
      if (
        Array.isArray(bundle.files) ||
        typeof bundle.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(bundle.sha256)
      )
        return bundle;
      const read = readStoredFile(
        outputKind.in(this.storage, id, "bundles", `${bundle.sha256}.json`),
      );
      // Missing or altered bytes keep the bare hash, so the script's own decode refuses it loudly.
      return read.kind === "ok" && canonicalHash(read.value) === bundle.sha256
        ? read.value
        : bundle;
    });
  }
  private line(receipt: Receipt) {
    const stored = persistReceipt(receipt);
    return {
      receipt: stored.body.kind === "action" ? this.seal(stored.body.value.id, stored) : stored,
    };
  }
  private async waitForTurn(id: string) {
    for (;;) {
      const row = this.rows.get(id);
      if (!row) throw Error(`Action ${id} disappeared before dispatch`);
      await this.gate(row, "turn");
      const earlier = [...this.rows.values()].slice(0, [...this.rows.keys()].indexOf(id));
      const blocked = earlier.find(
        (other) =>
          other.state === "running" &&
          !this.reconciles(row, other) &&
          effectsOverlap(row.effects, other.effects),
      );
      if (!blocked) return;
      await new Promise<void>((resolve) => {
        const changed = () => {
          this.listeners.delete(changed);
          resolve();
        };
        this.listeners.add(changed);
      });
    }
  }

  private claimsOf(row: ActionReceipt): Claim[] {
    // The one exception to holdsClaims: a `receipt` claim is a plan's single-use token, not an
    // exclusion. Every row that may have dispatched keeps it, because a document mark that did not
    // move is the only other refusal of a second apply of that plan. It blocks one plan id, never a
    // later plan.
    const spent = !(
      (row.state === "failed" || row.state === "cancelled") &&
      row.notDispatched === true &&
      undispatched(row.steps)
    );
    return row.claims.filter((claim) => (claim.kind === "receipt" ? spent : holdsClaims(row)));
  }
  private reconciles(row: ActionReceipt, original: ActionReceipt): boolean {
    return row.claims.some((claim) => claim.kind === "reconciliation" && claim.id === original.id);
  }

  visibleTo(row: ActionReceipt, caller: Caller): boolean {
    if (caller.kind === "human")
      return (
        caller.via === "local" ||
        caller.via === "cli" ||
        row.caller.kind === "pea" ||
        (row.caller.kind === "human" &&
          row.caller.device === caller.device &&
          row.caller.login === caller.login)
      );
    if (caller.kind === "pea") {
      const owner = originOf(row.caller);
      return (
        owner.caller.kind === "pea" &&
        (owner.caller.thread === caller.thread ||
          (caller.root !== undefined &&
            canonicalRouteInput(owner.root) === canonicalRouteInput(caller.root)))
      );
    }
    if (caller.kind === "page") {
      const press = pagePressOf(caller);
      if (press) return sameCaller(row.caller, caller) && matchesPanePress(press, row);
      return row.caller.kind === "page" && row.caller.page === caller.page;
    }
    if (caller.kind === "external-mcp")
      return (
        row.caller.kind === "external-mcp" &&
        (row.caller.context === caller.context ||
          (caller.device !== undefined && row.caller.device === caller.device))
      );
    return false;
  }
  async readFor(caller: Caller, target?: DocumentKey, id?: string): Promise<ActionReceipt[]> {
    if (caller.kind === "anonymous" || caller.kind === "service")
      throw new Refused({
        code: "context.missing",
        door: "/actions",
        reason: "Authenticate before inspecting command inputs or outcomes",
      });
    const rows = await this.list(target, id),
      visible = rows.filter((row) => this.visibleTo(row, caller));
    if (id && rows.length && !visible.length)
      throw new Refused({
        code: "context.foreign-thread",
        door: "/actions",
        reason: "This command belongs to another authenticated caller",
      });
    return visible;
  }
  private workReads(row: Pick<ActionReceipt, "id" | "key" | "target" | "input">) {
    const admission = actionAdmissionSchema.parse({
      id: row.id,
      key: row.key,
      target: row.target,
      input: row.input,
    });
    const owner = this.environment?.work;
    // Standalone inspection compositions use uncaptured reads. Production supplies workReads.
    return (
      this.environment?.workReads?.(admission) ??
      (owner && {
        read: owner.readUncaptured.bind(owner),
        view: owner.viewUncaptured.bind(owner),
      })
    );
  }
  private context(
    admission: ActionAdmission,
    crossing: Crossing,
    consumed: Consumed[],
    located: { documentKey: string | null },
  ): CommandContext {
    const workspace = this.workReads(admission),
      owner = this.environment?.work;
    const cached = new Map<string, { doc: unknown; revision: number }>();
    // Owner ruling 5: every native step of this action carries one act, fenced here once, at its
    // first step, against this caller's read memory; executors never pick a fence themselves.
    let act: ReturnType<CommandContext["act"]> | undefined;
    const context: CommandContext = {
      admission,
      ...crossing,
      act: () => {
        if (admission.target.kind !== "document")
          throw refused("A native document step needs an exact document target", "missing");
        if (act) return act;
        const candidate = writeAct(
          crossing.caller,
          admission.target,
          readsOnly(admission.key, admission.input),
        );
        const basis = crossing.basis;
        if (
          basis?.kind === "grant" &&
          (candidate.key !== basis.lifetime.key ||
            !sameOpenFence(candidate.fence, basis.lifetime.fence))
        )
          throw refused(
            "The document read does not match the granted open lifetime",
            "stale-fence",
          );
        return (act = candidate);
      },
      get work() {
        if (!workspace || !owner) throw refused("Work is unavailable", "work.unavailable");
        return {
          read: workspace.read.bind(workspace),
          view: workspace.view.bind(workspace),
          publish: owner.publish.bind(owner),
        };
      },
      consumed,
      clock: { now: () => new Date(this.now()).toISOString() },
      ids: { mint: randomUUID },
      selectWork: async (spec, handle, select) => {
        if (handle.key.route !== spec.route)
          throw refused("Work belongs to another tool", "work.route");
        admitWorkTarget(admission.target, located.documentKey, handle);
        const identity = workKey(handle.key);
        let original = context.consumed.find(
          (value) => value.kind === "work" && workKey(value.probe.handle.key) === identity,
        );
        let view = cached.get(identity);
        if (!view) {
          if (original?.kind === "work") {
            if (original.probe.handle.revision !== handle.revision)
              throw Error("A recovered action's observed Work revision changed");
            view = { doc: structuredClone(original.expected), revision: handle.revision };
          } else {
            const current = await workspace?.view(handle.key, spec.route);
            if (!current) throw refused("Work is unavailable", "work.unavailable");
            if (current.revision !== handle.revision)
              throw new CommandRejected({ kind: "stale_revision", handle, live: current.revision });
            view = structuredClone({ doc: current.doc, revision: current.revision });
          }
          cached.set(identity, view);
        }
        const doc = spec.schema.parse(view.doc);
        const cells = editableCells(doc, spec.editable);
        const selection = select?.(doc, cells) ?? {};
        const selected =
          selection.cells ?? cells.filter(({ cell }) => cell.edit != null).map(({ path }) => path);
        const edits = [
          ...(selection.edits ?? []),
          ...(original?.kind === "work" ? (original.probe.edits ?? []) : []),
        ].map((path) => [...path]);
        for (const path of [...selected, ...edits])
          if (
            !spec.editable.some(
              (pattern) =>
                pattern.length === path.length &&
                pattern.every((part, i) => part === "*" || part === path[i]),
            )
          )
            throw Error("A command selected a cell outside its tool contract");
        const paths = [
          ...selected.map((path) => [...path, "edit"]),
          ...selectedEdits(doc, edits).map(({ path }) => [...path, "edit"]),
          ...(selection.facts ?? []).map((path) => [...path]),
        ].filter(
          (path, i, all) =>
            all.findIndex((other) => canonicalRouteInput(other) === canonicalRouteInput(path)) ===
            i,
        );
        if (original?.kind === "work") paths.push(...original.probe.paths);
        const expected = selectDocument(doc, paths);
        const dependency: Consumed = {
          kind: "work",
          probe: { handle, paths, ...(edits.length ? { edits } : {}) },
          expected,
        };
        context.consumed = context.consumed.filter((value) => value !== original);
        context.consumed.push(dependency);
        return doc;
      },
      read: {
        receipts: (id) =>
          structuredClone(
            id
              ? [this.rows.get(id)].filter((value): value is ActionReceipt => value !== undefined)
              : [...this.rows.values()],
          ),
      },
    };
    return context;
  }

  /** One predicate at every async boundary; domain executors declare only the facts it reads. */
  private async gate(
    retained: ActionReceipt,
    moment: "admit" | "authorize" | "turn" | "prepared" | "step" | "dispatch",
  ): Promise<void> {
    const row = executableActionReceiptSchema.parse(retained);
    const inputRefusal = this.inputContext?.check({ kind: "command", key: row.key });
    if (inputRefusal) throw inputRefusal;
    // A Stop does not undo a landed write: retireDeclared, which passes no gate, still retires it.
    if (row.cancellationRequested)
      throw new StepFailure("Command cancelled before dispatch", 499, "refused");
    // Every Pea command belongs to a run (ADR 0038): it starts in an open one, and a Stop, a failed
    // turn or a host restart ends it. Whether it has effects decides nothing here.
    if (moment === "admit" || moment === "authorize") assertRunAdmission(originOf(row.caller));
    else
      try {
        commandCheckpoint(originOf(row.caller));
      } catch (error) {
        throw new StepFailure(messageOf(error), 499, "refused");
      }
    const dead = await live(row.basis, moment);
    if (dead)
      throw new CommandRejected({ kind: "trust", code: dead.refusal.code, message: dead.message });
    try {
      // Parsing validates portable receipt data but clones away the Page's weak capability.
      validateFootprintCaller(
        this.activeCallers.get(row.id) ?? retained.caller,
        row.effects,
        row.target,
      );
    } catch (error) {
      if (!(error instanceof Refused) || moment === "admit") throw error;
      throw new CommandRejected({
        kind: "trust",
        code: error.refusal.code,
        message: error.message,
      });
    }
    const pass = {};
    for (const dependency of row.consumes) {
      if (dependency.kind === "work") {
        const current = await this.workReads(row)?.view(
          dependency.probe.handle.key,
          dependency.probe.handle.key.route,
        );
        if (!current) throw new CommandRejected({ kind: "stale", consumed: [dependency] });
        if (
          moment === "admit" &&
          row.prepared.state === "unprepared" &&
          current.revision !== dependency.probe.handle.revision
        )
          throw new CommandRejected({
            kind: "stale_revision",
            handle: dependency.probe.handle,
            live: current.revision,
          });
        const snapshot = structuredClone(dependency.expected);
        const currentDocument = structuredClone(current.doc);
        for (const step of row.steps) {
          if (
            step.state !== "succeeded" ||
            step.kind !== "publication" ||
            (step.key !== "work.publish" && step.key !== "work.retire")
          )
            continue;
          const own = step.input as { work: WorkKey; patches?: RouteStatePatch[] };
          if (workKey(own.work) !== workKey(dependency.probe.handle.key)) continue;
          const retired =
            step.key === "work.retire"
              ? (step.result as { patches: RouteStatePatch[]; fulfilled: WorkPath[] })
              : undefined;
          for (const patch of own.patches ?? retired?.patches ?? []) patchSnapshot(snapshot, patch);
          for (const path of retired?.fulfilled ?? []) {
            patchSnapshot(snapshot, { path: [...path] });
            patchSnapshot(currentDocument, { path: [...path] });
          }
        }
        if (
          canonicalRouteInput(project(currentDocument, dependency.probe.paths)) !==
            canonicalRouteInput(project(snapshot, dependency.probe.paths)) ||
          canonicalRouteInput(selectedEdits(currentDocument, dependency.probe.edits ?? [])) !==
            canonicalRouteInput(selectedEdits(snapshot, dependency.probe.edits ?? []))
        )
          throw new CommandRejected({ kind: "stale", consumed: [dependency] });
      } else {
        // A recorded write explains only facts in its declared destination. Source facts
        // outside that footprint still gate every continuation and conditional retirement.
        const ownWrite = row.steps.some(
          (step) =>
            step.state === "succeeded" &&
            ((dependency.kind === "document-mark" &&
              step.kind === "native" &&
              step.dispatchedAt &&
              row.target.kind === "document" &&
              row.target.key === dependency.probe.key &&
              row.effects.some(
                (effect) => effect.kind === "document" && effect.key === dependency.probe.key,
              )) ||
              (dependency.kind === "file" &&
                step.kind === "file" &&
                row.effects.some(
                  (effect) => effect.kind === "file" && effect.path === dependency.probe.path,
                )) ||
              (dependency.kind === "member" &&
                step.kind === "file" &&
                row.effects.some(
                  (effect) =>
                    effect.kind === "member" &&
                    effect.pod === dependency.probe.pod &&
                    effect.path === dependency.probe.path,
                ))),
        );
        if (ownWrite) continue;
        if (!this.environment) throw Error("Command resource probes are unavailable");
        const current = await this.environment.probe(dependency, moment, pass);
        if (canonicalRouteInput(current) !== canonicalRouteInput(dependency.expected))
          throw new CommandRejected({ kind: "stale", consumed: [dependency] });
      }
    }
  }

  async invoke(
    raw: unknown,
    crossing: Crossing,
    authorize?: () => Basis | null,
  ): Promise<ActionReceipt> {
    const request = z.object({ id: z.string().min(1), key: z.string().min(1) }).parse(raw);
    const inputRefusal = this.inputContext?.check({ kind: "command", key: request.key });
    if (inputRefusal) throw inputRefusal;
    // A warm new admission verifies the committed base through the handle it will append to.
    // Replay-only decisions and cold starts still read before interpreting the retained intent.
    if (
      !this.header ||
      crossing.resent ||
      this.rows.has(request.id) ||
      this.blockedActions.has(request.id)
    )
      await this.load();
    if (this.blockedActions.has(request.id))
      throw refused(
        "The saved journal has conflicting records for this action. Check its result before submitting a new action.",
        "journal.discarded",
      );
    const retained = this.rows.get(request.id);
    const press = pagePressOf(crossing.caller);
    if (retained?.target.kind === "unavailable-original") {
      if (press)
        throw refused(
          "The disclosed script opening is unavailable. Read the pane again.",
          "stale-fence",
        );
      if (!sameCaller(retained.caller, crossing.caller))
        throw refused("Original command belongs to another caller", "context.foreign-caller");
      const original = persistActionReceipt(retained);
      const identity = {
        id: original.id,
        key: original.key,
        target: original.target,
        input: original.input,
      };
      if (canonicalRouteInput(identity) !== canonicalRouteInput(raw))
        throw refused("Request conflicts with its original retained intent", "id-conflict");
      return structuredClone(retained);
    }
    const attempts = this.owners?.attempts;
    if (!attempts) throw Error("This journal has no attempt owner; it admits nothing");
    const admission = actionAdmissionSchema.parse(structuredClone(raw));
    if (press && !matchesPanePress(press, admission))
      throw refused(
        "The disclosed script or its opening changed. Read the pane again.",
        "stale-fence",
      );
    const portable = commands[admission.key as keyof typeof commands];
    if (portable)
      admission.input = portable.input.parse(admission.input) as Record<string, unknown>;
    const prior = this.rows.get(admission.id);
    // A retry predating the discard may already have run. Missing or malformed first-send times
    // cannot establish that it is new, so they refuse on the safe side; so does a discard time that does not parse (NaN).
    const sentAt = z.iso.datetime().safeParse(crossing.sentAt);
    if (
      !prior &&
      crossing.resent &&
      this.discarded &&
      sentAt.success &&
      Date.parse(sentAt.data) > this.now() + 5 * 60_000
    )
      throw refused(
        `Action '${admission.id}' has a first-send time more than five minutes ahead of the host clock. Nothing was run. Check the sending device's clock, then submit it as a new action if it is still wanted.`,
        "journal.future-send",
      );
    if (
      !prior &&
      crossing.resent &&
      this.discarded &&
      (!sentAt.success || !(Date.parse(sentAt.data) > Date.parse(this.discarded)))
    )
      throw refused(
        `The host cannot verify whether action '${admission.id}' already ran. Check its result before submitting a new action.`,
        "journal.discarded",
      );
    if (prior && !sameCaller(prior.caller, crossing.caller))
      // A replay of another caller's id ran nothing here, so it says so (notDispatched via refused):
      // a bare Error left the client holding the slot and re-sending forever.
      throw refused(
        `Action '${admission.id}' belongs to another caller; nothing was run for this request. Submit a new action if it is still wanted.`,
        "context.foreign-caller",
      );
    if (prior) {
      const identity = { id: prior.id, key: prior.key, target: prior.target, input: prior.input };
      if (canonicalRouteInput(identity) !== canonicalRouteInput(admission))
        throw new CommandRejected({
          kind: "domain",
          code: "id-conflict",
          message: `request id '${admission.id}' conflicts with its admitted intent or target`,
        });
      return structuredClone(prior);
    }
    // Keep only this action's in-memory authority across the HTTP request's retirement.
    // Receipt callers remain portable data.
    crossing = { ...crossing, caller: retainActionCaller(crossing.caller) };
    const located: { documentKey: string | null } = { documentKey: null };
    let context!: CommandContext;
    let executor!: CommandExecutor;
    let definition!: Command;
    let binding: CommandBinding | undefined;
    let row: ExecutableActionReceipt = {
      id: admission.id,
      key: admission.key,
      caller: crossing.caller,
      basis: crossing.basis,
      target: structuredClone(admission.target),
      input: structuredClone(admission.input),
      consumes: [],
      claims: [],
      effects: [],
      steps: [],
      retirements: "none",
      prepared: { state: "unprepared" },
      recovery: [],
      startedAt: new Date(this.now()).toISOString(),
      state: "running",
    };
    // Invariant: a `serial` body never awaits the bridge, an executor, or a resource probe. The
    // bridge journals a queue receipt before every dispatch and dispatch evidence for owned steps,
    // both through `serial`; a lock held across a bridge read waits on itself (4f3b0d24: a cold
    // catalog read in `definition`). Admission observes unlocked, then decides and commits under
    // the lock against the same committed row.
    let observed: { error: unknown } | undefined;
    try {
      if (authorize) {
        crossing = { ...crossing, basis: authorize() };
        row = { ...row, basis: crossing.basis };
      }
      context = this.context(admission, crossing, [], located);
      if (!this.environment) throw Error("Command environment is unavailable");
      executor = this.environment.resolve(admission.key);
      definition =
        typeof executor.definition === "function"
          ? await executor.definition(context)
          : executor.definition;
      admission.input = definition.input.parse(admission.input) as Record<string, unknown>;
      if (
        definition.principal &&
        !definition.principal.some((principal) => principal === crossing.caller.kind)
      )
        throw refused("This caller lacks the command's required capability", "caller.ineligible");
      const expectedTarget = definition.target?.(admission.input);
      if (
        expectedTarget &&
        (expectedTarget.kind === "document" && admission.target.kind === "document"
          ? expectedTarget.key !== admission.target.key ||
            ("fence" in expectedTarget &&
              !(
                "fence" in admission.target &&
                sameOpenFence(expectedTarget.fence, admission.target.fence)
              ))
          : canonicalRouteInput(expectedTarget) !== canonicalRouteInput(admission.target))
      )
        throw new CommandRejected({
          kind: "domain",
          code: "target.mismatch",
          message: "Target differs from this command's explicit selection",
        });
      if (
        !expectedTarget &&
        (definition.needs === "nothing"
          ? admission.target.kind !== "host"
          : definition.needs === "session"
            ? admission.target.kind !== "session"
            : admission.target.kind !== "document")
      )
        throw new CommandRejected({
          kind: "domain",
          code: "target.required",
          message: "Target does not match the command contract",
        });
      {
        located.documentKey =
          (await this.environment?.target?.(admission.target, definition.needs)) ?? null;
        const { work, readWorks } = admission.input;
        // A Work command declares whether its Work may be a workspace's (`workIntent.workspace`).
        const intent = "workIntent" in definition ? definition.workIntent : undefined;
        const ruled =
          typeof intent === "object" && intent !== null
            ? "workspace" in intent && intent.workspace === true
            : undefined;
        for (const held of [work, ...Object.values(readWorks ?? {})]) {
          const handle = workHandleSchema.safeParse(held);
          if (handle.success)
            admitWorkTarget(
              admission.target,
              located.documentKey,
              handle.data,
              held === work ? ruled : undefined,
            );
        }
      }
      row = { ...row, input: structuredClone(admission.input) };
      {
        binding = await executor.bind(context);
        const effects = await Promise.all(
          binding.effects.map(async (effect) =>
            effect.kind === "member" && !effect.location && this.environment?.effectPath
              ? { ...effect, location: await this.environment.effectPath(effect) }
              : effect,
          ),
        );
        row = {
          ...row,
          consumes: structuredClone([...context.consumed, ...(binding.consumes ?? [])]),
          claims: structuredClone(binding.claims ?? []),
          effects: structuredClone(effects),
          ...binding.refinement,
        };
        context.consumed = structuredClone(row.consumes);
        context.basis = row.basis;
      }
      await this.gate(row, "admit");
      if (!binding?.prepare && !binding?.preflight) {
        const prepared = executor.prepared.safeParse(null);
        if (prepared.success)
          row = { ...row, prepared: { state: "ready", value: structuredClone(prepared.data) } };
      }
    } catch (error) {
      observed = { error };
    }
    const admitted = await this.serial(async (): Promise<ActionReceipt | undefined> => {
      // Another admission committed this id while this one observed: re-admit against that row.
      if (this.rows.has(admission.id)) return undefined;
      if (this.closing)
        throw new CommandRejected({
          kind: "domain",
          code: "host-stopping",
          message: "The host is stopping; this command was not admitted.",
        });
      try {
        if (observed) throw observed.error;
        this.activeCallers.set(row.id, crossing.caller);
        for (const claim of row.claims) {
          if (claim.kind !== "reconciliation") continue;
          const original = this.rows.get(claim.id);
          if (
            !original ||
            original.id === row.id ||
            original.prepared.state !== "ready" ||
            (this.owners && FiberMap.hasUnsafe(this.owners.attempts.map, original.id)) ||
            original.state === "running" ||
            original.steps.some((step) => step.state === "unknown" || step.state === "running")
          )
            throw new CommandRejected({
              kind: "domain",
              code: "reconciliation.unresolved",
              message: "Reconcile only a stopped attempt whose effects all have known outcomes",
            });
        }
        const claimed = [...this.rows.values()].find(
          (other) =>
            other.id !== row.id &&
            this.claimsOf(other).some((held) =>
              row.claims.some((claim) => canonicalRouteInput(held) === canonicalRouteInput(claim)),
            ),
        );
        if (claimed) {
          const claim = row.claims.find((candidate) =>
            this.claimsOf(claimed).some(
              (held) => canonicalRouteInput(held) === canonicalRouteInput(candidate),
            ),
          )!;
          throw claimRejected(claim, claimed);
        }
      } catch (error) {
        this.activeCallers.delete(row.id);
        if (error instanceof Refused) throw error;
        const failed = actionReceiptSchema.parse({
          ...row,
          state: "failed",
          error: messageOf(error),
          // A rejection names its own status, as a step-time one does in `failure`.
          status: error instanceof CommandRejected ? error.status : 409,
          notDispatched: true,
          ...(error instanceof CommandRejected ? { refusal: error.refusal } : {}),
        });
        await this.commit([failed]);
        this.notify();
        return structuredClone(failed);
      }
      row = executableActionReceiptSchema.parse(
        actionReceiptSchema.parse({
          ...row,
          retirements: executor.retire ? "undecided" : "none",
          state: "running",
        }),
      );
      try {
        await this.commit([row]);
      } catch (error) {
        this.activeCallers.delete(row.id);
        throw error;
      }
      this.notify();
      let declarationFailure: { error: unknown } | undefined;
      const save = (update: (current: ExecutableActionReceipt) => ExecutableActionReceipt) =>
        this.serial(async () => {
          row = executableActionReceiptSchema.parse(this.rows.get(row.id) ?? row);
          const changed = update(row);
          if (changed === row) return;
          const next = executableActionReceiptSchema.parse(actionReceiptSchema.parse(changed));
          await this.commit([next]);
          this.notify();
          row = next;
        }, "owned");
      const releaseDispatch: (() => void)[] = [];
      const journal = this;
      const execution: ActionExecution = {
        get prepared() {
          return row.prepared.state === "ready" ? structuredClone(row.prepared.value) : undefined;
        },
        recorded: (kind, key) =>
          structuredClone(row.steps.findLast((step) => step.kind === kind && step.key === key)),
        effect: (effect) =>
          io(() =>
            save((current) => ({
              ...current,
              effects: current.effects.some(
                (held) => canonicalRouteInput(held) === canonicalRouteInput(effect),
              )
                ? current.effects
                : [...current.effects, structuredClone(effect)],
            })),
          ),
        publishWork: (key, route, patches) =>
          execution.step("publication", "work.publish", { work: key, route, patches }, () =>
            io(async () => {
              const work = this.environment?.work;
              const current = await this.workReads(row)?.view(key, route);
              if (!work || !current) throw Error("Work publication is unavailable");
              const result = await work.publish(key, route, [...patches], current.revision);
              if (!result.ok) throw new ActionIncomplete("Work publication did not land", result);
              return result;
            }),
          ),
        step: (kind, key, input, effect, options) =>
          Effect.gen(function* () {
            const step = yield* io(async (): Promise<ActionStep> => {
              const process = options?.process;
              if (kind === "native") validateNativeInput(key, input);
              const incarnation = row.consumes.find((dependency) => {
                if (dependency.kind !== "incarnation") return false;
                const bound = dependency.probe.target;
                const requested = row.target;
                if (bound.kind === "document" && requested.kind === "document")
                  return (
                    bound.key === requested.key &&
                    (requested.session === undefined || bound.session === requested.session) &&
                    (!("fence" in requested) ||
                      ("fence" in bound && sameOpenFence(bound.fence, requested.fence)))
                  );
                return canonicalRouteInput(bound) === canonicalRouteInput(requested);
              });
              const exactProcess =
                process ??
                (incarnation?.kind === "incarnation" ? incarnation.probe.process : undefined);
              const step: ActionStep = {
                // Step ids are their own namespace, never a caller-chosen action id: a native
                // request id is one step's, and two steps never share one.
                id: randomUUID(),
                kind,
                key,
                input: structuredClone(input),
                ...(kind === "native" && exactProcess
                  ? { process: structuredClone(exactProcess) }
                  : {}),
                state: "running",
              };
              await save((current) => ({ ...current, steps: [...current.steps, step] }));
              if (kind === "native")
                releaseDispatch.push(
                  bindActionDispatch(step.id, {
                    refusal: () => journal.dispatchRefusal(step.id),
                    validate: () => journal.validateDispatch(step.id),
                    dispatched: (transport) => journal.markDispatched(step.id, transport),
                    progress: (progress) =>
                      save((current) =>
                        current.state === "running" &&
                        current.steps.some(
                          (held) => held.id === step.id && held.state === "running",
                        )
                          ? { ...current, progress }
                          : current,
                      ),
                    terminal: async (touched, evidenceJson) => {
                      const parsed = touchedSchema.safeParse(touched);
                      let nativeEvidence: import("@pe/agent-contracts").Observed | undefined;
                      try {
                        nativeEvidence = observedSchema.safeParse(
                          JSON.parse(evidenceJson ?? "null"),
                        ).data;
                      } catch {
                        /* Malformed evidence cannot establish an observation. */
                      }
                      await save((current) => ({
                        ...current,
                        steps: current.steps.map((held): ActionStep => {
                          if (
                            held.id !== step.id ||
                            held.transport !== "bridge" ||
                            (!parsed.success && held.bridgeReply === "touched")
                          )
                            return held;
                          const base = { ...held };
                          delete base.touched;
                          const bridgeReply: typeof held.bridgeReply = parsed.success
                            ? "touched"
                            : touched == null
                              ? "missing-touched"
                              : "invalid-touched";
                          return {
                            ...base,
                            bridgeReply,
                            ...(parsed.success ? { touched: parsed.data } : {}),
                            ...(nativeEvidence ? { nativeEvidence } : {}),
                          };
                        }),
                      }));
                    },
                    uncertain: async (reason) =>
                      save((current) => ({
                        ...current,
                        steps: current.steps.map((held) =>
                          held.id !== step.id ||
                          held.transport !== "bridge" ||
                          held.bridgeReply === "touched"
                            ? held
                            : { ...held, touched: { kind: "unknown", reason } },
                        ),
                      })),
                  }),
                );
              return step;
            });
            let result: unknown;
            let returned = false;
            let entered = false;
            // The native step runs on this owned attempt fiber; only its own exit settles it.
            const attempt = yield* Effect.exit(
              Effect.gen(function* () {
                yield* io(async () => {
                  // The step's input only: its state would be stale the moment the step moves.
                  const { state: _state, ...input } = step;
                  await journal.export(row.id, `steps/${step.id}.json`, input).catch((error) => {
                    throw refused(`Step input export failed: ${String(error)}`, "step.export");
                  });
                  row = executableActionReceiptSchema.parse(journal.rows.get(row.id) ?? row);
                  await journal.gate(row, "step");
                });
                entered = true;
                result = yield* effect(step.id);
                returned = true;
                options?.check?.(result as never);
              }),
            );
            if (Exit.isFailure(attempt)) {
              const error = Cause.squash(attempt.cause);
              yield* io(() =>
                save((current) => ({
                  ...current,
                  ...(error instanceof CommandRejected ? { refusal: error.refusal } : {}),
                  steps: current.steps.map((held) => {
                    if (held.id !== step.id) return held;
                    const outcome: DispatchFailure = !entered
                      ? {
                          state:
                            error instanceof StepFailure && error.status === 499
                              ? "cancelled"
                              : "failed",
                          error: messageOf(error),
                          status: error instanceof StepFailure ? error.status : 409,
                          notDispatched: true,
                        }
                      : returned
                        ? checkFailure(error, result)
                        : failure(error);
                    // A domain refusal cannot erase the journal's durable dispatch evidence.
                    if (held.dispatchedAt && "notDispatched" in outcome && outcome.notDispatched) {
                      const { notDispatched: _, ...uncertain } = outcome;
                      return { ...held, ...uncertain, state: "unknown" };
                    }
                    return { ...held, ...outcome };
                  }),
                })),
              );
              return yield* Effect.failCause(attempt.cause);
            }
            yield* io(async () => {
              // Persistence is outside the effect catch: a missing receipt never proves no dispatch.
              await save((current) => {
                const steps = current.steps.map(
                  (held): ActionStep =>
                    held.id === step.id
                      ? { ...held, state: "succeeded", result: structuredClone(result ?? null) }
                      : held,
                );
                const answered = steps.filter((held) => held.id === step.id);
                if (
                  !executor.retire ||
                  current.prepared.state !== "ready" ||
                  !provenOutcomes(answered).length
                )
                  return { ...current, steps };
                try {
                  const retirements = declareRetirements(executor, current, steps);
                  return { ...current, steps, retirements };
                } catch (error) {
                  declarationFailure = { error };
                  // One commit holds the answer, why no retirement was declared, and the verdict:
                  // a crash before settle leaves no "undecided" row behind a landed write.
                  return {
                    ...current,
                    ...(Array.isArray(current.retirements) ? {} : { retirements: "unrecorded" }),
                    steps: [...steps, retirementDeclarationFailure({ stepId: step.id }, error)],
                  };
                }
              });
              if (declarationFailure) throw declarationFailure.error;
            });
            return result as never;
          }),
      };
      let validated = false;
      // A Stop (or any close but a completed turn) of the command's run cancels it at its next step.
      const releaseRun = subscribeRunChanges(() => {
        try {
          commandCheckpoint(originOf(row.caller));
        } catch {
          void this.serial(async () => {
            const current = this.rows.get(row.id);
            if (current?.state !== "running") return;
            const cancelled = { ...current, cancellationRequested: true };
            try {
              await this.readOwners.get(row.id)?.requestStop();
              await this.commit([cancelled]);
              row = executableActionReceiptSchema.parse(cancelled);
            } catch (error) {
              console.error("Action cancellation could not be persisted", error);
              this.index({
                ...cancelled,
                state: "unknown",
                status: 503,
                error: `Cancellation could not be persisted: ${String(error)}`,
              });
            }
            this.notify();
          }).catch((error) => console.error("Action cancellation could not be queued", error));
        }
      });
      const authorized = Effect.gen({ self: this }, function* () {
        yield* io(() =>
          this.export(row.id, "admission.json", {
            ...admission,
            consumes: row.consumes,
            claims: row.claims,
            effects: row.effects,
          }),
        );
        yield* io(() => this.gate(row, "authorize"));
        yield* bindingStep(() => binding?.preflight?.());
        yield* io(() => this.waitForTurn(row.id));
        if (row.prepared.state !== "ready") {
          // Only a Read command's prepare records a read for its caller.
          const caller = row.caller;
          const value = yield* bindingStep(() => binding?.prepare?.()).pipe(
            Effect.provideService(
              NativeReadRecorder,
              catalogAxes[row.key]?.effect === "Read" ? (act) => recordRead(caller, act) : null,
            ),
            Effect.map((prepared) => structuredClone(executor.prepared.parse(prepared ?? null))),
          );
          yield* io(() => this.export(row.id, "preparation.json", value));
          yield* io(() => save((current) => ({ ...current, prepared: { state: "ready", value } })));
        } else {
          const value = row.prepared.value;
          yield* io(() => this.export(row.id, "preparation.json", value));
        }
        validated = true;
        yield* io(() => this.gate(row, "prepared"));
      });
      // Rule 2g: settle inside the Exit, so every exit (interruption included) commits once.
      const identity = ownerIdentity(row, crossing.parent);
      const requestId = row.id;
      const intentHash = actionIntentHash(row);
      const readOwner = this.environment?.readOwnership?.open(identity);
      if (readOwner) this.readOwners.set(row.id, readOwner);
      const settleExit = async (exit: Exit.Exit<unknown, unknown>) => {
        const descendants = await readOwner?.settle();
        const error = declarationFailure
          ? declarationFailure.error
          : Exit.isFailure(exit)
            ? Cause.squash(exit.cause)
            : undefined;
        let finished = {
          ...unsettled(row),
          ...(Exit.isSuccess(exit) && !declarationFailure
            ? settle(true, row.steps, { kind: "returned", result: exit.value })
            : {
                ...settle(validated, row.steps, { kind: "threw", error })!,
                ...(error instanceof CommandRejected ? { refusal: error.refusal } : {}),
              }),
        } as ActionReceipt;
        if (descendants?.kind === "unsettled")
          finished = {
            ...unsettled(finished),
            state: "unknown",
            error: "Required native reads have no terminal evidence",
            status: 503,
          };
        return this.serial(async () => {
          const next = actionReceiptSchema.parse({
            ...finished,
            ...(declarationFailure && !Array.isArray(finished.retirements)
              ? { retirements: "unrecorded" }
              : {}),
            steps: interruptedSteps(finished.steps),
          });
          const retained = this.rows.get(requestId);
          if (retained?.id !== requestId || actionIntentHash(retained) !== intentHash) {
            console.warn("journal-swap-intent-mismatch");
            return next;
          }
          try {
            await this.commit([next]);
          } catch (error) {
            if (error instanceof JournalChanged) throw error;
            this.index({
              ...row,
              state: "unknown",
              error: `Completion could not be persisted: ${String(error)}`,
              steps: interruptedSteps(row.steps),
              status: 503,
            });
            this.notify();
            throw error;
          }
          const committed = structuredClone(this.rows.get(requestId)!);
          this.notify();
          return committed;
        }, "owned").finally(() => {
          this.activeCallers.delete(row.id);
          this.readOwners.delete(row.id);
          releaseRun();
          releaseDispatch.forEach((release) => release());
        });
      };
      // Rule 10, durable command: the attempt is forked into the journal's scope under the
      // journal's identity. The submitting request is its causal parent and cannot reach it.
      attempts.fork(
        row.id,
        Effect.uninterruptibleMask((restore) =>
          restore(
            authorized.pipe(
              Effect.andThen(() => executor.run(context, execution)),
              Effect.map((result) =>
                definition.result ? definition.result.parse(result) : result,
              ),
            ),
          ).pipe(
            Effect.exit,
            // Every exit retires what its proven writes declared, a Stop included (K3). A failed
            // retirement fails an otherwise successful run.
            Effect.flatMap((exit) =>
              io(() => this.retireDeclared(row.id, "attempt")).pipe(
                Effect.exit,
                Effect.map((retired) => {
                  row = executableActionReceiptSchema.parse(this.rows.get(row.id) ?? row);
                  return Exit.isSuccess(exit) && Exit.isFailure(retired) ? retired : exit;
                }),
              ),
            ),
            Effect.flatMap((exit) => io(() => settleExit(exit))),
            Effect.tapCause((cause) =>
              Effect.sync(() =>
                console.error("action-journal: completion failed", Cause.pretty(cause)),
              ),
            ),
          ),
        ).pipe(Effect.provideService(RequestIdentity, identity)),
      );
      return structuredClone(row);
    }, "admission").catch(async (error) => {
      if (error instanceof JournalChanged) {
        await this.load();
        return undefined;
      }
      throw error;
    });
    return admitted ?? this.invoke(raw, crossing, authorize);
  }
  /**
   * Signal the running action's in-flight bridge request. `signal` is given the step id, which IS
   * the requestId the step was dispatched under, so the host can reach it past the session gate.
   * Returns the still-running row, and whether a cancel reached a running native request
   * (`signalled`); a Stop with nothing to signal is still saved and fences the next step.
   */
  async cancel(id: string): Promise<{ receipt: ActionReceipt; signalled: boolean }> {
    const requireRunning = () => {
      const row = this.rows.get(id);
      if (!row) throw Error(`Action '${id}' has no admitted receipt`);
      if (row.state !== "running")
        throw Error(`Action '${id}' is ${row.state}; only an active action can be cancelled`);
      return row;
    };
    await this.load();
    requireRunning();
    await this.readOwners.get(id)?.requestStop();
    const { row, step } = await this.serial(async () => {
      const row = { ...requireRunning(), cancellationRequested: true };
      const step = row.steps.find((step) => step.state === "running" && step.kind === "native");
      await this.commit([row]);
      this.notify();
      return { row, step };
    });
    let signalled = false;
    if (step) {
      const cancel = this.environment?.resolve(row.key).cancel;
      if (!cancel || !this.owners) throw Error("Native cancellation is unavailable");
      // op.cancel to Revit, owned by the journal like the attempt (rule 11: never an interrupt). A
      // concurrent Stop on this step joins the send already running and sends nothing new.
      const exit = await joined(this.owners.cancels.fork(step.id, cancel(step.id)));
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      const answer: unknown = exit.value;
      signalled = !(
        typeof answer === "object" &&
        answer !== null &&
        "cancelled" in answer &&
        answer.cancelled === false
      );
    }
    return { receipt: (await this.list(undefined, id))[0] ?? row, signalled };
  }

  /**
   * Retire what a command declared over its recorded proven outcomes (WorkCommit.tla Retire). The
   * attempt's exit and recovery share it, so neither re-enters the executor body. Exception to "a
   * continuation checks live trust": it passes no gate, because it only records a write that already
   * landed. What holds: each cell retires against the row's frozen `consumes`, so a newer edit
   * survives, a path already fulfilled is never retired twice, and recovery runs it as the row's
   * stored caller.
   */
  private async retireDeclared(id: string, via: "attempt" | "recovery"): Promise<void> {
    const row = executableActionReceiptSchema.parse(this.rows.get(id));
    const steps: ActionStep[] = [];
    for (const { work, route, paths } of owedRetirements(row)) {
      const result = await this.retireCells(row, work, route, paths);
      steps.push({
        id: randomUUID(),
        kind: "publication",
        key: "work.retire",
        input: { work, route, paths },
        state: "succeeded",
        result,
      });
      emitRuntimeTrace(this, () => ({
        kind: "work-retire",
        via,
        paths: paths.length,
        retired: result.retired.length,
      }));
    }
    // A declaration that owes nothing still completes: the empty fact keeps the row from owing.
    if (!steps.length && Array.isArray(row.retirements) && !retirementRecorded(row))
      steps.push({
        id: randomUUID(),
        kind: "publication",
        key: "work.retire",
        input: { paths: [] },
        state: "succeeded",
        result: { retired: [], fulfilled: [] },
      });
    // A recovery that declared a retirement says so once, even when nothing was left to retire.
    const held = this.rows.get(id);
    const resettle =
      via === "recovery" &&
      Array.isArray(row.retirements) &&
      !(held && "error" in held && held.error === recoveredOnly);
    if (!steps.length && !resettle) return;
    await this.serial(async () => {
      const current = this.rows.get(id);
      if (!current) throw Error(`Action ${id} disappeared before retirement publication`);
      const next = actionReceiptSchema.parse({
        ...(via === "recovery"
          ? {
              ...unsettled(current),
              state: "incomplete",
              error: recoveredOnly,
              status: 503,
              result: null,
            }
          : current),
        steps: [...current.steps, ...steps],
      });
      await this.commit([next]);
      this.notify();
    });
  }
  /** Conditionally retire each consumed edit that still stands in live Work. */
  private async retireCells(
    row: ExecutableActionReceipt,
    key: WorkKey,
    route: string,
    paths: readonly WorkPath[],
  ) {
    const work = this.environment?.work;
    // Host-owned reconciliation: the uncaptured view carries the retained write history.
    const current = await work?.viewUncaptured(key, route);
    const original = row.consumes.find(
      (dependency) =>
        dependency.kind === "work" && workKey(dependency.probe.handle.key) === workKey(key),
    );
    if (!work || !current || original?.kind !== "work")
      throw Error("Consumed Work is unavailable for retirement");
    const patches: RouteStatePatch[] = [];
    const retired: WorkPath[] = [];
    const consumedAt = original.probe.handle.revision;
    const history = current.history;
    // The revision that last wrote a cell: its newest retained touching write, else the consumed
    // revision when history still covers every write since, else unknown.
    const writtenAt = (path: WorkPath) =>
      history?.acks.findLast((ack) => ack.patches.some((patch) => overlaps(patch.path, path)))
        ?.revision ?? (history && history.from <= consumedAt + 1 ? consumedAt : null);
    for (const path of paths) {
      const before = valueAt(original.expected, path) as CellLike | undefined;
      const now = valueAt(current.doc, path) as CellLike | undefined;
      if (!before?.edit || !now) continue;
      const next = cellPatches(path.slice(0, -1).map(String), String(path.at(-1)), now, {
        kind: "retire",
        consumedAt,
        writtenAt: writtenAt([...path, "edit"]),
      });
      if (next.length) retired.push([...path]);
      patches.push(...next);
    }
    if (!patches.length)
      return { retired, revision: current.revision, patches, fulfilled: [...paths] };
    const publication = await work.publish(key, route, patches, current.revision, row.id);
    if (!publication.ok) throw new ActionIncomplete("Work retirement did not land", publication);
    return { retired, revision: publication.revision, patches, fulfilled: [...paths] };
  }
  /** One SDK read per row at a time: a second caller (boot beside a connect) awaits the first. */
  private readonly recovering = new Map<string, Promise<ActionReceipt>>();
  recover(id: string): Promise<ActionReceipt> {
    const held = this.recovering.get(id);
    if (held) return held;
    const run = this.recoverOnce(id).finally(() => this.recovering.delete(id));
    this.recovering.set(id, run);
    return run;
  }
  private async recoverOnce(id: string): Promise<ActionReceipt> {
    const original = (await this.list(undefined, id))[0];
    if (!original) throw Error(`Action '${id}' has no admitted receipt`);
    if (original.refusal?.kind === "domain" && original.refusal.code === "historical-schema")
      return original;
    if (original.state !== "unknown" && original.state !== "incomplete") return original;
    if (original.retirements === "unrecorded") return original;
    const asked = original.steps.filter(unanswered);
    const executor = asked.length ? this.environment?.resolve(original.key) : undefined;
    if (original.prepared.state !== "ready") return original;
    const recover = executor?.recover;
    if (asked.length && !recover) throw Error("This command has no recovery adapter");
    executor?.prepared.parse(original.prepared.value);
    // This boot's interruption, an answer this call reads, or a retirement the row still owes.
    const interrupted = this.interrupted.delete(id);
    if (!asked.length && !interrupted && !this.owesRetirement(original)) return original;
    const updates: {
      step: ActionStep;
      evidence: unknown;
      observation?: Extract<ReceiptFact, { kind: "native" }>;
    }[] = [];
    for (const step of asked)
      try {
        const update = await recover?.(
          structuredClone(step),
          structuredClone(original.prepared.value),
          structuredClone(original.target),
        );
        if (!update) continue;
        if (
          update.step.id !== step.id ||
          update.step.key !== step.key ||
          update.step.kind !== step.kind ||
          update.step.transport !== step.transport ||
          canonicalRouteInput(update.step.input) !== canonicalRouteInput(step.input) ||
          (step.process &&
            update.step.process &&
            canonicalRouteInput(step.process) !== canonicalRouteInput(update.step.process))
        )
          throw Error("Recovery cannot change a step's immutable intent or process");
        // Recovery supplies a new outcome. Obsolete fields from the previous state are not
        // part of that outcome; the journal retains immutable intent and dispatch evidence.
        const variant = actionStepSchema.options
          .map((option) => option.options)
          .flat()
          .find(
            (schema) =>
              schema.shape.state.value === update.step.state &&
              schema.shape.transport.safeParse(update.step.transport).success &&
              "opReceipt" in schema.shape === "opReceipt" in update.step,
          )!;
        update.step = actionStepSchema.parse({
          ...variant.strip().parse(update.step),
          ...(step.process ? { process: step.process } : {}),
          ...(step.dispatchedAt ? { dispatchedAt: step.dispatchedAt } : {}),
        });
        updates.push({
          ...update,
          evidence:
            step.state !== update.step.state
              ? { previous: step, receipt: update.evidence }
              : update.evidence,
        });
      } catch (error) {
        updates.push({ step, evidence: { error: String(error) } });
      }
    const recovered = await this.serial(async () => {
      const current = this.rows.get(id)!;
      // A read that changed no step proves nothing new and writes no revision.
      const changed = updates.some(
        ({ step }) =>
          canonicalRouteInput(step) !==
          canonicalRouteInput(original.steps.find((held) => held.id === step.id)),
      );
      if (canonicalRouteInput(current) !== canonicalRouteInput(original))
        return structuredClone(current);
      let nextRow: ActionReceipt = {
        ...current,
        steps: current.steps.map(
          (step) => updates.find((update) => update.step.id === step.id)?.step ?? step,
        ),
        recovery: [
          ...current.recovery.filter(
            (entry) => !updates.some((update) => update.step.id === entry.stepId),
          ),
          ...updates.map((update) => ({
            stepId: update.step.id,
            at: new Date(this.now()).toISOString(),
            evidence: update.evidence,
          })),
        ],
      };
      // Every step answered but the executor never finished: known effects, not an unknown outcome
      // (b3b3c878). Its declared retirement below then runs from the stored data.
      // Only an answer read now (or this boot's interruption) settles it: a row the live path left
      // unknown for unproven native reads keeps that verdict.
      const finished =
        (changed || interrupted) &&
        nextRow.state === "unknown" &&
        nextRow.steps.length > 0 &&
        !nextRow.steps.some(unanswered);
      if (!changed && !finished) return structuredClone(current);
      if (
        current.retirements !== "none" &&
        provenOutcomes(updates.map(({ step }) => step)).length
      ) {
        // The action envelope already seals the command key and the host build through preparation.
        const admitted = this.receipts.get(this.actionReceipt.get(id) ?? "")?.stamp;
        const active = this.stamp();
        let error: unknown = Error(noRetirementRecord);
        if (active && admitted?.build === active.build && admitted.commit === active.commit) {
          try {
            nextRow.retirements = declareRetirements(executor, current, nextRow.steps);
            error = undefined;
          } catch (thrown) {
            error = thrown ?? Error(noRetirementRecord);
          }
        }
        if (error !== undefined) {
          if (!Array.isArray(current.retirements)) nextRow.retirements = "unrecorded";
          else nextRow.steps.push(retirementDeclarationFailure({}, error));
        }
      }
      const settled =
        (nextRow.retirements === "unrecorded"
          ? { state: "incomplete" as const, error: noRetirementRecord, status: 503, result: null }
          : settle(true, nextRow.steps, { kind: "recovered" })) ??
        (finished
          ? {
              state: "incomplete" as const,
              error: nextRow.retirements === "undecided" ? noRetirementRecord : retirementPending,
              status: 503,
              result: null,
            }
          : null);
      if (settled) nextRow = { ...unsettled(nextRow), ...settled } as ActionReceipt;
      nextRow = actionReceiptSchema.parse(nextRow);
      const native = updates.flatMap((update) => {
        if (!update.observation) return [];
        const body = update.observation;
        const old = [...this.receipts.values()].find(
          (r) =>
            r.body.kind === "native" &&
            canonicalRouteInput(r.body.localRef) === canonicalRouteInput(body.localRef),
        );
        if (old && canonicalRouteInput(old.body) === canonicalRouteInput(body)) return [];
        return [
          receiptSchema.parse({
            schema: 1,
            id: old?.id ?? randomUUID(),
            revision: (old?.revision ?? 0) + 1,
            at: new Date(this.now()).toISOString(),
            // SDK recovery proves an outcome, not the build of the native producer.
            stamp: null,
            join: this.joinForRequest(update.step.id),
            body,
          }),
        ];
      });
      await this.commit([nextRow], native);
      this.notify();
      return structuredClone(nextRow);
    });
    // Retire only after every effect has a confirmed answer, from the row's stored data.
    if (this.owesRetirement(recovered)) {
      // Boot and connect run outside any request, so Work would read an anonymous author. The
      // retirement carries the row's own caller, as the live request did (drive 3 case 1).
      // effect-edge: als-crossing
      // A failure leaves the row owing it, so the next boot or connect drains it again.
      await withInvocationContext({ caller: recovered.caller }, () =>
        this.retireDeclared(id, "recovery"),
      );
      return (await this.list(undefined, id))[0] ?? recovered;
    }
    return recovered;
  }
  /**
   * K1b's automatic caller of `recover`. At boot (no session) it asks about every unknown row,
   * whatever its target, and retires each row this load interrupted once; on a bridge connect it
   * asks once about each unknown row on that session with an unanswered step, and retries a pending
   * retirement. A row the SDK cannot settle waits for the next connect.
   */
  /**
   * Owed retirement: proven effect success and no completion fact, whoever settled the row (never a
   * verdict string), so an attempt whose own retirement threw drains at the next boot, connect or
   * recover like any other. Draining is idempotent: fulfilled paths are skipped, and a replay after
   * the Work commit reads that commit by identity.
   */
  private owesRetirement(row: ActionReceipt): boolean {
    return (
      Array.isArray(row.retirements) &&
      (row.state === "unknown" || row.state === "incomplete") &&
      row.prepared.state === "ready" &&
      row.target.kind !== "unavailable-original" &&
      !row.steps.some((step) => step.state === "unknown" || step.state === "running") &&
      !retirementRecorded(row)
    );
  }
  async reconcile(session?: string): Promise<void> {
    // This boot's interrupted rows first, so old rows the SDK cannot settle never queue ahead.
    const rows = (await this.list()).sort(
      (a, b) => +this.interrupted.has(b.id) - +this.interrupted.has(a.id),
    );
    for (const row of rows)
      if (
        session === undefined
          ? row.state === "unknown" || this.interrupted.has(row.id) || this.owesRetirement(row)
          : (this.interrupted.has(row.id) ||
              this.owesRetirement(row) ||
              (row.state === "unknown" && row.steps.some(unanswered))) &&
            (await targetsSession(row, session))
      )
        await this.recover(row.id).catch((error) =>
          console.error(`action-journal: reconcile ${row.id} failed`, error),
        );
  }
  /**
   * Host shutdown, last of the host's finalizers: refuse admission, join every admitted command
   * (the bridge closed earlier, so one waiting on Revit has already failed typed), then flush the
   * write tail. The flush is the journal's last write: every write after it is refused.
   */
  async close(): Promise<void> {
    // Idempotent: a runtime's scope finalizer may follow an explicit close.
    if (this.flushed) return;
    this.closing = true;
    // Join, never interrupt: an admitted command settles from its own evidence (rule 10).
    const open = () =>
      this.owners ? [...this.owners.attempts.map, ...this.owners.cancels.map] : [];
    for (let fibers = open(); fibers.length; fibers = open())
      await Promise.all(fibers.map(([, fiber]) => joined(fiber)));
    await this.serial(async () => {
      this.flushed = true;
    });
  }
  /** The journal's one write lock. Never await the bridge inside it: the bridge journals through it. */
  private serial<A>(
    work: () => Promise<A>,
    mode: "refresh" | "owned" | "admission" = "refresh",
  ): Promise<A> {
    if (this.flushed) return Promise.reject(Error("The action journal closed with its host"));
    const next = this.tail
      .catch((error) => {
        console.error("action-journal: asynchronous operation failed", error);
        return undefined;
      })
      .then(async () => {
        if (mode === "refresh") await this.load();
        for (;;) {
          try {
            return await work();
          } catch (error) {
            if (!(error instanceof JournalChanged) || mode === "admission") throw error;
            await this.load();
          }
        }
      });
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  private async load(): Promise<void> {
    if (this.diskWrite) await this.diskWrite.catch(() => {});
    const read = this.saved.read();
    if (read.kind === "unavailable" && !(read.error instanceof StateRejected)) {
      this.readable(false);
      throw read.error;
    }
    this.readable(true);
    if (read.kind === "ok") return;
    if (this.header || (read.kind === "unavailable" && !this.discarded))
      this.discarded = new Date(this.now()).toISOString();
    // A journal that is gone takes its rows with it: readers hear so, as they hear any change.
    const held = this.rows.size > 0;
    this.clearProjection();
    if (held) this.notify();
  }

  /** Whether the journal on disk could be read at its last load; projection readers hear a change. */
  private readable(now: boolean): void {
    if (this.unreadable !== now) return;
    this.unreadable = !now;
    this.notify();
  }

  private clearProjection(): void {
    this.rows.clear();
    this.receipts.clear();
    this.mappings.clear();
    this.actionReceipt.clear();
    this.stepAction.clear();
    this.interrupted.clear();
    this.fresh = [];
    this.minted.clear();
    this.pendingRecovery = [];
    this.blockedActions.clear();
    this.factCount = this.lines = this.bytes = this.compacted = 0;
    this.header = this.needsNewline = false;
  }

  private install({ snapshot, size, needsNewline }: ReturnType<typeof decodeJournal>): true {
    const folded = this.fold(snapshot);
    // Publish the recovered indexes together, after every decode and validation succeeded.
    this.clearProjection();
    for (const [key, id] of folded.mappings) this.mappings.set(key, id);
    for (const receipt of folded.receipts.values()) this.keep(receipt);
    for (const row of folded.rows) this.index(row);
    for (const id of folded.interrupted) this.interrupted.add(id);
    this.blockedActions = folded.blocked;
    this.fresh = folded.fresh;
    this.minted = new Set(folded.fresh);
    this.pendingRecovery = folded.changed;
    this.discarded =
      snapshot.discarded ?? (snapshot.dropped ? new Date(this.now()).toISOString() : null);
    this.lines = snapshot.lines;
    this.bytes = size;
    this.header = true;
    this.needsNewline = needsNewline;
    this.notify();
    return true;
  }

  /** Build a complete cold projection without changing the journal or its live indexes. */
  private fold(snapshot: NonNullable<ReturnType<typeof readJournalSnapshot>>) {
    const blocked = new Set(snapshot.blocked);
    const byKey = new Map<string, Set<string>>();
    const byId = new Map<string, Set<string>>();
    const link = (key: string, id: string) => {
      if (!byKey.has(key)) byKey.set(key, new Set());
      if (!byId.has(id)) byId.set(id, new Set());
      byKey.get(key)!.add(id);
      byId.get(id)!.add(key);
    };
    for (const [key, id] of snapshot.mappings) link(key, id);
    const receipts = new Map<string, Receipt>();
    const actionIds = new Map<string, string>();
    const conflictingReceipts = new Set<string>();
    const joins = new Map<string, [string, string][]>();
    for (const receipt of snapshot.receipts) {
      const previous = receipts.get(receipt.id);
      const action = receipt.body.kind === "action" ? receipt.body.value : undefined;
      const priorAction = previous?.body.kind === "action" ? previous.body.value.id : undefined;
      if (
        previous &&
        (priorAction !== action?.id ||
          (previous.revision === receipt.revision &&
            canonicalRouteInput(previous) !== canonicalRouteInput(receipt)))
      ) {
        conflictingReceipts.add(receipt.id);
        if (priorAction) blocked.add(priorAction);
        if (action) blocked.add(action.id);
      }
      if (action) {
        const existing = actionIds.get(action.id);
        if (existing && existing !== receipt.id) blocked.add(action.id);
        actionIds.set(action.id, receipt.id);
        const pairs = joins.get(action.id) ?? [];
        const join = this.rootJoin(
          action.id,
          receipt.join.threadId ? action.caller : undefined,
          receipt.join,
          (kind, localId, id) => {
            if (!id) return "";
            const key = JSON.stringify([kind, localId]);
            pairs.push([key, id]);
            link(key, id);
            return id;
          },
        );
        joins.set(action.id, pairs);
        if (canonicalRouteInput(join) !== canonicalRouteInput(receipt.join)) blocked.add(action.id);
      }
      if (!previous || receipt.revision > previous.revision) receipts.set(receipt.id, receipt);
    }
    const conflicts = (key: string, id: string) =>
      (byKey.get(key)?.size ?? 0) > 1 || (byId.get(id)?.size ?? 0) > 1;
    for (const [id, pairs] of joins)
      if (pairs.some(([key, value]) => conflicts(key, value))) blocked.add(id);
    for (const [key, id] of snapshot.mappings) {
      if (!conflicts(key, id)) continue;
      try {
        const pair = z
          .tuple([z.enum(["action", "action-request"]), z.string()])
          .safeParse(JSON.parse(key));
        if (pair.success) blocked.add(pair.data[1]);
      } catch {
        /* An opaque key need not carry an action ID. */
      }
    }
    const mappings = new Map(snapshot.mappings.filter(([key, id]) => !conflicts(key, id)));
    const fresh: string[] = [];
    for (const [id, receipt] of receipts) {
      if (conflictingReceipts.has(id)) {
        receipts.delete(id);
        continue;
      }
      if (receipt.body.kind !== "action") continue;
      const action = receipt.body.value.id;
      if (blocked.has(action)) {
        receipts.delete(id);
        continue;
      }
      for (const [key, value] of joins.get(action) ?? []) {
        if (mappings.has(key)) continue;
        mappings.set(key, value);
        fresh.push(key);
      }
      const unsealed = receiptSchema.safeParse(this.unseal(action, receipt));
      if (unsealed.success) receipts.set(id, unsealed.data);
    }
    const interrupted = new Set<string>();
    const rows: ActionReceipt[] = [];
    const current = [...receipts.values()].flatMap((r) =>
      r.body.kind === "action" ? [r.body.value] : [],
    );
    const changed: ActionReceipt[] = [];
    for (const row of current) {
      if (this.owners && FiberMap.hasUnsafe(this.owners.attempts.map, row.id)) {
        rows.push(row);
        continue;
      }
      let next = row;
      if (
        row.retirements === "unrecorded" &&
        (row.state === "running" || row.state === "unknown")
      ) {
        next = {
          ...unsettled(row),
          state: "incomplete",
          error: noRetirementRecord,
          status: 503,
          result: null,
        };
      } else if (row.state === "running") {
        interrupted.add(row.id);
        const steps = interruptedSteps(row.steps);
        next = {
          ...unsettled(row),
          steps,
          ...settle(row.prepared.state === "ready", steps, { kind: "interrupted" })!,
        } as ActionReceipt;
      }
      if (next.steps.some((step) => step.state === "running"))
        next = { ...next, steps: interruptedSteps(next.steps) };
      next = actionReceiptSchema.parse(next);
      rows.push(next);
      if (canonicalRouteInput(next) !== canonicalRouteInput(row)) changed.push(next);
    }
    return { mappings, receipts, blocked, fresh, interrupted, rows, changed };
  }

  private async append(text: string) {
    // On Windows an append-only handle cannot truncate. Use positional writes on this handle.
    const file = await open(this.path, "r+").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new JournalChanged("The action journal disappeared");
      throw error;
    });
    const attempted = Buffer.from(text);
    try {
      const hash = createHash("sha256");
      // Reuse a bounded buffer across serialized writes. The hash still reads to EOF.
      const capacity = Math.min(4 << 20, Math.max(4096, 2 ** Math.ceil(Math.log2(this.bytes + 1))));
      if (!this.verificationBuffer || this.verificationBuffer.length < capacity)
        this.verificationBuffer = Buffer.allocUnsafe(capacity);
      const buffer = this.verificationBuffer;
      for (let position = 0; ; ) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
      if (!this.saved.matchesDigest(hash.digest("hex")))
        throw new JournalChanged("The action journal changed before append");
      try {
        for (let offset = 0; offset < attempted.length; ) {
          const { bytesWritten } = await file.write(
            attempted,
            offset,
            attempted.length - offset,
            this.bytes + offset,
          );
          if (!bytesWritten) throw Error("The action journal append made no progress");
          offset += bytesWritten;
        }
      } catch (error) {
        // Only undo bytes from this attempt, through the handle we actually appended to.
        const suffix = Buffer.alloc(attempted.length);
        const { bytesRead } = await file.read(suffix, 0, suffix.length, this.bytes);
        if (
          bytesRead > 0 &&
          attempted.subarray(0, bytesRead).equals(suffix.subarray(0, bytesRead)) &&
          (await file.stat()).size === this.bytes + bytesRead
        )
          await file.truncate(this.bytes);
        throw error;
      }
    } finally {
      await file.close();
    }
  }

  private async commit(rows: readonly ActionReceipt[] = [], facts: readonly Receipt[] = []) {
    const writing = this.commitRows(rows, facts);
    this.diskWrite = writing;
    try {
      await writing;
    } finally {
      this.diskWrite = undefined;
    }
  }

  /** Append the revisions these rows and facts make, and any freshly minted mappings. */
  private async commitRows(rows: readonly ActionReceipt[], facts: readonly Receipt[]) {
    if (this.pendingRecovery.length) {
      const changes = new Map(this.pendingRecovery.map((row) => [row.id, row]));
      for (const row of rows) changes.set(row.id, row);
      rows = [...changes.values()];
    }
    // File checkpoints in the same append as the confirmed receipt, including recovery.
    rows = rows.map((row) => {
      if (row.state !== "succeeded" || !row.steps.some((step) => step.state === "succeeded"))
        return row;
      const readingHashes = Object.fromEntries(
        row.consumes.flatMap((value, index) =>
          value.kind === "work"
            ? []
            : [
                [
                  value.kind === "file" ? `file:${value.probe.path}` : `${value.kind}:${index}`,
                  (value.kind === "capture" || value.kind === "file" || value.kind === "member") &&
                  value.expected !== null
                    ? value.expected
                    : createHash("sha256").update(canonicalRouteInput(value)).digest("hex"),
                ],
              ],
        ),
      );
      const snapshots = row.consumes.flatMap((value) => {
        if (value.kind !== "work") return [];
        const snapshot = {
          address: value.probe.handle.key,
          workRevision: value.probe.handle.revision,
          readingHashes,
        };
        return [
          {
            ...snapshot,
            id: createHash("sha256").update(canonicalRouteInput(snapshot)).digest("hex"),
          },
        ];
      });
      return actionReceiptSchema.parse({ ...row, snapshots });
    });
    const at = new Date(this.now()).toISOString();
    const receipts = rows.flatMap((row) => {
      const old = this.receipts.get(this.actionReceipt.get(row.id) ?? "");
      if (
        old?.body.kind === "action" &&
        canonicalRouteInput(old.body.value) === canonicalRouteInput(row)
      )
        return [];
      return [
        receiptSchema.parse({
          schema: 1,
          id: old?.id ?? randomUUID(),
          revision: (old?.revision ?? 0) + 1,
          at,
          stamp: old ? old.stamp : this.stamp(),
          join: old?.join ?? this.rootJoin(row.id, row.caller),
          body: { kind: "action", value: row },
        }),
      ];
    });
    receipts.push(...facts);
    const lines = [
      ...this.fresh.map((key) => ({ mapping: [key, this.mappings.get(key)] })),
      ...receipts.map((receipt) => this.line(receipt)),
    ];
    const append = this.header;
    let written: string | undefined;
    if (lines.length) {
      const text = `${this.header ? (this.needsNewline ? "\n" : "") : this.headerLine()}${lines
        .map((line) => `${JSON.stringify(line)}\n`)
        .join("")}`;
      if (append) await this.append(text);
      else
        updateFence(
          this.file,
          (current) => {
            if (current.kind === "ok")
              throw new JournalChanged("Journal appeared after its last read");
            if (current.kind === "unavailable" && !this.discarded) throw current.error;
            return text;
          },
          (bytes) => bytes,
        );
      written = text;
      this.header = true;
      this.needsNewline = false;
      this.lines += lines.length;
      this.bytes += Buffer.byteLength(text);
    }
    this.pendingRecovery = [];
    this.fresh = [];
    for (const row of rows) this.index(row);
    for (const receipt of receipts) this.keep(receipt);
    this.committed.push(...receipts);
    if (written) this.saved.committed(true, written, append);
    if (
      this.lines > 2 * Math.max(this.receipts.size, 1000) ||
      this.bytes > Math.max(2 * this.compacted, COMPACT_BYTES) ||
      this.factCount > this.retain + Math.max(this.retain / 10, 1)
    )
      await this.compact();
  }

  private index(row: ActionReceipt) {
    this.rows.set(row.id, row);
    for (const step of row.steps) this.stepAction.set(step.id, row.id);
  }
  private keep(receipt: Receipt) {
    if (receipt.body.kind !== "action" && !this.receipts.has(receipt.id)) this.factCount++;
    this.receipts.set(receipt.id, receipt);
    if (receipt.body.kind === "action") this.actionReceipt.set(receipt.body.value.id, receipt.id);
  }

  /** Commands keep their immutable identity and outcome forever; only telemetry facts expire. */
  private async compact(keepMappings = false) {
    const facts = [...this.receipts.values()].filter((receipt) => receipt.body.kind !== "action");
    for (const receipt of facts.slice(0, Math.max(0, facts.length - this.retain))) {
      this.receipts.delete(receipt.id);
      this.factCount--;
    }
    const named = new Set(
      [...this.receipts.values()].flatMap((r) => [
        ...Object.values(r.join),
        ...(r.body.kind === "queue" ? [r.body.processSessionId] : []),
      ]),
    );
    if (!keepMappings)
      for (const [key, id] of this.mappings)
        if (!named.has(id) && !this.minted.has(key)) this.mappings.delete(key);
    const lines = [
      ...[...this.mappings].map((mapping) => ({ mapping })),
      ...[...this.receipts.values()].map((receipt) => this.line(receipt)),
    ];
    const text = `${this.headerLine()}${lines.map((line) => `${JSON.stringify(line)}\n`).join("")}`;
    updateState(
      this.file,
      () => text,
      (bytes) => bytes,
    );
    this.saved.committed(true, text);
    this.bytes = this.compacted = Buffer.byteLength(text);
    this.header = true;
    this.fresh = [];
    this.minted = new Set();
    this.lines = lines.length;
  }
}
