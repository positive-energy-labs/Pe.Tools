import { storedFiles } from "@pe/host-contracts/node/kinds";
import {
  CLOSE_REVIT,
  isOfferedUpdate,
  updatePlanRefusal,
  updateAppReady,
  updateInProgress,
  type UpdateLifecycle,
  type UpdateProgress,
} from "@pe/host-contracts/agent";
import { createStateCache, StateRejected } from "@pe/host-contracts/node/kinds";
import type { MachineUpdate, UpdateSource } from "./machine.ts";

import { updateApplyArgv, updateCheckArgv } from "@pe/host-contracts/pe-revit-contract";
import { Context } from "effect";
import { randomUUID } from "node:crypto";
import {
  isUpdatePlanId,
  UpdateAbandoned,
  UpdateApplyRefusal,
  UpdateLaunchFailure,
  UpdateResponseRefusal,
  type UpdateFact,
  type UpdateReaderOptions,
} from "./update-reader-contract.ts";
import {
  unreadLeg,
  rejectedUpdateLookup,
  updateAdmissionKind,
  validateReceipt,
  validateUpdatePlan,
  type Admission,
  type HistoryEntry,
  type StoredUpdate,
} from "./update-record.ts";
import { bounded, READ_MS, readReceipt, UnknownUpdateRequest } from "./update-sdk.ts";
import {
  after,
  announceSettlements,
  bannerVisible,
  failureDiagnostic,
  interpretUpdate,
  lifecycle,
  mergeReceipt,
  previousResultsAt,
  said,
  settledState,
  shortenWait,
} from "./update-status.ts";
import { readUpdateTimings } from "./update-timings.ts";
export {
  isUpdatePlanId,
  UpdateAbandoned,
  UpdateLaunchFailure,
  UpdateResponseRefusal,
  type UpdateFact,
} from "./update-reader-contract.ts";
export { unreadLeg, updateAdmissionKind } from "./update-record.ts";
export type { UpdateRunner } from "./update-sdk.ts";

const PREPARATION_MS = 15 * 60_000;
const LATE_HANDOFF_WARNING_MS = 5_000;
const UNREADABLE = "Tools could not read its saved update status. The file was kept. Try again.";
const RECHECK =
  "The saved update status could not confirm whether this plan was already applied. Check for updates again before applying this plan.";

/** One persisted recovery handle. A lost acknowledgement is never permission to dispatch again. */
export function createUpdateReader(options: UpdateReaderOptions) {
  const now = options.now ?? (() => new Date().toISOString());
  let admission: Admission | null = null;
  /** Set when a record at this path was discarded: the reader no longer knows what was applied. */
  let discardedAtUtc: string | null = null;
  const saved = createStateCache(options.file, (value) => value);
  const marker = options.automaticOff ? storedFiles.stateMarker(options.automaticOff) : undefined;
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

  function save(change: (fresh: StoredUpdate | undefined) => StoredUpdate, newAdmission = false) {
    const before = stored;
    let written!: StoredUpdate;
    storedFiles.updateFence(options.file, (read): StoredUpdate => {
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
    announceSettlements(options.fact, before, written);
  }
  function saveExisting(change: (fresh: StoredUpdate) => StoredUpdate) {
    save((fresh) => {
      if (!fresh) throw new UpdateApplyRefusal(RECHECK);
      return change(fresh);
    });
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
      previousResults: previousResultsAt(previous, at),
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
      announceSettlements(options.fact, before, stored);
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
      if (rejected && record.receipt) {
        const lookup = rejectedUpdateLookup(options.file);
        if (lookup?.requestId !== record.requestId || lookup.planId !== record.planId)
          throw new UpdateApplyRefusal(RECHECK);
      }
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
    discardedAtUtc = record.discardedAtUtc;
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

  // Only SDK evidence can establish an operation after a discard. A successor can
  // first observe it after completion, when the phase timings are already final.
  async function sdkOperation(
    lookup = rejectedUpdateLookup(options.file),
  ): Promise<Admission | null> {
    if (!lookup) return null;
    const operation = await readReceipt(options.run, lookup).catch((error) => {
      if (error instanceof UnknownUpdateRequest) return null;
      throw error;
    });
    if (!operation) return null;
    const { receipt, error } = operation;
    const at = now();
    return shortenWait(
      {
        requestId: receipt.requestId,
        planId: receipt.planId,
        admittedAtUtc: at,
        deadlineAtUtc: after(at, PREPARATION_MS),
        port: null,
        receipt,
        receiptObservedAtUtc: at,
        receiptError: error,
        bannerShownAtUtc: receipt.state === "running" ? null : at,
        candidate: null,
        fromVersion: null,
        source: "command",
        sdkOnly: true,
        launchFailure: null,
        discardedAtUtc: at,
      },
      at,
    );
  }

  async function recoverRejected() {
    if (!rejected) return;
    try {
      const lookup = rejectedUpdateLookup(options.file);
      const record = await sdkOperation(lookup);
      load();
      if (record && rejected) persist(record);
      else if (rejected) {
        save(() => {
          const latest = rejectedUpdateLookup(options.file);
          if (lookup?.requestId !== latest?.requestId || lookup?.planId !== latest?.planId)
            throw new UpdateApplyRefusal(RECHECK);
          return { discardedAtUtc: discardedAtUtc ?? now() };
        }, true);
        value = { ...value, receiptLeg: unreadLeg() };
      }
    } catch (error) {
      value = {
        ...value,
        receiptLeg: { ...unreadLeg(), attemptedAtUtc: now(), error: String(error) },
      };
    }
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
        saveExisting((fresh) => ({ ...fresh, deadlineAtUtc: record.deadlineAtUtc }));
      const { receipt, error } = await readReceipt(options.run, record);
      load();
      const active = admission?.requestId === record.requestId ? admission : null;
      const latest =
        active ?? previous.find(({ record: item }) => item.requestId === record.requestId)?.record;
      if (!latest) return;
      const next = mergeReceipt(latest, receipt, now(), error);
      if (next === latest) return;
      if (active) persist(next, attemptedAtUtc);
      else {
        saveExisting((fresh) => ({
          ...fresh,
          previous: fresh.previous?.map((item) =>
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
        rejected ? recoverRejected() : recover(),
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
      if (rejected) {
        await recoverRejected();
        if (rejected && value.receiptLeg.error) throw new UpdateApplyRefusal(UNREADABLE);
      }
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
      let admittedPlan = value.plan?.planId === planId ? value.plan : null;
      if (!admittedPlan && source === "command") {
        // A command may name a persisted SDK plan that this host never checked.
        // Ask the installed SDK for that exact plan before admitting any effects.
        const before = stored;
        const preview = await bounded(
          options.run(
            updateApplyArgv({
              planId,
              manifest: options.manifest,
              plan: true,
            }),
          ),
          READ_MS,
        );
        if (preview.diagnostics.some(({ code }) => code === "update.revit-blocks"))
          throw new UpdateApplyRefusal(CLOSE_REVIT);
        if (stored !== before || preview.exitCode !== 0) throw new UpdateApplyRefusal(RECHECK);
        admittedPlan = validateUpdatePlan(preview.result);
      }
      if (!admittedPlan || admittedPlan.planId !== planId || !isOfferedUpdate(admittedPlan))
        throw new UpdateApplyRefusal(
          "The update check changed. Review the current update before installing.",
        );
      const refusal = updatePlanRefusal(admittedPlan);
      if (refusal) throw new UpdateApplyRefusal(refusal);
      const candidate = admittedPlan.latest;
      if (noShortcutArgs && pausedVersion && candidate === pausedVersion)
        throw new UpdateApplyRefusal("Automatic updates are paused for this version.");
      const admittedAtUtc = now();
      const record: Admission = {
        requestId: randomUUID(),
        planId,
        admittedAtUtc,
        deadlineAtUtc: after(admittedAtUtc, PREPARATION_MS),
        port: options.boundPort?.() ?? null,
        receiptObservedAtUtc: null,
        bannerShownAtUtc: null,
        receipt: null,
        receiptError: null,
        candidate,
        fromVersion: admittedPlan.current,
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
        saveExisting((fresh) => ({
          ...fresh,
          previous: fresh.previous?.map((entry) =>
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
        saveExisting((fresh) => ({ ...fresh, bannerShownAtUtc: shownAt }));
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
    saveExisting((fresh) => ({ ...fresh, pausedVersion: null }));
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
    async resumeHandoff() {
      if (!options.installed) return null;
      // Binding precedes custody. Only the eventual owner may rewrite the record.
      const read = saved.read();
      const record =
        read.kind === "ok" && "requestId" in read.value
          ? read.value
          : read.kind === "unavailable" && read.error instanceof StateRejected
            ? await sdkOperation().catch(() => null)
            : null;
      const inFlight =
        record?.receipt?.state === "running" &&
        record.receipt.legs.some((leg) => leg.name === "handoff");
      return record && (inFlight || interpretUpdate(record).status === "handoff")
        ? { port: record.port, requestId: record.requestId }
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

export class UpdateReader extends Context.Service<
  UpdateReader,
  ReturnType<typeof createUpdateReader>
>()("pe/UpdateReader") {}
