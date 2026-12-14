/** Settings shares the host’s update evidence and result copy with the root banner. */
import type { Machine, Reading, UpdateTimingReport } from "@pe/host-contracts/agent";
import { useEffect, useState } from "react";

import { useBusy } from "@pe/ui/pane";
import { Button, OutcomeDetails, OutcomeLine, Switch } from "@pe/ui/write";
import { refreshResource } from "#/host/environment-state";
import {
  readSavedUpdateTimings,
  recheckUpdate,
  respondToUpdate,
  resumeAutomaticUpdate,
} from "#/host/install";
import { automaticUpdatesRpc } from "@pe/product-catalog/client/automatic-updates";

import {
  blockersOf,
  INSTALL_FAILED,
  type UpdateOutcome,
  type UpdateVerdict,
} from "@pe/host-contracts/agent";
import { disconnected, hhmm, machineOf } from "./model";
import { updateStatus } from "./update-state";
import { SEED_REFUSAL, useUpdateConsent } from "./use-machine";

const mb = (bytes: number) => `${Math.round(bytes / 1_048_576)} MB`;

/** The automatic-update off switch: one instrument, drawn in the Update group and on its card. */
export function AutomaticUpdates({
  reading,
  fixture,
}: {
  reading: Reading<Machine>;
  fixture: boolean;
}) {
  const machine = machineOf(reading);
  const [toggling, setToggling] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  useBusy(toggling || resuming, "saving…");
  const resume = async (version: string) => {
    if (resuming) return;
    setResuming(true);
    setResumeError(null);
    try {
      await resumeAutomaticUpdate(version);
    } catch (err) {
      setResumeError(err instanceof Error ? err.message : String(err));
    } finally {
      setResuming(false);
    }
  };
  if (!machine) return null;
  const { pausedVersion } = machine.update;
  return (
    <>
      <Switch
        row
        label="Update automatically"
        says="Installs a new version once no Revit has been open for two minutes and Pea is idle"
        checked={machine.update.automatic}
        act={async (enabled) => {
          setToggling(true);
          try {
            await automaticUpdatesRpc.run({ enabled });
          } finally {
            refreshResource({ kind: "machine" });
            setToggling(false);
          }
        }}
        refusal={fixture ? SEED_REFUSAL : disconnected(reading) ? "Tools is disconnected." : null}
      />
      {machine.update.automatic && pausedVersion ? (
        <div>
          <p>
            Automatic updates are paused for {pausedVersion}. Newer versions can still install
            automatically.
          </p>
          {!fixture && !disconnected(reading) ? (
            <Button
              label="Resume"
              kind="quiet"
              busy={resuming}
              onPress={() => void resume(pausedVersion)}
            />
          ) : null}
          {resumeError ? <OutcomeLine kind="error" text={resumeError} /> : null}
        </div>
      ) : null}
    </>
  );
}

const closureWords: Record<UpdateVerdict, string> = {
  succeeded: "Closed",
  failed: "Could not close",
  "not-confirmed": "Could not confirm closure of",
  "not-attempted": "No closure attempted for",
};

export function UpdateResultLine({
  outcome,
  version,
}: {
  outcome: UpdateOutcome;
  version: string | null;
}) {
  const evidence = outcome.evidence;
  if (!evidence) return null;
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
  const recovery = evidence.kind === "attempted" ? evidence : null;
  const revitStart =
    recovery &&
    {
      succeeded: "Revit started.",
      failed: "One or more Revit sessions did not become ready.",
      "not-confirmed": "Revit startup has not been confirmed.",
      "not-attempted": "The update did not attempt to start Revit.",
    }[recovery.revitStart];
  const reopening =
    recovery &&
    (recovery.reopening.verdict === "failed"
      ? `Could not reopen ${recovery.reopening.documents.join(", ")}.`
      : {
          succeeded: "Revit documents reopened.",
          "not-confirmed": "Reopening Revit documents has not been confirmed.",
          "not-attempted": "The update did not attempt to reopen any Revit documents.",
        }[recovery.reopening.verdict]);
  const restart =
    recovery &&
    {
      succeeded: "Pe.Tools restarted.",
      failed: "Pe.Tools did not restart automatically.",
      "not-ready": "Pe.Tools restarted but did not become ready.",
      "not-confirmed": "A Pe.Tools restart has not been confirmed.",
      "not-attempted": "No Pe.Tools restart was attempted.",
    }[recovery.restart];
  return (
    <div role="status">
      <OutcomeLine
        kind={
          outcome.status === "failed" || outcome.status === "refused"
            ? "error"
            : outcome.status === "ok" &&
                (evidence.kind === "up-to-date" || recovery?.installation === "succeeded")
              ? "ok"
              : "advisory"
        }
        text={installation}
      />
      {/* The host's reason may come unpunctuated; every line here is a sentence. */}
      {evidence.reason && evidence.reason !== installation ? (
        <p>{/[.!?]$/.test(evidence.reason) ? evidence.reason : `${evidence.reason}.`}</p>
      ) : null}
      {recovery ? (
        <>
          <p>{revitStart}</p>
          <p>{reopening}</p>
          <p>{restart}</p>
        </>
      ) : null}
      {evidence.closure.map(({ session, verdict }) => (
        <p key={session}>
          {closureWords[verdict]} {session}.
        </p>
      ))}
    </div>
  );
}

function Receipt({
  machine,
  gap,
  timings,
}: {
  machine: Machine;
  gap: boolean;
  timings: UpdateTimingReport | null;
}) {
  const { lifecycle, applyRefusal } = machine.update;
  const [abandoning, setAbandoning] = useState(false);
  const [abandonError, setAbandonError] = useState<string | null>(null);
  useBusy(abandoning, "saving…");
  const abandon = async (id: string) => {
    if (abandoning) return;
    setAbandoning(true);
    setAbandonError(null);
    try {
      await respondToUpdate(id, "abandon");
    } catch (err) {
      setAbandonError(err instanceof Error ? err.message : String(err));
    } finally {
      setAbandoning(false);
    }
  };
  const mayAbandon = "dialog" in lifecycle && lifecycle.dialog !== "blocking";
  const requestId = machine.update.requestId;
  const report = timings?.requestId === requestId ? timings : null;
  const timingDetails = report?.timings.map((time) => {
    const phase = time.phase
      .replaceAll("-", " ")
      .replace(/^tray window ready$/, "Tray window ready")
      .replace(/^revit sdk/, "Revit SDK")
      .replace(/^revit add in/, "Pe.Tools add-in");
    const seconds =
      time.durationMs === null ? "" : " " + (time.durationMs / 1_000).toFixed(3) + " s";
    return [phase, time.status + seconds, time.detail].filter(Boolean).join(" · ");
  });
  return (
    <div className="flex flex-col gap-1 pt-1" aria-label="Update progress">
      {gap ? <p>This window lost its connection. The update may still be running.</p> : null}
      {!gap && lifecycle.state === "unavailable" ? <p>{lifecycle.reason}</p> : null}
      {!gap && "outcome" in lifecycle && lifecycle.outcome.evidence ? (
        <UpdateResultLine outcome={lifecycle.outcome} version={lifecycle.version} />
      ) : null}
      {timingDetails?.length ? <OutcomeDetails detail={timingDetails.join("\n")} /> : null}
      {!gap && applyRefusal && lifecycle.state !== "unavailable" ? <p>{applyRefusal}</p> : null}
      {!gap && mayAbandon ? (
        <div>
          <p>
            The installer may still finish and restart Pe.Tools after you abandon this request. Wait
            for it to finish before starting again.
          </p>
          <Button
            label="Abandon update request"
            kind="quiet"
            busy={abandoning}
            onPress={() => void abandon(lifecycle.requestId)}
          />
          {abandonError ? <OutcomeLine kind="error" text={abandonError} /> : null}
        </div>
      ) : null}
    </div>
  );
}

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
  const [checkingNow, setCheckingNow] = useState(false);
  const [checkError, setCheckError] = useState(false);
  useBusy(checkingNow, "saving…");
  const recheckNow = async () => {
    if (checkingNow) return;
    setCheckingNow(true);
    setCheckError(false);
    try {
      await recheckUpdate();
    } catch {
      setCheckError(true);
    } finally {
      refreshResource({ kind: "machine" });
      setCheckingNow(false);
    }
  };
  useEffect(() => {
    if (!receipt || fixture || gap || checkingNow) return;
    const controller = new AbortController();
    void readSavedUpdateTimings(controller.signal)
      .then((report) => {
        if (report && !controller.signal.aborted) setTimings(report);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [receipt, fixture, gap, checkingNow]);
  if (!machine) return null;
  const status = updateStatus(machine, checkingNow || checking);
  const recheck = (
    <>
      <Button
        label="recheck"
        hint="Check for updates and check which Revit windows are open."
        refusal={fixture ? SEED_REFUSAL : gap ? "Tools is disconnected." : null}
        busy={checkingNow}
        onPress={() => void recheckNow()}
      />
      {checkError ? <OutcomeLine kind="error" text="The update check failed." /> : null}
    </>
  );
  if (
    status.state === "idle" ||
    status.state === "checking" ||
    status.state === "failed" ||
    status.state === "result"
  ) {
    // Nothing waits on this person: up to date, unread, a check in flight, or a failure to read.
    const plan = machine.update.plan;
    return (
      <div className="flex flex-col gap-1" aria-label={`update ${status.state}`}>
        <span className="flex items-center gap-2">
          {status.state === "checking" ? (
            <OutcomeLine kind="busy" text="Checking for updates…" />
          ) : status.state === "failed" ? (
            // An apply's reason is the receipt's own line below; a check has no receipt to say it.
            status.during === "check" ? (
              <OutcomeLine kind="error" text="Update information is unavailable." />
            ) : null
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
        <AutomaticUpdates reading={reading} fixture={fixture} />
        <Receipt machine={machine} gap={gap} timings={timings} />
      </div>
    );
  }
  if (status.state === "applying")
    return (
      <div className="flex flex-col gap-1" aria-label={`update ${status.state}`}>
        <span className="flex items-center gap-2">
          <OutcomeLine kind="busy" text={status.label} />
          <span className="ml-auto">{recheck}</span>
        </span>
        <AutomaticUpdates reading={reading} fixture={fixture} />
        <Receipt machine={machine} gap={gap} timings={timings} />
      </div>
    );
  const plan = status.plan;
  const blockers = blockersOf(plan);
  const blockedByRevit = blockers.some(({ revit }) => revit !== null);
  const closing = plan.effects.close.length;
  const reopening = plan.effects.reopen.length;
  const unknown = plan.revits.filter((revit) => revit.unknown);
  return (
    <div className="flex flex-col gap-1" aria-label="update plan">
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
              <span className="font-strong">
                {revit.documents.find((document) => document.isModified)?.title ??
                  `Revit ${revit.year}`}
              </span>
            ) : null}
            {revit ? <span className="text-ink-2">Revit {revit.year}</span> : null}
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
        {blockedByRevit ? (
          "Resolve the Revit issue above before updating. Tools closes Revit and tries to reopen your documents."
        ) : (
          <>
            Closes {closing} Revit{closing === 1 ? "" : "s"} keeping their work, installs, then
            reopens {reopening} document{reopening === 1 ? "" : "s"}.
            {unknown.length
              ? ` Revit ${unknown.map((revit) => revit.year).join(", ")} is not answering yet; its documents are unknown and are kept if it answers.`
              : ""}
          </>
        )}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Button
          kind="commit"
          label={
            blockedByRevit
              ? "Update"
              : `close ${closing} Revit${closing === 1 ? "" : "s"} and update`
          }
          hint="Install this update."
          refusal={consent.refusal}
          busy={consent.pending}
          onPress={() => void consent.consent()}
        />
        {recheck}
      </span>
      {consent.refusal && blockers.length ? (
        <span data-tone="caution">Consent waits for the blocker above.</span>
      ) : null}
      <AutomaticUpdates reading={reading} fixture={fixture} />
      <Receipt machine={machine} gap={gap} timings={timings} />
    </div>
  );
}
