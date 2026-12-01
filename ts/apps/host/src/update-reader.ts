import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Context } from "effect";
import { z } from "zod";
import {
  updateSourceSchema,
  type MachineLeg,
  type MachineUpdate,
  type UpdateLifecycle,
  type UpdateSource,
  type UpdateProgress,
  type UpdateEvidence,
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
import { read as readFile, writeState, stateKind } from "@pe/host-contracts/kinds";

const PREPARATION_MS = 15 * 60_000;
export const LATE_HANDOFF_WARNING_MS = 5_000;
export const UPDATE_EVIDENCE_MS = 30_000;
const READ_MS = 10_000;
const RESULT_MS = 120_000;
const UNREADABLE =
  "Tools could not read its saved update status. The file was kept. Reopen Tools to try reading it again.";

async function bounded<A>(read: Promise<A>, ms: number): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("The updater did not answer in time.")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const blocker = z.object({ code: z.string(), detail: z.string() });
const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string().nullable() });
const leg = z.object({
  name: z.string(),
  status: z.string(),
  observedAtUtc: z.string(),
  detail: z.string().nullable(),
  exitCode: z.number().int().nullable(),
});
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
  outcome: z
    .object({
      installation: z.enum(["ok", "failed", "unknown"]),
      restoration: z.enum(["none", "ok", "incomplete", "unknown"]),
      successor: z.string(),
    })
    .optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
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
  planSchema.parse(value);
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
  revits: z.array(z.object({ pid: z.number(), year: z.number() })),
  reopenNames: z.array(z.object({ source: z.string(), title: z.string() })),
  receiptObservedAtUtc: z.string().nullable(),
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
/** What a discard leaves in the file until the next admission: only when it happened. */
const discardedSchema = z.strictObject({
  discardedAtUtc: z.string(),
  retry: z.literal("manual").optional(),
});
/** The stored record: a receipt must answer the request and plan it is stored beside. */
const storedAdmissionSchema = admissionSchema.refine((stored) => {
  // A mismatch throws, and `readStored` refuses a file whose decode throws.
  if (stored.receipt) validateReceipt(stored.receipt, stored.requestId, stored.planId);
  return true;
});
export type UpdateRunner = (args: string[], detached?: boolean) => Promise<Envelope<unknown>>;
export class UpdateLaunchFailure extends Error {}
class UpdateApplyRefusal extends Error {}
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
      readonly state: "ok" | "failed" | "refused";
      readonly version: string | null;
      readonly detail: string | null;
      readonly automatic: boolean;
      /** The first leg that did not finish ok, and its exit code: the remote-safe failure reason. */
      readonly failedLeg: string | null;
      readonly exitCode: number | null;
    };

export const updateAdmissionKind = stateKind<
  z.infer<typeof storedAdmissionSchema> | z.infer<typeof discardedSchema>,
  [name?: string]
>({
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
  let loaded = false;
  let loading: Promise<void> | undefined;
  let refreshing: Promise<MachineUpdate> | undefined;
  let refreshingFeed = false;
  let applying: { planId: string; result: Promise<MachineUpdate> } | undefined;
  let automaticPending = false;
  let dismissed = false;
  let automaticPaused = false;
  let applyRefusal: string | null = null;
  let unavailable = false;
  // Only the host that admitted the request can exit for it. A successor can find the same
  // running handoff, including after the origin died before saving the SDK acknowledgement.
  let phase: UpdateProgress["state"] = "host-starting";
  const listeners = new Set<(update: MachineUpdate) => void>();
  // The marker is re-read on every read, so writing or deleting it takes effect without a host restart.
  const automaticOn = () => !(options.automaticOffPath && existsSync(options.automaticOffPath));
  let value: Pick<MachineUpdate, "plan" | "planLeg" | "receiptLeg"> = {
    plan: null,
    planLeg: unreadLeg(),
    receiptLeg: unreadLeg(),
  };

  const current = (): MachineUpdate => {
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
      automaticPaused,
      showUpdateResult:
        "finishedAtUtc" in state && at - Date.parse(state.finishedAtUtc) < RESULT_MS,
    };
  };

  const publish = () => {
    const update = current();
    for (const accept of listeners) accept(update);
    return update;
  };

  const load = () =>
    (loading ??= (async () => {
      // Machine state (ADR 0039): an admission that does not decode, or whose receipt answers
      // another request, is discarded with a notice. The update then reads as never admitted. Its
      // bytes rest in the blob store first, under the hash the notice names.
      const read = readFile(options.file);
      unavailable = read.kind === "kept";
      // The replay guard's record rides this file, like the journal's header: a discard leaves
      // when it happened, and every admission after it carries that forward.
      if (read.kind === "set-aside") {
        discardedAtUtc = now();
        try {
          writeState(options.file, JSON.stringify({ discardedAtUtc }));
        } catch (error) {
          // The flag stays in memory, and the next admission writes it.
          console.warn(`Could not record the update status discard: ${String(error)}`);
        }
      }
      if (read.kind === "ok") {
        discardedAtUtc = read.value.discardedAtUtc;
        automaticPaused = "retry" in read.value && read.value.retry === "manual";
      }
      if (read.kind === "ok" && "requestId" in read.value) {
        admission = read.value;
        if (!settledState(admission)) {
          const recovery = shortenWait(admission, now());
          if (recovery.deadlineAtUtc !== admission.deadlineAtUtc) {
            try {
              writeState(options.file, JSON.stringify(recovery));
            } catch {
              unavailable = true;
            }
            admission = recovery;
          }
        }
        value = {
          ...value,
          receiptLeg: {
            ...value.receiptLeg,
            observedAtUtc: admission.receiptObservedAtUtc,
            error: admission.receiptError,
          },
        };
        // A crash between the terminal persist and the fact intake leaves no fact; the journal
        // dedupes by request, so announcing the persisted terminal receipt again is safe.
        const settled = settledState(admission);
        if (settled) options.fact?.(settledFact(admission, settled));
        publish();
      }
      if (unavailable) publish();
      loaded = true;
    })().catch((error) => {
      loading = undefined;
      throw error;
    }));

  function persist(record: Admission, attemptedAtUtc = record.receiptObservedAtUtc) {
    writeState(options.file, JSON.stringify(record));
    const before = admission?.requestId === record.requestId ? settledState(admission) : null;
    if (admission?.requestId !== record.requestId) automaticPaused = false;
    admission = record;
    const after = settledState(record);
    if (after) automaticPending = false;
    if (after && after !== before) options.fact?.(settledFact(record, after));
    const handingOff = phase === "preparing" && hasHandoff(record.receipt);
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

  async function recover() {
    const record = admission;
    if (
      !record ||
      (settledState(record) && (record.receipt?.state !== "failed" || record.receiptError))
    )
      return;
    const attemptedAtUtc = now();
    try {
      const envelope = await bounded(
        options.run(opResultArgv({ requestId: record.requestId })),
        READ_MS,
      );
      // beta.186 op-result wraps update.apply's frame in response.result, even while running.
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
      if (admission?.requestId !== record.requestId) return;
      const receipt = validateReceipt(result.response.result, record.requestId, record.planId);
      if (settledState(record) && receipt.state !== record.receipt?.state)
        throw Error("Diagnostic recovery changed the confirmed update state.");
      if (envelope.diagnostics.length && receipt.state === "running") throw Error(said(envelope));
      const observedAtUtc = now();
      const receiptError = failureDiagnostic(receipt, envelope, result.response);
      const next = withReceipt(record, receipt, observedAtUtc, receiptError);
      if (
        JSON.stringify(receipt) !== JSON.stringify(record.receipt) ||
        receiptError !== record.receiptError
      )
        persist(next, attemptedAtUtc);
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
      try {
        if (!loaded) await load();
      } catch (error) {
        value = {
          ...value,
          receiptLeg: { ...value.receiptLeg, attemptedAtUtc: now(), error: String(error) },
        };
      }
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
        applying ? Promise.resolve() : recover(),
      ]);
      // An explicit Recheck reaches every observer even while the Machine census is busy.
      return checkFeed ? publish() : current();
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
        ? applying.result
        : Promise.reject(Error("Another update is already in progress."));
    const noShortcutArgs = source === "automatic";
    if (noShortcutArgs) automaticPending = true;
    const result = (async () => {
      if (refreshing) await refreshing;
      if (!loaded) await load();
      if (noShortcutArgs && automaticPaused)
        throw new UpdateApplyRefusal("Check for updates and choose when to start again.");
      if (unavailable) throw new UpdateApplyRefusal(UNREADABLE);
      if (admission?.planId === planId) {
        await recover();
        return current();
      }
      const previous = current().lifecycle;
      if ("overdue" in previous)
        throw new UpdateApplyRefusal(
          "An update is still being checked. Wait for its result or abandon it in Settings.",
        );
      const admittedPlan = value.plan?.planId === planId ? value.plan : null;
      const candidate = admittedPlan?.available ? admittedPlan.latest : null;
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
        throw new UpdateApplyRefusal(
          "The update status could not be read and was discarded, so whether this plan was already applied is unknown. It is not applied again. Check for updates, then apply the plan that check returns.",
        );
      const admittedAtUtc = now();
      const record: Admission = {
        requestId: randomUUID(),
        planId,
        admittedAtUtc,
        deadlineAtUtc: after(admittedAtUtc, PREPARATION_MS),
        port: options.boundPort?.() ?? null,
        revits: (admittedPlan?.revits ?? []).map(({ pid, year }) => ({
          pid,
          year,
        })),
        reopenNames: (admittedPlan?.revits ?? []).flatMap(({ documents }) =>
          documents.flatMap(({ reopenSource, title }) =>
            reopenSource && title ? [{ source: reopenSource, title }] : [],
          ),
        ),
        receiptObservedAtUtc: null,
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
        );
        if (admission?.requestId !== record.requestId) return current();
        if (envelope.diagnostics.some(({ code }) => code === "update.not-installed"))
          throw new UpdateLaunchFailure("Tools could not find its installed updater.");
        const receipt = validateReceipt(envelope.result, record.requestId, planId);
        const observedAtUtc = now();
        const receiptError = failureDiagnostic(receipt, envelope);
        persist(withReceipt(record, receipt, observedAtUtc, receiptError), attemptedAtUtc);
      } catch (error) {
        if (admission?.requestId !== record.requestId) return current();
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
      return current();
    })().finally(() => {
      if (applying?.result === result) {
        applying = undefined;
        automaticPending = false;
      }
    });
    applying = { planId, result };
    return result;
  }

  async function respond(requestId: string, action: "dismiss" | "abandon") {
    if (refreshing) await refreshing;
    if (!loaded) await load();
    const state = current().lifecycle;
    if (
      !("overdue" in state) ||
      !state.overdue ||
      state.requestId !== requestId ||
      (state.state !== "preparing" && state.state !== "host-starting")
    )
      throw Error("The update changed. Check its current status in Settings.");
    if (action === "dismiss") {
      dismissed = true;
      return publish();
    }
    const at = now();
    writeState(options.file, JSON.stringify({ discardedAtUtc: at, retry: "manual" }));
    automaticPaused = true;
    discardedAtUtc = at;
    admission = null;
    applyRefusal = null;
    applying = undefined;
    automaticPending = false;
    value = { plan: null, planLeg: unreadLeg(), receiptLeg: unreadLeg() };
    return publish();
  }

  /** The off switch is one marker file: present means off. */
  async function setAutomatic(on: boolean) {
    if (!options.automaticOffPath) throw Error("Automatic updates have no switch on this host.");
    if (on) await rm(options.automaticOffPath, { force: true });
    else {
      await mkdir(dirname(options.automaticOffPath), { recursive: true });
      await writeFile(options.automaticOffPath, "");
    }
    return publish();
  }

  return {
    refresh,
    apply,
    setAutomatic,
    respond,
    refuseApply(error: unknown) {
      applyRefusal =
        error instanceof UpdateApplyRefusal ? error.message : "Tools could not start the update.";
      publish();
      return { error: applyRefusal };
    },
    announce: (fact: UpdateFact) => options.fact?.(fact),
    current,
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
      try {
        const stored = storedAdmissionSchema.parse(
          JSON.parse(readFileSync(options.file.path, "utf8")),
        );
        return hasHandoff(stored.receipt)
          ? { port: stored.port, requestId: stored.requestId }
          : null;
      } catch {
        return null;
      }
    },
    automaticPending: () =>
      admission?.source === "automatic" && Date.parse(now()) < Date.parse(admission.deadlineAtUtc)
        ? "overdue" in current().lifecycle
        : automaticPending && !admission,
  };
}

const after = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
function shortenWait(record: Admission, at: string): Admission {
  return {
    ...record,
    deadlineAtUtc: [record.deadlineAtUtc, after(at, UPDATE_EVIDENCE_MS)].sort()[0]!,
  };
}

function withReceipt(
  record: Admission,
  receipt: Receipt,
  at: string,
  receiptError: string | null,
): Admission {
  return { ...record, receipt, receiptObservedAtUtc: at, receiptError };
}

const legVerdict = (status: string | undefined): UpdateVerdict => {
  if (status === "ok") return "succeeded";
  if (status === "failed" || status === "refused") return "failed";
  return status === undefined ? "not-attempted" : "not-confirmed";
};

const handedOff = (receipt: Receipt | null) =>
  receipt?.legs.some((leg) => leg.name === "handoff" && leg.status === "ok") ?? false;
const hasHandoff = (receipt: Receipt | null) => receipt?.state === "running" && handedOff(receipt);

function settledState(record: Admission): "ok" | "failed" | "refused" | null {
  if (record.launchFailure || record.receipt?.state === "abandoned") return "failed";
  const state = record.receipt?.state;
  // The SDK marks a failed MSI immediately, before its worker attempts recovery.
  // Without its done leg this request stays open, even when individual outcomes are known.
  if (
    state === "failed" &&
    handedOff(record.receipt) &&
    !record.receipt?.legs.some(({ name }) => name === "done")
  )
    return null;
  return state === "ok" || state === "failed" || state === "refused" ? state : null;
}

function evidence(record: Admission): UpdateEvidence {
  const receipt = record.receipt;
  const legs = receipt?.legs ?? [];
  const status = (name: string) => legs.findLast((leg) => leg.name === name)?.status;
  const install = status("install");
  const sources = [
    ...new Set([
      ...(receipt?.reopen ?? []),
      ...legs.filter(({ name }) => name.startsWith("reopen:")).map(({ name }) => name.slice(7)),
    ]),
  ];
  const reopenVerdicts = sources.map((source) => legVerdict(status(`reopen:${source}`)));
  // A missing stop leg does not say whether Revit exited independently.
  const closure = record.revits.map(({ pid, year }) => ({
    session: `Revit ${year} (process ${pid})`,
    verdict:
      status(`stop:${pid}`) === "ok"
        ? ("succeeded" as const)
        : status(`stop:${pid}`) || legs.some(({ name }) => name.startsWith("stop:"))
          ? ("not-confirmed" as const)
          : ("not-attempted" as const),
  }));
  const reopenFailed =
    reopenVerdicts.includes("failed") ||
    (sources.length > 0 &&
      legs.some(({ name, status }) => name === "relaunch" && status === "failed"));
  const documents = sources
    .filter((_, index) => reopenVerdicts[index] === "failed")
    .map(
      (name) =>
        record.reopenNames.find(({ source }) => source === name)?.title ??
        basename(name.replaceAll("\\", "/")),
    );
  let reason = record.launchFailure;
  if (!reason && !install) {
    if (receipt?.state === "refused") reason = "The installer declined to start the update.";
    else if (status("download") === "failed")
      reason = "Tools could not download or verify the update.";
    else if (legs.some(({ name, status }) => name.startsWith("stop:") && status === "failed"))
      reason = "Tools could not finish preparing Revit for the update.";
    else if (receipt?.state === "abandoned")
      reason = "The installer stopped before reporting all results.";
  }
  return {
    installation: !install && handedOff(receipt) ? "not-confirmed" : legVerdict(install),
    reopening: reopenFailed
      ? "failed"
      : !sources.length ||
          (!handedOff(receipt) && !legs.some(({ name }) => name.startsWith("reopen:")))
        ? "not-attempted"
        : reopenVerdicts.every((verdict) => verdict === "succeeded")
          ? "succeeded"
          : "not-confirmed",
    restart:
      !status("successor") && handedOff(receipt) && status("done") === undefined
        ? "not-confirmed"
        : legVerdict(status("successor")),
    documents: [...new Set(documents)],
    closure,
    reason,
  };
}

function lifecycle(
  record: Admission,
  phase: UpdateProgress["state"],
  at: number,
  dismissed: boolean,
): UpdateLifecycle {
  const attempt = {
    requestId: record.requestId,
    version: record.candidate,
    startedAtUtc: record.admittedAtUtc,
    source: record.source,
  };
  if (!settledState(record)) {
    return {
      ...attempt,
      state: phase,
      deadlineAtUtc: record.deadlineAtUtc,
      overdue: at >= Date.parse(record.deadlineAtUtc),
      dismissed,
      revitWindows: record.revits.length,
      evidence: record.receipt ? evidence(record) : null,
    };
  }
  const finishedAtUtc =
    record.receipt?.legs.at(-1)?.observedAtUtc ??
    record.receiptObservedAtUtc ??
    record.admittedAtUtc;
  return { ...attempt, state: "result", finishedAtUtc, evidence: evidence(record) };
}

function settledFact(record: Admission, state: "ok" | "failed" | "refused"): UpdateFact {
  const failed = state === "ok" ? undefined : record.receipt?.legs.find((l) => l.status !== "ok");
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
