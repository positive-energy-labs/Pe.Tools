import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { Context } from "effect";
import { z } from "zod";
import { sdkSchema } from "@pe/host-contracts/decoders";
import {
  updateSourceSchema,
  type MachineLeg,
  type MachineUpdate,
  type UpdateLifecycle,
  type UpdateSource,
  type UpdateProgress,
  type UpdateEvidence,
  type UpdateOutcome,
  type FinalUpdateOutcome,
  INSTALL_FAILED,
  type UpdateResult,
  updateAppReady,
  updateInProgress,
  isOfferedUpdate,
  type UpdateVerdict,
} from "@pe/agent-contracts";
import {
  opResultArgv,
  updateApplyArgv,
  updateCheckArgv,
  type Envelope,
  type UpdatePlan,
  type UpdateReceipt,
} from "@pe/host-contracts/pe-revit-contract";
import {
  createStateCache,
  fenceKind,
  stateMarker,
  StateRejected,
  updateFence,
} from "@pe/host-contracts/kinds";
import { readUpdateTimings } from "./update-timings.ts";

const PREPARATION_MS = 15 * 60_000;
export const LATE_HANDOFF_WARNING_MS = 5_000;
export const UPDATE_EVIDENCE_MS = 30_000;
const READ_MS = 10_000;
const RESULT_MS = 120_000;
const UNREADABLE = "Tools could not read its saved update status. The file was kept. Try again.";
const RECHECK =
  "The saved update status could not confirm whether this plan was already applied. Check for updates again before applying this plan.";

async function bounded<A>(read: Promise<A>, ms: number, signal?: AbortSignal): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal?.reason);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(Error("The updater did not answer in time.")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

const blocker = z.object({ code: z.string(), detail: z.string() });
const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string().nullable() });
const step = z.object({
  observedAtUtc: z.string(),
  detail: z.string().nullable(),
  exitCode: z.number().int().nullable(),
});
// The pinned SDK writes these steps to the apply response and the worker journal.
const leg = z.union([
  step.extend({ name: z.literal("admission"), status: z.literal("refused") }),
  step.extend({ name: z.literal("download"), status: z.enum(["ok", "failed"]) }),
  step.extend({ name: z.templateLiteral(["stop:", z.number()]), status: z.enum(["ok", "failed"]) }),
  step.extend({ name: z.literal("failure"), status: z.literal("failed") }),
  step.extend({ name: z.literal("handoff"), status: z.literal("ok") }),
  step.extend({
    name: z.literal("install"),
    status: z.enum(["none", "started", "ok", "failed", "refused", "unobserved"]),
  }),
  step.extend({ name: z.literal("relaunch"), status: z.enum(["waiting", "ok", "failed"]) }),
  step.extend({
    name: z.templateLiteral(["reopen:", z.string()]),
    status: z.enum(["ok", "failed"]),
  }),
  step.extend({ name: z.literal("successor"), status: z.enum(["ok", "failed", "unproven"]) }),
  step.extend({ name: z.literal("restore"), status: z.enum(["ok", "incomplete"]) }),
  step.extend({ name: z.literal("timings"), status: z.literal("failed") }),
  step.extend({ name: z.literal("done"), status: z.enum(["ok", "warning"]) }),
]);
const sdkReceipt = sdkSchema("UpdateReceipt").shape;
const receiptSchema = z.object({
  state: z.enum(["running", "ok", "failed", "refused", "abandoned"]),
  requestId: z.string().min(1),
  planId: z.string().min(1),
  receiptPath: z.string().min(1),
  reopen: z.array(z.string()),
  restartYears: z.array(z.number().int()),
  legs: z.array(leg),
  // beta.210: the stub's identity lets the SDK read a lost stub as abandoned; older receipts lack it.
  stub: processIdentity.nullable(),
  outcome: sdkReceipt.outcome,
  timings: sdkReceipt.timings,
  timingsStatus: sdkReceipt.timingsStatus,
});
type Receipt = z.infer<typeof receiptSchema>;
type ReceiptLeg = Receipt["legs"][number];
const planSchema: z.ZodType<UpdatePlan> = z.object({
  installedRoot: z.string(),
  available: z.boolean(),
  blockers: z.array(blocker),
  current: z.string(),
  effects: z.object({
    close: z.array(processIdentity),
    reopen: z.array(z.string()),
    restartYears: z.array(z.number().int()),
  }),
  feed: z.string(),
  latest: z.string().nullable(),
  msi: z
    .object({ digest: z.string(), name: z.string(), size: z.number(), url: z.string() })
    .nullable(),
  observedAtUtc: z.string(),
  planId: z.string().min(1),
  product: z.string(),
  quiet: z.boolean(),
  revits: z.array(
    z.object({
      ...processIdentity.shape,
      answering: z.boolean(),
      blockers: z.array(blocker),
      custody: z.string(),
      documents: z.array(
        z.object({
          central: z.string().nullable(),
          isModified: z.boolean(),
          openId: z.string().nullable(),
          path: z.string().nullable(),
          persistence: z.string().nullable(),
          reopenSource: z.string().nullable(),
          title: z.string().nullable(),
        }),
      ),
      idle: z.boolean(),
      modal: z.unknown().nonoptional().nullable(),
      queue: z.unknown().nonoptional().nullable(),
      sessionId: z.string().nullable(),
      unknown: z.boolean(),
      year: z.number().int(),
    }),
  ),
});

/** Validate without projecting: all confirmed SDK fields survive unchanged. */
function validateUpdatePlan(value: unknown): UpdatePlan {
  const plan = planSchema.parse(value);
  if (plan.available && !isOfferedUpdate(plan))
    throw Error("An available update must name its version.");
  return value as UpdatePlan;
}
function validateReceipt(value: unknown, requestId: string, planId: string): Receipt {
  const receipt = receiptSchema.parse(value);
  if (receipt.requestId !== requestId || receipt.planId !== planId)
    throw Error("Update receipt does not match the admitted request and plan.");
  return receipt;
}

export const unreadLeg = (): MachineLeg => ({
  observedAtUtc: null,
  attemptedAtUtc: null,
  error: null,
});
const admissionSchema = z.object({
  requestId: z.uuid(),
  planId: z.string().min(1),
  admittedAtUtc: z.iso.datetime(),
  deadlineAtUtc: z.iso.datetime(),
  port: z.number().int().min(1).max(65535).nullable(),
  revits: z.array(z.object({ pid: z.number(), label: z.string() })),
  reopenNames: z.array(z.object({ source: z.string(), title: z.string() })),
  receiptObservedAtUtc: z.string().nullable(),
  bannerShownAtUtc: z.iso.datetime().nullable(),
  receipt: receiptSchema.nullable(),
  receiptError: z.string().nullable(),
  /** The version this request installs, read from the plan it was admitted against. */
  candidate: z.string().nullable(),
  source: updateSourceSchema,
  /** A confirmed failure before the SDK could create an operation receipt. */
  launchFailure: z.string().nullable(),
  /** When an earlier record at this path was discarded; every later record carries it forward. */
  discardedAtUtc: z.string().nullable(),
});
type Admission = z.infer<typeof admissionSchema>;
const validAdmission = (stored: Admission) => {
  if (stored.receipt) validateReceipt(stored.receipt, stored.requestId, stored.planId);
  return true;
};
const historyEntry = z.object({
  record: admissionSchema.refine(validAdmission),
  abandoned: z.boolean(),
});
type HistoryEntry = z.infer<typeof historyEntry>;
const updateHistory = {
  pausedVersion: z.string().nullable().optional(),
  previous: z.array(historyEntry).optional(),
};
/** A discard watermark prevents replay of a plan this host did not check. */
const discardedSchema = z.strictObject({ discardedAtUtc: z.string(), ...updateHistory });
const storedAdmissionSchema = admissionSchema.extend(updateHistory).refine(validAdmission);
type StoredUpdate = z.infer<typeof storedAdmissionSchema> | z.infer<typeof discardedSchema>;
export type UpdateRunner = (args: string[], detached?: boolean) => Promise<Envelope<unknown>>;
export class UpdateLaunchFailure extends Error {}
class UpdateApplyRefusal extends Error {}
export class UpdateResponseRefusal extends Error {}
export class UpdateAbandoned extends Error {
  constructor(readonly requestId: string) {
    super(
      "This update request was abandoned. The installer may still finish and restart Pe.Tools.",
    );
  }
}
export const isUpdatePlanId = (id: unknown): id is string =>
  typeof id === "string" && z.uuid().safeParse(id).success && id === id.toLowerCase();

/**
 * An update fact for the receipt spine to publish. The reader announces; it never notifies. A
 * settled fact fires on the transition into a terminal receipt, so a re-read of the same terminal
 * receipt (a successor host loading it, the diagnostic re-persist) announces nothing twice.
 */
export type UpdateFact =
  | { readonly kind: "available"; readonly version: string; readonly automatic: boolean }
  | {
      readonly kind: "settled";
      readonly requestId: string;
      readonly state: FinalUpdateOutcome["status"];
      readonly version: string | null;
      readonly detail: string | null;
      readonly automatic: boolean;
      /** The first leg that did not finish ok, and its exit code: the remote-safe failure reason. */
      readonly failedLeg: string | null;
      readonly exitCode: number | null;
    };

export const updateAdmissionKind = fenceKind<StoredUpdate, [name?: string]>({
  schema: z.union([storedAdmissionSchema, discardedSchema]),
  place: (_name: string = "host-update.json") => "Update status",
  segments: (name: string = "host-update.json") => [name],
});

/** One persisted recovery handle. A lost acknowledgement is never permission to dispatch again. */
export function createUpdateReader(options: {
  readonly file: ReturnType<typeof updateAdmissionKind.in>;
  readonly run: UpdateRunner;
  readonly installed: boolean;
  readonly pid: number;
  readonly boundPort?: () => number | null;
  /** The installed product manifest; the SDK resolves the install root from it (`update.not-installed` otherwise). */
  readonly manifest?: string;
  readonly serviceFile?: string;
  /** Present means automatic updates are off; absent (the default) means on. */
  readonly automaticOffPath?: string;
  /** The spine's intake for update facts; absent in tests that do not observe them. */
  readonly fact?: (fact: UpdateFact) => void;
  /**
   * The one exit path: called once per request when its persisted receipt first shows a confirmed
   * running handoff, wherever that receipt was learned (apply, lost-ack recovery, late recovery).
   */
  readonly handoff?: (requestId: string, warningMs: number) => void;
  readonly now?: () => string;
}) {
  const now = options.now ?? (() => new Date().toISOString());
  let admission: Admission | null = null;
  /** Set when a record at this path was discarded: the reader no longer knows what was applied. */
  let discardedAtUtc: string | null = null;
  const saved = createStateCache(options.file, (value) => value);
  const marker = options.automaticOffPath ? stateMarker(options.automaticOffPath) : undefined;
  let stored: StoredUpdate | undefined;
  let rejected = false;
  let refreshing: Promise<MachineUpdate> | undefined;
  let refreshingFeed = false;
  let applying:
    | { planId: string; result: Promise<MachineUpdate>; cancel: (requestId: string) => void }
    | undefined;
  let automaticPending = false;
  let dismissed = false;
  let pausedVersion: string | null = null;
  let previous: HistoryEntry[] = [];
  let applyRefusal: string | null = null;
  let unavailable = false;
  // Only the host that admitted the request can exit for it. A successor can find the same
  // running handoff, including after the origin died before saving the SDK acknowledgement.
  let phase: UpdateProgress["state"] = "host-starting";
  const listeners = new Set<(update: MachineUpdate) => void>();
  // The marker is re-read on every read, so writing or deleting it takes effect without a host restart.
  const automaticOn = () => {
    try {
      return !marker?.present();
    } catch {
      return false;
    }
  };
  let value: Pick<MachineUpdate, "plan" | "planLeg" | "receiptLeg"> = {
    plan: null,
    planLeg: unreadLeg(),
    receiptLeg: unreadLeg(),
  };

  const bannerVisible = (shownAt: string | null | undefined, at: number) =>
    !shownAt || at - Date.parse(shownAt) < RESULT_MS;
  function announceSettlements(before: StoredUpdate | undefined, after: StoredUpdate | undefined) {
    if (!options.fact || !after) return;
    const records = (state: StoredUpdate | undefined) => [
      ...(state && "requestId" in state ? [state] : []),
      ...(state?.previous ?? []).map(({ record }) => record),
    ];
    const prior = new Map(
      records(before).map((record) => [record.requestId, settledState(record)]),
    );
    // Loading after a restart can replay a fact. Receipt export deduplicates by request ID.
    for (const record of records(after)) {
      const status = settledState(record);
      if (status && status !== prior.get(record.requestId))
        options.fact(settledFact(record, status));
    }
  }
  function save(change: (fresh: StoredUpdate | undefined) => StoredUpdate, newAdmission = false) {
    const before = stored;
    let written!: StoredUpdate;
    updateFence(options.file, (read): StoredUpdate => {
      if (read.kind === "unavailable") {
        if (!(read.error instanceof StateRejected)) throw read.error;
        if (!newAdmission || !rejected) throw new UpdateApplyRefusal(RECHECK);
      } else if (rejected) throw new UpdateApplyRefusal(RECHECK);
      const fresh = read.kind === "ok" ? read.value : undefined;
      // A changed record can carry new evidence, including for the same request.
      if (JSON.stringify(fresh) !== JSON.stringify(stored)) throw new UpdateApplyRefusal(RECHECK);
      const next = change(fresh);
      written = updateAdmissionKind.schema.parse({
        ...next,
        previous: next.previous?.filter(({ record }) =>
          bannerVisible(record.bannerShownAtUtc, Date.parse(now())),
        ),
      });
      return written;
    });
    stored = written;
    previous = written.previous ?? [];
    pausedVersion = written.pausedVersion ?? null;
    rejected = false;
    saved.committed(written, JSON.stringify(written));
    announceSettlements(before, written);
  }
  const snapshot = (): MachineUpdate => {
    const at = Date.parse(now());
    const state: UpdateLifecycle = unavailable
      ? { state: "unavailable", reason: UNREADABLE }
      : admission
        ? lifecycle(admission, phase, at, dismissed)
        : { state: "idle" };
    return {
      ...value,
      receipt: admission?.receipt ?? null,
      requestId: admission?.requestId ?? null,
      admittedPlanId: admission?.planId ?? null,
      automatic: automaticOn(),
      lifecycle: state,
      applyRefusal,
      pausedVersion,
      previousResults: [
        ...previous.flatMap(({ record, abandoned }) =>
          settledState(record) && bannerVisible(record.bannerShownAtUtc, at)
            ? [{ result: resultOf(record), abandoned }]
            : [],
        ),
      ],
      showUpdateResult: state.state === "result" && bannerVisible(admission?.bannerShownAtUtc, at),
    };
  };

  const publish = () => {
    const update = snapshot();
    for (const accept of listeners) accept(update);
    return update;
  };

  function load() {
    const read = saved.read();
    if (read.kind === "ok" && read.value === stored) return;
    const prior = admission;
    const before = stored;
    const wasStored = stored !== undefined;
    const wasUnavailable = unavailable;
    const wasRejected = rejected;
    rejected = read.kind === "unavailable" && read.error instanceof StateRejected;
    unavailable = read.kind === "unavailable" && !rejected;
    stored = read.kind === "ok" ? read.value : undefined;
    if ((!stored && wasStored) || (rejected && !wasRejected)) {
      discardedAtUtc = now();
      value = { ...value, plan: null, planLeg: unreadLeg() };
    }
    if (stored) discardedAtUtc = stored.discardedAtUtc;
    pausedVersion = stored?.pausedVersion ?? null;
    previous = stored?.previous ?? [];
    if (stored && "requestId" in stored) {
      const { previous: _, pausedVersion: __, ...record } = stored;
      admission =
        settledState(record) || prior?.requestId === record.requestId
          ? record
          : shortenWait(record, now());
    } else admission = null;
    if (prior?.requestId !== admission?.requestId) {
      phase = "host-starting";
      dismissed = false;
      applyRefusal = null;
    }
    if (stored || wasStored || wasUnavailable !== unavailable || wasRejected !== rejected) {
      value = {
        ...value,
        receiptLeg: {
          ...unreadLeg(),
          observedAtUtc: admission?.receiptObservedAtUtc ?? null,
          error: admission?.receiptError ?? null,
        },
      };
      announceSettlements(before, stored);
      publish();
    }
  }

  function current() {
    if (options.installed) load();
    return snapshot();
  }

  function persist(record: Admission, attemptedAtUtc = record.receiptObservedAtUtc) {
    const prior = admission;
    save((fresh) => {
      const history = fresh?.previous ?? [];
      return {
        ...record,
        pausedVersion: fresh?.pausedVersion,
        previous:
          prior && prior.requestId !== record.requestId && settledState(prior)
            ? [...history, { record: prior, abandoned: false }]
            : history,
      };
    }, !prior);
    admission = record;
    if (settledState(record)) automaticPending = false;
    const handingOff = phase === "preparing" && interpretUpdate(record).status === "handoff";
    const late = Date.parse(now()) >= Date.parse(record.deadlineAtUtc);
    if (handingOff) {
      phase = "handing-off";
      dismissed = false;
    }
    value = {
      ...value,
      receiptLeg: {
        observedAtUtc: record.receiptObservedAtUtc,
        attemptedAtUtc,
        error: record.receiptError,
      },
    };
    publish();
    if (handingOff) options.handoff?.(record.requestId, late ? LATE_HANDOFF_WARNING_MS : 0);
  }

  async function readReceipt(record: Admission) {
    const envelope = await bounded(
      options.run(opResultArgv({ requestId: record.requestId })),
      READ_MS,
    );
    const result = z
      .object({
        requestId: z.string(),
        response: z.object({
          requestId: z.string(),
          key: z.literal("update.apply"),
          result: z.unknown(),
          code: z.string().nullable().optional(),
          detail: z.string().nullable().optional(),
        }),
      })
      .parse(envelope.result);
    if (result.requestId !== record.requestId || result.response.requestId !== record.requestId)
      throw Error("op result returned a different update request.");
    const receipt = validateReceipt(result.response.result, record.requestId, record.planId);
    if (envelope.diagnostics.length && receipt.state === "running") throw Error(said(envelope));
    return { receipt, error: failureDiagnostic(receipt, envelope, result.response) };
  }

  async function recover(record: Admission | null = admission) {
    if (!record || settledState(record)) return;
    const attemptedAtUtc = now();
    try {
      // A successor records its shorter evidence window when it starts recovery.
      if (
        stored &&
        "requestId" in stored &&
        record.requestId === stored.requestId &&
        record.deadlineAtUtc !== stored.deadlineAtUtc
      )
        save((fresh) => ({ ...fresh!, deadlineAtUtc: record.deadlineAtUtc }));
      const { receipt, error } = await readReceipt(record);
      load();
      const active = admission?.requestId === record.requestId;
      const latest = active
        ? admission!
        : previous.find(({ record: item }) => item.requestId === record.requestId)?.record;
      if (!latest) return;
      const next = mergeReceipt(latest, receipt, now(), error);
      if (next === latest) return;
      if (active) persist(next, attemptedAtUtc);
      else {
        save((fresh) => ({
          ...fresh!,
          previous: fresh!.previous?.map((item) =>
            item.record.requestId === next.requestId ? { ...item, record: next } : item,
          ),
        }));
        publish();
      }
    } catch (error) {
      if (admission?.requestId !== record.requestId) return;
      value = {
        ...value,
        receiptLeg: { ...value.receiptLeg, attemptedAtUtc, error: String(error) },
      };
    }
  }

  function refresh(checkFeed = true): Promise<MachineUpdate> {
    if (refreshing)
      return checkFeed && !refreshingFeed ? refreshing.then(() => refresh(true)) : refreshing;
    refreshingFeed = checkFeed;
    refreshing = (async () => {
      if (!options.installed) return current();
      load();
      const attemptedAtUtc = now();
      await Promise.all([
        checkFeed
          ? (async () => {
              try {
                const envelope = await bounded(
                  options.run(updateCheckArgv({ manifest: options.manifest })),
                  READ_MS,
                );
                if (envelope.exitCode !== 0) throw Error(said(envelope));
                const plan = validateUpdatePlan(envelope.result);
                if (!admission || settledState(admission)) applyRefusal = null;
                value = {
                  ...value,
                  plan,
                  planLeg: { observedAtUtc: now(), attemptedAtUtc, error: null },
                };
              } catch (error) {
                value = {
                  ...value,
                  planLeg: { ...value.planLeg, attemptedAtUtc, error: String(error) },
                };
              }
            })()
          : Promise.resolve(),
        recover(),
        ...previous.map(({ record }) => recover(record)),
      ]);
      // An explicit Recheck reaches every observer even while the Machine census is busy.
      load();
      return checkFeed ? publish() : snapshot();
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  function apply(planId: string, source: UpdateSource = "command"): Promise<MachineUpdate> {
    if (!isUpdatePlanId(planId))
      return Promise.reject(Error("An update planId must be a canonical UUID."));
    if (!options.installed) return Promise.reject(Error("Only the installed app updates itself."));
    if (applying)
      return applying.planId === planId
        ? applying.result.then((update) => {
            load();
            if (update.requestId !== admission?.requestId) throw new UpdateApplyRefusal(RECHECK);
            return snapshot();
          })
        : Promise.reject(Error("Another update is already in progress."));
    const noShortcutArgs = source === "automatic";
    if (noShortcutArgs) automaticPending = true;
    const cancelApply = new AbortController();
    const result = (async () => {
      if (refreshing) await refreshing;
      load();
      if (unavailable) throw new UpdateApplyRefusal(UNREADABLE);
      if (admission?.planId === planId) {
        const requestId = admission.requestId;
        await recover();
        if (admission?.requestId !== requestId) throw new UpdateAbandoned(requestId);
        return current();
      }
      const previous = snapshot().lifecycle;
      if (updateInProgress(previous))
        throw new UpdateApplyRefusal(
          "An update is still being checked. Wait for its result or abandon it in Settings.",
        );
      const admittedPlan = value.plan?.planId === planId ? value.plan : null;
      const candidate = admittedPlan && isOfferedUpdate(admittedPlan) ? admittedPlan.latest : null;
      if (noShortcutArgs && pausedVersion && candidate === pausedVersion)
        throw new UpdateApplyRefusal("Automatic updates are paused for this version.");
      if (source !== "command" && !candidate)
        throw new UpdateApplyRefusal(
          "The update check changed. Review the current update before installing.",
        );
      // The replay guard (MAP decision log 2026-11-12). After a discard this reader cannot say
      // whether a plan it is handed was already applied or is still running, and the installer
      // refuses only a plan whose installed version already changed. So it admits only a plan
      // this host checked after the discard. Every check mints a new plan id, so a re-sent apply
      // of an older plan is refused here and never reaches the installer.
      if (
        discardedAtUtc &&
        !(
          value.plan?.planId === planId &&
          Date.parse(value.plan.observedAtUtc) > Date.parse(discardedAtUtc)
        )
      )
        throw new UpdateApplyRefusal(RECHECK);
      const admittedAtUtc = now();
      const record: Admission = {
        requestId: randomUUID(),
        planId,
        admittedAtUtc,
        deadlineAtUtc: after(admittedAtUtc, PREPARATION_MS),
        port: options.boundPort?.() ?? null,
        revits: (admittedPlan?.revits ?? []).map(({ pid, year, documents }) => ({
          pid,
          label:
            documents
              .map(({ title }) => title)
              .filter(Boolean)
              .join(", ") || `Revit ${year}`,
        })),
        reopenNames: (admittedPlan?.revits ?? []).flatMap(({ documents }) =>
          documents.flatMap(({ reopenSource, title }) =>
            reopenSource && title ? [{ source: reopenSource, title }] : [],
          ),
        ),
        receiptObservedAtUtc: null,
        bannerShownAtUtc: null,
        receipt: null,
        receiptError: null,
        candidate,
        source,
        launchFailure: null,
        discardedAtUtc,
      };
      // Flush and atomically install identity BEFORE the detached child can have effects.
      phase = "preparing";
      dismissed = false;
      applyRefusal = null;
      persist(record);
      const attemptedAtUtc = now();
      try {
        const envelope = await bounded(
          options.run(
            updateApplyArgv({
              planId,
              manifest: options.manifest,
              requestId: record.requestId,
              waitPid: options.pid,
              noShortcutArgs,
            }),
            true,
          ),
          PREPARATION_MS,
          cancelApply.signal,
        );
        load();
        if (admission?.requestId !== record.requestId) throw new UpdateAbandoned(record.requestId);
        if (envelope.diagnostics.some(({ code }) => code === "update.not-installed"))
          throw new UpdateLaunchFailure("Tools could not find its installed updater.");
        const receipt = validateReceipt(envelope.result, record.requestId, planId);
        const observedAtUtc = now();
        const receiptError = failureDiagnostic(receipt, envelope);
        const next = mergeReceipt(admission, receipt, observedAtUtc, receiptError);
        if (next !== admission) persist(next, attemptedAtUtc);
      } catch (error) {
        load();
        if (admission?.requestId !== record.requestId) throw new UpdateAbandoned(record.requestId);
        if (admission.receipt) return current();
        if (error instanceof UpdateLaunchFailure) {
          persist(
            { ...record, receiptObservedAtUtc: now(), launchFailure: error.message },
            attemptedAtUtc,
          );
          return current();
        }
        persist({ ...shortenWait(record, now()), receiptError: String(error) }, attemptedAtUtc);
        await recover();
      }
      if (admission?.requestId !== record.requestId) throw new UpdateAbandoned(record.requestId);
      return current();
    })().finally(() => {
      if (applying?.result === result) {
        applying = undefined;
        automaticPending = false;
      }
    });
    applying = {
      planId,
      result,
      cancel: (requestId) => cancelApply.abort(new UpdateAbandoned(requestId)),
    };
    return result;
  }

  async function respond(requestId: string, action: "dismiss" | "abandon" | "shown") {
    load();
    if (unavailable) throw new UpdateResponseRefusal(UNREADABLE);
    const state = snapshot().lifecycle;
    if (action === "shown") {
      const shownAt = now();
      const item = previous.find(
        ({ record }) => record.requestId === requestId && settledState(record),
      );
      if (item) {
        if (item.record.bannerShownAtUtc) return current();
        save((fresh) => ({
          ...fresh!,
          previous: fresh!.previous?.map((entry) =>
            entry.record.requestId === requestId
              ? { ...entry, record: { ...entry.record, bannerShownAtUtc: shownAt } }
              : entry,
          ),
        }));
      } else if (
        admission?.requestId === requestId &&
        state.state === "result" &&
        !admission.bannerShownAtUtc
      ) {
        const next = { ...admission, bannerShownAtUtc: shownAt };
        save((fresh) => ({ ...fresh!, bannerShownAtUtc: shownAt }));
        admission = next;
      } else return current();
      return publish();
    }
    if (
      !("dialog" in state) ||
      state.dialog === "blocking" ||
      state.requestId !== requestId ||
      !admission
    )
      throw new UpdateResponseRefusal("The update changed. Check its current status in Settings.");
    if (action === "dismiss") {
      dismissed = true;
      return publish();
    }
    const at = now();
    const abandoned = admission;
    save((fresh) => ({
      discardedAtUtc: at,
      pausedVersion: abandoned.candidate,
      previous: [...(fresh?.previous ?? []), { record: abandoned, abandoned: true }],
    }));
    discardedAtUtc = at;
    admission = null;
    applying?.cancel(requestId);
    applyRefusal = null;
    applying = undefined;
    automaticPending = false;
    value = { plan: null, planLeg: unreadLeg(), receiptLeg: unreadLeg() };
    return publish();
  }

  async function resumeAutomatic(version: string) {
    load();
    if (unavailable || pausedVersion !== version)
      throw new UpdateResponseRefusal("The automatic update pause changed.");
    save((fresh) => ({ ...fresh!, pausedVersion: null }));
    return publish();
  }

  /** The off switch is one marker file: present means off. */
  async function setAutomatic(on: boolean) {
    if (!marker) throw Error("Automatic updates have no switch on this host.");
    load();
    marker.set(!on);
    return publish();
  }

  return {
    refresh,
    apply,
    setAutomatic,
    respond,
    resumeAutomatic,
    handoffPending: () => phase === "handing-off" || phase === "host-stopping",
    refuseApply(error: unknown) {
      applyRefusal =
        error instanceof UpdateApplyRefusal ? error.message : "Tools could not start the update.";
      publish();
      return { error: applyRefusal };
    },
    announce: (fact: UpdateFact) => options.fact?.(fact),
    current,
    timings: () => readUpdateTimings(current().receipt, options.serviceFile),
    observe(accept: (update: MachineUpdate) => void) {
      listeners.add(accept);
      return () => void listeners.delete(accept);
    },
    stopping() {
      if (phase !== "handing-off") return;
      phase = "host-stopping";
      publish();
    },
    resumeHandoff() {
      if (!options.installed) return null;
      // Binding precedes custody. Only the eventual owner may rewrite the record.
      const read = saved.read();
      return read.kind === "ok" &&
        "requestId" in read.value &&
        interpretUpdate(read.value).status === "handoff"
        ? { port: read.value.port, requestId: read.value.requestId }
        : null;
    },
    automaticPending() {
      if (options.installed) load();
      if (admission?.source !== "automatic") return automaticPending && !admission;
      const state = snapshot().lifecycle;
      return (
        Date.parse(now()) < Date.parse(admission.deadlineAtUtc) &&
        updateInProgress(state) &&
        !updateAppReady(state)
      );
    },
  };
}

const after = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
function shortenWait(record: Admission, at: string): Admission {
  return {
    ...record,
    deadlineAtUtc: [record.deadlineAtUtc, after(at, UPDATE_EVIDENCE_MS)].sort()[0]!,
  };
}

// Both the apply reply and journal carry snapshots of the same request.
function legStage(name: z.infer<typeof leg>["name"]): number {
  if (name.startsWith("stop:")) return 2;
  if (name.startsWith("reopen:")) return 6;
  switch (name) {
    case "download":
      return 0;
    case "admission":
      return 1;
    case "failure":
      return 3;
    case "handoff":
      return 4;
    case "install":
      return 5;
    case "relaunch":
    case "successor":
    case "restore":
    case "timings":
      return 6; // Restoration and successor health are observed independently.
    case "done":
      return 7;
    default: {
      // Template names were assigned above. All literal names must be handled here.
      const qualified: `stop:${number}` | `reopen:${string}` = name;
      throw Error(`Unknown update step ${qualified}`);
    }
  }
}

function receiptStage(receipt: Receipt) {
  return Math.max(-1, ...receipt.legs.map(({ name }) => legStage(name)));
}

function mergeReceipt(
  record: Admission,
  receipt: Receipt,
  at: string,
  receiptError: string | null,
): Admission {
  if (settledState(record)) return record;
  const held = record.receipt;
  if (held && receipt.state === "running") {
    const stage = receiptStage(receipt) - receiptStage(held);
    if (stage < 0 || (stage === 0 && receipt.legs.length < held.legs.length)) return record;
    if (JSON.stringify(held) === JSON.stringify(receipt) && record.receiptError === receiptError)
      return record;
  }
  return { ...record, receipt, receiptObservedAtUtc: at, receiptError };
}

const verdicts = {
  admission: { refused: "failed" },
  download: { ok: "succeeded", failed: "failed" },
  stop: { ok: "succeeded", failed: "failed" },
  failure: { failed: "failed" },
  handoff: { ok: "succeeded" },
  install: {
    none: "not-attempted",
    started: "not-confirmed",
    ok: "succeeded",
    failed: "failed",
    refused: "not-attempted",
    unobserved: "not-confirmed",
  },
  relaunch: { waiting: "not-confirmed", ok: "succeeded", failed: "failed" },
  reopen: { ok: "succeeded", failed: "failed" },
  successor: { ok: "succeeded", failed: "failed", unproven: "not-confirmed" },
  restore: { ok: "succeeded", incomplete: "failed" },
  timings: { failed: "failed" },
  done: { ok: "succeeded", warning: "not-confirmed" },
} as const satisfies {
  [Entry in ReceiptLeg as Entry["name"] extends `${infer Stage}:${string}`
    ? Stage
    : Entry["name"]]: Record<Entry["status"], UpdateVerdict>;
};

function isStopLeg(entry: ReceiptLeg): entry is Extract<ReceiptLeg, { name: `stop:${number}` }> {
  return entry.name.startsWith("stop:");
}

function recordedVerdict(entry: ReceiptLeg) {
  // Keep each lookup coupled to the schema for that leg.
  switch (entry.name) {
    case "admission":
      return verdicts.admission[entry.status];
    case "download":
      return verdicts.download[entry.status];
    case "failure":
      return verdicts.failure[entry.status];
    case "handoff":
      return verdicts.handoff[entry.status];
    case "install":
      return verdicts.install[entry.status];
    case "relaunch":
      return verdicts.relaunch[entry.status];
    case "successor":
      return verdicts.successor[entry.status];
    case "restore":
      return verdicts.restore[entry.status];
    case "timings":
      return verdicts.timings[entry.status];
    case "done":
      return verdicts.done[entry.status];
    default:
      return isStopLeg(entry) ? verdicts.stop[entry.status] : verdicts.reopen[entry.status];
  }
}

const legVerdict = (entry: ReceiptLeg | undefined): UpdateVerdict =>
  entry ? recordedVerdict(entry) : "not-attempted";

function settledState(record: Admission) {
  const { status } = interpretUpdate(record);
  return status === "pending" || status === "handoff" ? null : status;
}

/** Interpret the complete pinned SDK snapshot once, before projecting it to any surface. */
function interpretUpdate(record: Admission): UpdateOutcome {
  const receipt = record.receipt;
  const details = evidence(record);
  const finish = (
    status: FinalUpdateOutcome["status"],
    reason = details.reason,
  ): FinalUpdateOutcome =>
    status === "ok"
      ? { status, evidence: { ...details, reason: null } }
      : {
          status,
          evidence: { ...details, reason: reason ?? "Pe.Tools could not prepare the update." },
        };
  if (!receipt)
    return record.launchFailure
      ? finish("failed", record.launchFailure)
      : { status: "pending", evidence: null };
  const install = receipt.legs.findLast(
    (entry): entry is Extract<z.infer<typeof leg>, { name: "install" }> => entry.name === "install",
  );
  if (receipt.state === "running") {
    return receipt.legs.some(({ name }) => name === "handoff") && !install
      ? { status: "handoff", evidence: details }
      : { status: "pending", evidence: details };
  }
  if (receipt.state === "abandoned")
    return finish("failed", "The installer stopped before reporting all results.");
  if (receipt.state === "refused")
    return finish("refused", "The installer declined to start the update.");
  if (install?.status === "refused")
    return finish("failed", "The installer declined to start the update.");
  if (install?.status === "unobserved")
    return finish("failed", "Tools could not confirm the installer result.");
  if (install?.status === "failed") return finish("failed", INSTALL_FAILED);
  if (receipt.state === "ok") {
    return receipt.legs.findLast(({ name }) => name === "done")?.status === "warning"
      ? finish("warning", "Pe.Tools installed the update, but recovery was incomplete.")
      : finish("ok");
  }
  return finish("failed");
}

function evidence(record: Admission): UpdateEvidence {
  const receipt = record.receipt;
  const legs = receipt?.legs ?? [];
  const last = (name: ReceiptLeg["name"]) => legs.findLast((entry) => entry.name === name);
  const status = (name: ReceiptLeg["name"]) => last(name)?.status;
  const install = legs.findLast(
    (entry): entry is Extract<ReceiptLeg, { name: "install" }> => entry.name === "install",
  );
  const sources = [
    ...new Set([
      ...(receipt?.reopen ?? []),
      ...legs.filter(({ name }) => name.startsWith("reopen:")).map(({ name }) => name.slice(7)),
    ]),
  ];
  const reopenVerdicts = sources.map((source) => legVerdict(last(`reopen:${source}`)));
  // A missing stop leg does not say whether Revit exited independently.
  const closure = record.revits.map(({ pid, label }) => ({
    session: label,
    verdict:
      status(`stop:${pid}`) === "ok"
        ? ("succeeded" as const)
        : status(`stop:${pid}`) || legs.some(({ name }) => name.startsWith("stop:"))
          ? ("not-confirmed" as const)
          : ("not-attempted" as const),
  }));
  const documents = sources
    .filter((_, index) => reopenVerdicts[index] === "failed")
    .map(
      (name) =>
        record.reopenNames.find(({ source }) => source === name)?.title ??
        basename(name.replaceAll("\\", "/")),
    );
  let reason =
    record.launchFailure ??
    (install?.status === "refused" ? "The installer declined to start the update." : null);
  if (!reason && !install) {
    if (receipt?.state === "refused") reason = "The installer declined to start the update.";
    else if (status("download") === "failed")
      reason = "Tools could not download or verify the update.";
    else if (legs.some(({ name, status }) => name.startsWith("stop:") && status === "failed"))
      reason = "Tools could not finish preparing Revit for the update.";
    else if (receipt?.state === "abandoned")
      reason = "The installer stopped before reporting all results.";
    else if (receipt?.state === "failed") reason = "Pe.Tools could not prepare the update.";
  }
  const context = { closure, reason };
  if (
    install?.status === "refused" ||
    install?.status === "none" ||
    (!legs.some(({ name }) => name === "handoff") && !install)
  )
    return { ...context, kind: install?.status === "none" ? "up-to-date" : "not-attempted" };
  const relaunch = legs.filter(({ name }) => name === "relaunch");
  const successor = legs.findLast(({ name }) => name === "successor");
  const restart =
    successor?.status === "failed" && /^pid \d+ /.test(successor.detail ?? "")
      ? "not-ready"
      : successor
        ? recordedVerdict(successor)
        : status("done")
          ? "not-attempted"
          : "not-confirmed";
  return {
    ...context,
    kind: "attempted",
    installation: install ? verdicts.install[install.status] : "not-confirmed",
    revitStart: relaunch.some(({ status }) => status === "failed")
      ? "failed"
      : !relaunch.length && (receipt?.restartYears.length || sources.length)
        ? "not-confirmed"
        : legVerdict(relaunch.at(-1)),
    reopening: documents.length
      ? { verdict: "failed", documents: [...new Set(documents)] }
      : {
          verdict: !sources.length
            ? "not-attempted"
            : reopenVerdicts.every((verdict) => verdict === "succeeded")
              ? "succeeded"
              : "not-confirmed",
        },
    restart,
  };
}

function attemptOf(record: Admission) {
  return {
    requestId: record.requestId,
    version: record.candidate,
    startedAtUtc: record.admittedAtUtc,
    source: record.source,
  };
}

function resultOf(record: Admission): UpdateResult {
  const finishedAtUtc =
    (record.receipt?.state === "abandoned" ? null : record.receipt?.legs.at(-1)?.observedAtUtc) ??
    record.receiptObservedAtUtc ??
    record.admittedAtUtc;
  const outcome = interpretUpdate(record);
  if (outcome.status === "pending" || outcome.status === "handoff")
    throw Error("An update result requires a terminal outcome.");
  return { ...attemptOf(record), state: "result", finishedAtUtc, outcome };
}

function lifecycle(
  record: Admission,
  phase: UpdateProgress["state"],
  at: number,
  dismissed: boolean,
): UpdateLifecycle {
  const outcome = interpretUpdate(record);
  if (outcome.status !== "pending" && outcome.status !== "handoff") return resultOf(record);
  const base = { ...attemptOf(record), revitWindows: record.revits.length };
  if (phase === "handing-off" || phase === "host-stopping")
    return { ...base, state: phase, outcome };
  return {
    ...base,
    state: phase,
    dialog:
      at < Date.parse(record.deadlineAtUtc) ? "blocking" : dismissed ? "dismissed" : "dismissible",
    deadlineAtUtc: record.deadlineAtUtc,
    outcome,
  };
}

function settledFact(record: Admission, state: FinalUpdateOutcome["status"]): UpdateFact {
  const failed =
    state === "ok"
      ? undefined
      : record.receipt?.legs.find(
          ({ status }) => status === "failed" || status === "refused" || status === "warning",
        );
  return {
    kind: "settled",
    requestId: record.requestId,
    state,
    version: record.candidate,
    detail: record.receipt?.legs.at(-1)?.detail ?? null,
    automatic: record.source === "automatic",
    failedLeg: failed?.name ?? null,
    exitCode: failed?.exitCode ?? null,
  };
}

function said(envelope: Envelope<unknown>) {
  return (
    envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
    `SDK exit ${envelope.exitCode}`
  );
}

function failureDiagnostic(
  receipt: UpdateReceipt,
  envelope: Envelope<unknown>,
  response?: { code?: string | null; detail?: string | null },
) {
  if (receipt.state !== "failed" && receipt.state !== "abandoned") return null;
  if (response?.detail) return `${response.code ?? "update.failed"}: ${response.detail}`;
  return envelope.diagnostics.length ? said(envelope) : null;
}

export class UpdateReader extends Context.Service<
  UpdateReader,
  ReturnType<typeof createUpdateReader>
>()("pe/UpdateReader") {}
