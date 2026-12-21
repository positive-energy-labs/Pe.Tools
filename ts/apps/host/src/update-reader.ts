import {
  isOfferedUpdate,
  updateInProgress,
  type UpdateLifecycle,
  type UpdateProgress,
} from "@pe/host-contracts/agent";
import { createStateCache, StateRejected, storedFiles } from "@pe/host-contracts/node/kinds";
import { updateApplyArgv, updateCheckArgv } from "@pe/host-contracts/pe-revit-contract";
import { Context } from "effect";
import { randomUUID } from "node:crypto";
import type { MachineUpdate, UpdateSource } from "./machine.ts";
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
  rejectedUpdateLookup,
  unreadLeg,
  updateAdmissionKind,
  validateReceipt,
  validateUpdatePlan,
  type Admission,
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
  const saved = createStateCache(options.file, (value) => value);
  const marker = options.automaticOff ? storedFiles.stateMarker(options.automaticOff) : undefined;
  let stored: StoredUpdate | undefined;
  let fileState: "ok" | "rejected" | "unavailable" = "ok";
  let discardedFallback: string | null = null;
  let shortDeadline: string | null = null;
  let refreshing: Promise<MachineUpdate> | undefined;
  let refreshingFeed = false;
  let applying:
    | { planId: string; result: Promise<MachineUpdate>; cancel: (requestId: string) => void }
    | undefined;
  let dismissed = false;
  let applyRefusal: string | null = null;
  // Only the admitting host exits for its handoff; a successor observes the same running request.
  let phase: UpdateProgress["state"] = "host-starting";
  const listeners = new Set<(update: MachineUpdate) => void>();
  let value: Pick<MachineUpdate, "plan" | "planLeg" | "receiptLeg"> = {
    plan: null,
    planLeg: unreadLeg(),
    receiptLeg: unreadLeg(),
  };

  const activeRecord = (): Admission | null => {
    if (!stored || !("requestId" in stored)) return null;
    const { previous: _, pausedVersion: __, ...record } = stored;
    return shortDeadline ? { ...record, deadlineAtUtc: shortDeadline } : record;
  };
  const setReceiptLeg = (
    observedAtUtc: string | null,
    attemptedAtUtc: string | null,
    error: string | null,
  ) => {
    value = { ...value, receiptLeg: { observedAtUtc, attemptedAtUtc, error } };
  };
  const automaticOn = () => {
    try {
      return !marker?.present();
    } catch {
      return false;
    }
  };

  function save(
    change: (fresh: StoredUpdate | undefined) => StoredUpdate,
    mode: "any" | "new" | "existing" = "any",
  ) {
    const before = stored;
    let written!: StoredUpdate;
    storedFiles.updateFence(options.file, (read): StoredUpdate => {
      if (read.kind === "unavailable") {
        if (!(read.error instanceof StateRejected)) throw read.error;
        if (mode !== "new" || fileState !== "rejected") throw new UpdateApplyRefusal(RECHECK);
      } else if (fileState === "rejected") throw new UpdateApplyRefusal(RECHECK);
      const fresh = read.kind === "ok" ? read.value : undefined;
      if ((mode === "existing" && !fresh) || JSON.stringify(fresh) !== JSON.stringify(stored))
        throw new UpdateApplyRefusal(RECHECK);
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
    discardedFallback = written.discardedAtUtc;
    if (
      !("requestId" in written) ||
      (before && "requestId" in before && before.requestId !== written.requestId) ||
      (shortDeadline && written.deadlineAtUtc <= shortDeadline)
    )
      shortDeadline = null;
    fileState = "ok";
    saved.committed(written, JSON.stringify(written));
    announceSettlements(options.fact, before, written);
  }
  const mapPrevious = (requestId: string, map: (record: Admission) => Admission) =>
    save(
      (fresh) => ({
        ...fresh!,
        previous: fresh!.previous?.map((entry) =>
          entry.record.requestId === requestId ? { ...entry, record: map(entry.record) } : entry,
        ),
      }),
      "existing",
    );

  const snapshot = (): MachineUpdate => {
    const at = Date.parse(now());
    const admission = activeRecord();
    const state: UpdateLifecycle =
      fileState === "unavailable"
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
      pausedVersion: stored?.pausedVersion ?? null,
      previousResults: previousResultsAt(stored?.previous ?? [], at),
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
    const before = stored;
    const priorId = before && "requestId" in before ? before.requestId : null;
    const wasFileState = fileState;
    fileState =
      read.kind !== "unavailable"
        ? "ok"
        : read.error instanceof StateRejected
          ? "rejected"
          : "unavailable";
    stored = read.kind === "ok" ? read.value : undefined;
    if (
      (!stored && before !== undefined) ||
      (fileState === "rejected" && wasFileState !== "rejected")
    ) {
      discardedFallback = now();
      value = { ...value, plan: null, planLeg: unreadLeg() };
    } else if (stored) discardedFallback = stored.discardedAtUtc;
    const next = stored && "requestId" in stored ? stored : null;
    if (next && !settledState(next)) {
      if (priorId !== next.requestId) {
        const shortened = shortenWait(next, now()).deadlineAtUtc;
        shortDeadline = shortened < next.deadlineAtUtc ? shortened : null;
      }
    } else shortDeadline = null;
    if (priorId !== (next?.requestId ?? null)) {
      phase = "host-starting";
      dismissed = false;
      applyRefusal = null;
    }
    if (stored || before !== undefined || wasFileState !== fileState) {
      setReceiptLeg(next?.receiptObservedAtUtc ?? null, null, next?.receiptError ?? null);
      announceSettlements(options.fact, before, stored);
      publish();
    }
  }

  const current = () => (options.installed && load(), snapshot());

  function persist(record: Admission, attemptedAtUtc = record.receiptObservedAtUtc) {
    const prior = activeRecord();
    save(
      (fresh) => {
        if (fileState === "rejected" && record.receipt) {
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
      },
      prior ? "any" : "new",
    );
    const handingOff = phase === "preparing" && interpretUpdate(record).status === "handoff";
    const late = Date.parse(now()) >= Date.parse(record.deadlineAtUtc);
    if (handingOff) {
      phase = "handing-off";
      dismissed = false;
    }
    setReceiptLeg(record.receiptObservedAtUtc, attemptedAtUtc, record.receiptError);
    publish();
    if (handingOff) options.handoff?.(record.requestId, late ? LATE_HANDOFF_WARNING_MS : 0);
  }

  const readRejectedReceipt = (lookup = rejectedUpdateLookup(options.file)) =>
    lookup
      ? readReceipt(options.run, lookup).catch((error) => {
          if (error instanceof UnknownUpdateRequest) return null;
          throw error;
        })
      : Promise.resolve(null);

  async function recover(target?: Admission) {
    const attemptedAtUtc = now();
    const record = target ?? activeRecord();
    const isRejected = !target && fileState === "rejected";
    if (!isRejected && (!record || settledState(record))) return;
    try {
      if (isRejected) {
        const lookup = rejectedUpdateLookup(options.file);
        const operation = await readRejectedReceipt(lookup);
        load();
        if (fileState !== "rejected") return;
        if (operation) {
          const at = now();
          return persist(
            shortenWait(
              {
                requestId: operation.receipt.requestId,
                planId: operation.receipt.planId,
                admittedAtUtc: at,
                deadlineAtUtc: after(at, PREPARATION_MS),
                port: null,
                revits: [],
                reopenNames: [],
                receipt: operation.receipt,
                receiptObservedAtUtc: at,
                receiptError: operation.error,
                bannerShownAtUtc: operation.receipt.state === "running" ? null : at,
                candidate: null,
                fromVersion: null,
                source: "command",
                sdkOnly: true,
                launchFailure: null,
                discardedAtUtc: at,
              },
              at,
            ),
          );
        }
        save(() => {
          const latest = rejectedUpdateLookup(options.file);
          if (lookup?.requestId !== latest?.requestId || lookup?.planId !== latest?.planId)
            throw new UpdateApplyRefusal(RECHECK);
          return { discardedAtUtc: stored?.discardedAtUtc ?? discardedFallback ?? now() };
        }, "new");
        return setReceiptLeg(null, null, null);
      }
      // A successor records its shorter evidence window when it starts recovery.
      if (shortDeadline && activeRecord()?.requestId === record!.requestId)
        save((fresh) => ({ ...fresh!, deadlineAtUtc: shortDeadline! }), "existing");
      const { receipt, error } = await readReceipt(options.run, record!);
      load();
      const active = activeRecord();
      const isActive = active?.requestId === record!.requestId;
      const latest = isActive
        ? active
        : stored?.previous?.find(({ record: item }) => item.requestId === record!.requestId)
            ?.record;
      if (!latest) return;
      const next = mergeReceipt(latest, receipt, now(), error);
      if (next === latest) return;
      if (isActive) persist(next, attemptedAtUtc);
      else {
        mapPrevious(next.requestId, () => next);
        publish();
      }
    } catch (error) {
      if (isRejected) setReceiptLeg(null, now(), String(error));
      else if (activeRecord()?.requestId === record?.requestId)
        setReceiptLeg(value.receiptLeg.observedAtUtc, attemptedAtUtc, String(error));
    }
  }

  async function checkPlan(attemptedAtUtc: string) {
    try {
      const envelope = await bounded(
        options.run(updateCheckArgv({ manifest: options.manifest })),
        READ_MS,
      );
      if (envelope.exitCode !== 0) throw Error(said(envelope));
      const plan = validateUpdatePlan(envelope.result);
      const active = activeRecord();
      if (!active || settledState(active)) applyRefusal = null;
      value = { ...value, plan, planLeg: { observedAtUtc: now(), attemptedAtUtc, error: null } };
    } catch (error) {
      value = { ...value, planLeg: { ...value.planLeg, attemptedAtUtc, error: String(error) } };
    }
  }

  function refresh(checkFeed = true): Promise<MachineUpdate> {
    if (refreshing)
      return checkFeed && !refreshingFeed ? refreshing.then(() => refresh(true)) : refreshing;
    refreshingFeed = checkFeed;
    refreshing = (async () => {
      if (!options.installed) return current();
      load();
      await Promise.all([
        checkFeed ? checkPlan(now()) : Promise.resolve(),
        recover(),
        ...(stored?.previous ?? []).map(({ record }) => recover(record)),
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
            if (update.requestId !== activeRecord()?.requestId)
              throw new UpdateApplyRefusal(RECHECK);
            return snapshot();
          })
        : Promise.reject(Error("Another update is already in progress."));
    const noShortcutArgs = source === "automatic";
    const cancelApply = new AbortController();
    const requireActive = (requestId: string) => {
      load();
      const cur = activeRecord();
      if (cur?.requestId !== requestId) throw new UpdateAbandoned(requestId);
      return cur;
    };
    const result = (async () => {
      if (refreshing) await refreshing;
      load();
      if (fileState === "rejected") await recover();
      if (fileState === "unavailable" || (fileState === "rejected" && value.receiptLeg.error))
        throw new UpdateApplyRefusal(UNREADABLE);
      const existing = activeRecord();
      if (existing?.planId === planId) {
        await recover();
        requireActive(existing.requestId);
        return current();
      }
      if (updateInProgress(snapshot().lifecycle))
        throw new UpdateApplyRefusal(
          "An update is still being checked. Wait for its result or abandon it in Settings.",
        );
      const admittedPlan = value.plan?.planId === planId ? value.plan : null;
      const candidate = admittedPlan && isOfferedUpdate(admittedPlan) ? admittedPlan.latest : null;
      if (noShortcutArgs && stored?.pausedVersion && candidate === stored.pausedVersion)
        throw new UpdateApplyRefusal("Automatic updates are paused for this version.");
      if (source !== "command" && !candidate)
        throw new UpdateApplyRefusal(
          "The update check changed. Review the current update before installing.",
        );
      // Replay guard: after a discard, admit only a plan checked strictly after the discard.
      const discard = stored?.discardedAtUtc ?? discardedFallback;
      if (
        discard &&
        !(
          value.plan?.planId === planId &&
          Date.parse(value.plan.observedAtUtc) > Date.parse(discard)
        )
      )
        throw new UpdateApplyRefusal(RECHECK);
      const admittedAtUtc = now();
      const planRevits = admittedPlan?.revits ?? [];
      const record: Admission = {
        requestId: randomUUID(),
        planId,
        admittedAtUtc,
        deadlineAtUtc: after(admittedAtUtc, PREPARATION_MS),
        port: options.boundPort?.() ?? null,
        revits: planRevits.map(({ pid, year, documents }) => ({
          pid,
          label:
            documents
              .map((d) => d.title)
              .filter(Boolean)
              .join(", ") || `Revit ${year}`,
        })),
        reopenNames: planRevits.flatMap(({ documents }) =>
          documents.flatMap(({ reopenSource: s, title }) =>
            s && title ? [{ source: s, title }] : [],
          ),
        ),
        receiptObservedAtUtc: null,
        bannerShownAtUtc: null,
        receipt: null,
        receiptError: null,
        candidate,
        fromVersion: admittedPlan?.current ?? null,
        source,
        launchFailure: null,
        discardedAtUtc: discard,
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
        const cur = requireActive(record.requestId);
        if (envelope.diagnostics.some(({ code }) => code === "update.not-installed"))
          throw new UpdateLaunchFailure("Tools could not find its installed updater.");
        const receipt = validateReceipt(envelope.result, record.requestId, planId);
        const next = mergeReceipt(cur, receipt, now(), failureDiagnostic(receipt, envelope));
        if (next !== cur) persist(next, attemptedAtUtc);
      } catch (error) {
        const cur = requireActive(record.requestId);
        if (cur.receipt) return current();
        if (error instanceof UpdateLaunchFailure)
          return (
            persist(
              { ...record, receiptObservedAtUtc: now(), launchFailure: error.message },
              attemptedAtUtc,
            ),
            current()
          );
        persist({ ...shortenWait(record, now()), receiptError: String(error) }, attemptedAtUtc);
        await recover();
      }
      requireActive(record.requestId);
      return current();
    })().finally(() => {
      if (applying?.result === result) applying = undefined;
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
    if (fileState === "unavailable") throw new UpdateResponseRefusal(UNREADABLE);
    const state = snapshot().lifecycle;
    const admission = activeRecord();
    if (action === "shown") {
      const shownAt = now();
      const prev = stored?.previous?.find(
        ({ record }) => record.requestId === requestId && settledState(record),
      );
      if (prev) {
        if (prev.record.bannerShownAtUtc) return current();
        mapPrevious(requestId, (record) => ({ ...record, bannerShownAtUtc: shownAt }));
      } else if (
        admission?.requestId === requestId &&
        state.state === "result" &&
        !admission.bannerShownAtUtc
      ) {
        save((fresh) => ({ ...fresh!, bannerShownAtUtc: shownAt }), "existing");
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
    if (action === "dismiss") return ((dismissed = true), publish());
    const at = now();
    save((fresh) => ({
      discardedAtUtc: at,
      pausedVersion: admission.candidate,
      previous: [...(fresh?.previous ?? []), { record: admission, abandoned: true }],
    }));
    applying?.cancel(requestId);
    applyRefusal = null;
    applying = undefined;
    value = { plan: null, planLeg: unreadLeg(), receiptLeg: unreadLeg() };
    return publish();
  }

  return {
    refresh,
    apply,
    respond,
    async resumeAutomatic(version: string) {
      load();
      if (fileState === "unavailable" || stored?.pausedVersion !== version)
        throw new UpdateResponseRefusal("The automatic update pause changed.");
      save((fresh) => ({ ...fresh!, pausedVersion: null }), "existing");
      return publish();
    },
    async setAutomatic(on: boolean) {
      if (!marker) throw Error("Automatic updates have no switch on this host.");
      load();
      marker.set(!on);
      return publish();
    },
    refuseApply(error: unknown) {
      applyRefusal =
        error instanceof UpdateApplyRefusal ? error.message : "Tools could not start the update.";
      return (publish(), { error: applyRefusal });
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
      const hit =
        read.kind === "ok" && "requestId" in read.value
          ? { port: read.value.port, requestId: read.value.requestId, receipt: read.value.receipt }
          : read.kind === "unavailable" && read.error instanceof StateRejected
            ? await readRejectedReceipt()
                .then((op) =>
                  op ? { port: null, requestId: op.receipt.requestId, receipt: op.receipt } : null,
                )
                .catch(() => null)
            : null;
      return hit?.receipt?.state === "running" &&
        hit.receipt.legs.some((leg) => leg.name === "handoff")
        ? { port: hit.port, requestId: hit.requestId }
        : null;
    },
  };
}

export class UpdateReader extends Context.Service<
  UpdateReader,
  ReturnType<typeof createUpdateReader>
>()("pe/UpdateReader") {}
