/** Settings shares the host’s update evidence and result copy with the root banner. */
import {
  blockersOf,
  INSTALL_FAILED,
  type Machine,
  type Reading,
  type UpdateOutcome,
  type UpdateTimingReport,
  type UpdateVerdict,
} from "@pe/host-contracts/agent";
import { useBusy } from "@pe/ui/pane";
import { Button, OutcomeDetails, OutcomeLine, Switch } from "@pe/ui/write";
import { useEffect, useState } from "react";
import { refreshResource } from "#/host/environment-state";
import {
  readSavedUpdateTimings,
  recheckUpdate,
  respondToUpdate,
  resumeAutomaticUpdate,
  setAutomaticUpdates,
} from "#/host/install";
import { disconnected, hhmm, machineOf } from "./model";
import { updateStatus } from "./update-state";
import { SEED_REFUSAL, useUpdateConsent } from "./use-machine";

const mb = (bytes: number) => `${Math.round(bytes / 1_048_576)} MB`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const CLOSURE: Record<UpdateVerdict, string> = {
  succeeded: "Closed",
  failed: "Could not close",
  "not-confirmed": "Could not confirm closure of",
  "not-attempted": "No closure attempted for",
};
const REVIT_START: Record<UpdateVerdict, string> = {
  succeeded: "Revit started.",
  failed: "One or more Revit sessions did not become ready.",
  "not-confirmed": "Revit startup has not been confirmed.",
  "not-attempted": "The update did not attempt to start Revit.",
};
const REOPEN: Record<Exclude<UpdateVerdict, "failed">, string> = {
  succeeded: "Revit documents reopened.",
  "not-confirmed": "Reopening Revit documents has not been confirmed.",
  "not-attempted": "The update did not attempt to reopen any Revit documents.",
};
const RESTART: Record<UpdateVerdict | "not-ready", string> = {
  succeeded: "Pe.Tools restarted.",
  failed: "Pe.Tools did not restart automatically.",
  "not-ready": "Pe.Tools restarted but did not become ready.",
  "not-confirmed": "A Pe.Tools restart has not been confirmed.",
  "not-attempted": "No Pe.Tools restart was attempted.",
};

function useUpdateOp() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useBusy(busy, "saving…");
  const wrap = async (work: () => Promise<void>, after?: () => void) => {
    setBusy(true);
    try {
      await work();
    } finally {
      after?.();
      setBusy(false);
    }
  };
  const run = (work: () => Promise<void>, after?: () => void) => {
    if (busy) return;
    setError(null);
    void wrap(work, after).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  };
  return { busy, error, run, wrap };
}

/** The automatic-update off switch: one instrument, drawn in the Update group and on its card. */
export function AutomaticUpdates({
  reading,
  fixture,
}: {
  reading: Reading<Machine>;
  fixture: boolean;
}) {
  const machine = machineOf(reading);
  const op = useUpdateOp();
  if (!machine) return null;
  const { pausedVersion } = machine.update;
  const off = fixture ? SEED_REFUSAL : disconnected(reading) ? "Tools is disconnected." : null;
  return (
    <>
      <Switch
        row
        label="Update automatically"
        says="Installs a new version once no Revit has been open for two minutes and Pea is idle"
        checked={machine.update.automatic}
        act={(enabled) =>
          op.wrap(
            () => setAutomaticUpdates(enabled),
            () => refreshResource({ kind: "machine" }),
          )
        }
        refusal={off}
      />
      {machine.update.automatic && pausedVersion ? (
        <div>
          <p>
            Automatic updates are paused for {pausedVersion}. Newer versions can still install
            automatically.
          </p>
          {!off ? (
            <Button
              label="Resume"
              kind="quiet"
              busy={op.busy}
              onPress={() => op.run(() => resumeAutomaticUpdate(pausedVersion))}
            />
          ) : null}
          {op.error ? <OutcomeLine kind="error" text={op.error} /> : null}
        </div>
      ) : null}
    </>
  );
}

export function UpdateResultLine({
  outcome,
  version,
}: {
  outcome: UpdateOutcome;
  version: string | null;
}) {
  const evidence = outcome.evidence;
  if (!evidence) return null;
  const recovery = evidence.kind === "attempted" ? evidence : null;
  const installation =
    evidence.kind === "up-to-date"
      ? "Pe.Tools is up to date."
      : evidence.kind === "not-attempted"
        ? "No installation was attempted."
        : {
            succeeded: version ? `Updated to ${version}.` : "The update was installed.",
            failed: INSTALL_FAILED,
            "not-confirmed": "Installation has not been confirmed.",
          }[evidence.installation];
  const kind =
    outcome.status === "failed" || outcome.status === "refused"
      ? "error"
      : outcome.status === "ok" &&
          (evidence.kind === "up-to-date" || recovery?.installation === "succeeded")
        ? "ok"
        : "advisory";
  const lines = [
    evidence.reason && evidence.reason !== installation
      ? /[.!?]$/.test(evidence.reason)
        ? evidence.reason
        : `${evidence.reason}.`
      : null,
    ...(recovery
      ? [
          REVIT_START[recovery.revitStart],
          recovery.reopening.verdict === "failed"
            ? `Could not reopen ${recovery.reopening.documents.join(", ")}.`
            : REOPEN[recovery.reopening.verdict],
          RESTART[recovery.restart],
        ]
      : []),
    ...evidence.closure.map(({ session, verdict }) => `${CLOSURE[verdict]} ${session}.`),
  ].filter((line): line is string => line !== null);
  return (
    <div role="status">
      <OutcomeLine kind={kind} text={installation} />
      {lines.map((line, i) => (
        <p key={`${i}:${line}`}>{line}</p>
      ))}
    </div>
  );
}

const formatTiming = (time: UpdateTimingReport["timings"][number]) =>
  [
    time.phase
      .replaceAll("-", " ")
      .replace(/^tray window ready$/, "Tray window ready")
      .replace(/^revit sdk/, "Revit SDK")
      .replace(/^revit add in/, "Pe.Tools add-in"),
    time.status + (time.durationMs === null ? "" : ` ${(time.durationMs / 1_000).toFixed(3)} s`),
    time.detail,
  ]
    .filter(Boolean)
    .join(" · ");

export function UpdateGroup({
  reading,
  fixture,
  checking = false,
}: {
  reading: Reading<Machine>;
  fixture: boolean;
  /** A recheck is in flight somewhere this group cannot see (a specimen draws it). */
  checking?: boolean;
}) {
  const machine = machineOf(reading);
  const receipt = machine?.update.receipt;
  const gap = disconnected(reading);
  const consent = useUpdateConsent(reading, fixture);
  const [timings, setTimings] = useState<UpdateTimingReport | null>(null);
  const check = useUpdateOp();
  const abandon = useUpdateOp();
  useEffect(() => {
    if (!receipt || fixture || gap || check.busy) return;
    const controller = new AbortController();
    void readSavedUpdateTimings(controller.signal)
      .then((report) => report && !controller.signal.aborted && setTimings(report))
      .catch(() => {});
    return () => controller.abort();
  }, [receipt, fixture, gap, check.busy]);
  if (!machine) return null;
  const { lifecycle, applyRefusal, requestId } = machine.update;
  const timingDetails = timings?.requestId === requestId ? timings.timings.map(formatTiming) : null;
  const status = updateStatus(machine, check.busy || checking);
  const recheck = (
    <>
      <Button
        label="recheck"
        hint="Check for updates and check which Revit windows are open."
        refusal={fixture ? SEED_REFUSAL : gap ? "Tools is disconnected." : null}
        busy={check.busy}
        onPress={() => check.run(recheckUpdate, () => refreshResource({ kind: "machine" }))}
      />
      {check.error ? <OutcomeLine kind="error" text="The update check failed." /> : null}
    </>
  );

  const isPlan = status.state === "available" || status.state === "ready";
  let body;
  if (isPlan) {
    const { plan } = status;
    const blockers = blockersOf(plan);
    const blockedByRevit = blockers.some(({ revit }) => revit !== null);
    const closing = plan.effects.close.length;
    const unknown = plan.revits.filter((r) => r.unknown).map((r) => r.year);
    const refusal =
      consent.refusal ??
      (blockers.length ? "Resolve the issue above before installing the update." : null);
    body = (
      <>
        <span className="flex flex-wrap items-baseline gap-2">
          <span className="font-strong">
            Update to <span className="font-mono">{plan.latest}</span>
          </span>
          <span className="text-ink-2">
            from <span className="font-mono">{plan.current}</span>
            {plan.msi ? ` · ${mb(plan.msi.size)}` : ""}
          </span>
        </span>
        {blockers.map(({ blocker, revit }) => (
          <div
            key={`${blocker.code}-${revit?.pid ?? "plan"}`}
            className="flex flex-col"
            aria-label="blocker"
          >
            <span className="flex flex-wrap items-center gap-1.5">
              <span data-tone="caution">Blocked by</span>
              {revit ? (
                <>
                  <span className="font-strong">
                    {revit.documents.find((d) => d.isModified)?.title ?? `Revit ${revit.year}`}
                  </span>
                  <span className="text-ink-2">Revit {revit.year}</span>
                </>
              ) : null}
            </span>
            <span className="text-ink-2">
              {revit?.unknown
                ? "Tools could not check this Revit window."
                : revit
                  ? "Resolve any open dialogs and save your work before trying again."
                  : "The installer cannot start with the current update plan. Check for updates again."}
            </span>
          </div>
        ))}
        <span className="text-ink-2">
          {blockedByRevit
            ? "Resolve the Revit issue above before updating. Tools closes Revit and tries to reopen your documents."
            : `Closes ${plural(closing, "Revit")} keeping their work, installs, then reopens ${plural(plan.effects.reopen.length, "document")}.${
                unknown.length
                  ? ` Revit ${unknown.join(", ")} is not answering yet; its documents are unknown and are kept if it answers.`
                  : ""
              }`}
        </span>
        <span className="flex flex-wrap items-center gap-2">
          <Button
            kind="commit"
            label={blockedByRevit ? "Update" : `close ${plural(closing, "Revit")} and update`}
            hint="Install this update."
            refusal={refusal}
            busy={consent.pending}
            onPress={() => void consent.consent()}
          />
          {recheck}
        </span>
        {refusal && blockers.length ? (
          <span data-tone="caution">Consent waits for the blocker above.</span>
        ) : null}
      </>
    );
  } else {
    const plan = machine.update.plan;
    const line =
      status.state === "applying"
        ? { kind: "busy" as const, text: status.label }
        : status.state === "checking"
          ? { kind: "busy" as const, text: "Checking for updates…" }
          : status.state === "failed" && status.during === "check"
            ? { kind: "error" as const, text: "Update information is unavailable." }
            : null;
    body = (
      <>
        <span className="flex items-center gap-2">
          {line ? (
            <OutcomeLine {...line} />
          ) : status.state === "idle" && plan && !plan.available ? (
            <>
              <span>
                Pe.Tools is up to date. <span className="font-mono">{plan.current}</span>
              </span>
              <span className="text-ink-2">checked {hhmm(plan.observedAtUtc)}</span>
            </>
          ) : status.state === "idle" ? (
            <span className="text-ink-2">Tools hasn’t checked for updates yet.</span>
          ) : null}
          <span className="ml-auto">{recheck}</span>
        </span>
        {status.state === "idle" && status.checkError ? (
          <OutcomeLine kind="error" text="The last update check failed." />
        ) : null}
      </>
    );
  }

  return (
    <div
      className="flex flex-col gap-1"
      aria-label={isPlan ? "update plan" : `update ${status.state}`}
    >
      {body}
      <AutomaticUpdates reading={reading} fixture={fixture} />
      <div className="flex flex-col gap-1 pt-1" aria-label="Update progress">
        {gap ? (
          <p>This window lost its connection. The update may still be running.</p>
        ) : (
          <>
            {lifecycle.state === "unavailable" ? <p>{lifecycle.reason}</p> : null}
            {"outcome" in lifecycle && lifecycle.outcome.evidence ? (
              <UpdateResultLine outcome={lifecycle.outcome} version={lifecycle.version} />
            ) : null}
            {applyRefusal && lifecycle.state !== "unavailable" ? <p>{applyRefusal}</p> : null}
            {"dialog" in lifecycle && lifecycle.dialog !== "blocking" ? (
              <div>
                <p>
                  The installer may still finish and restart Pe.Tools after you abandon this
                  request. Wait for it to finish before starting again.
                </p>
                <Button
                  label="Abandon update request"
                  kind="quiet"
                  busy={abandon.busy}
                  onPress={() => abandon.run(() => respondToUpdate(lifecycle.requestId, "abandon"))}
                />
                {abandon.error ? <OutcomeLine kind="error" text={abandon.error} /> : null}
              </div>
            ) : null}
          </>
        )}
        {timingDetails?.length ? <OutcomeDetails detail={timingDetails.join("\n")} /> : null}
      </div>
    </div>
  );
}
