import type { FinalUpdateOutcome, Machine, Reading } from "@pe/host-contracts/agent";
import { useBusy } from "@pe/ui/pane";
import { Button, OutcomeLine, Switch } from "@pe/ui/write";
import { useEffect, useRef, useState } from "react";
import { refreshResource } from "#/host/environment-state";
import {
  recheckUpdate,
  respondToUpdate,
  resumeAutomaticUpdate,
  setAutomaticUpdates,
} from "#/host/install";
import { disconnected, hhmm, machineOf } from "./model";
import { updateStatus } from "./update-state";
import { useUpdateConsent } from "./use-machine";

const mb = (bytes: number) => `${Math.round(bytes / 1_048_576)} MB`;
function useRefreshMachine(reading: Reading<Machine>) {
  const settle = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (reading.state !== "loading") {
      settle.current?.();
      settle.current = null;
    }
  }, [reading]);
  useEffect(
    () => () => {
      settle.current?.();
      settle.current = null;
    },
    [],
  );
  return () => {
    const done = new Promise<void>((resolve) => {
      settle.current?.();
      settle.current = resolve;
    });
    refreshResource({ kind: "machine" });
    return done;
  };
}

function useUpdateOp() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useBusy(busy, "saving…");
  const wrap = async (work: () => Promise<void>, after?: () => unknown) => {
    setBusy(true);
    try {
      await work();
    } finally {
      try {
        await after?.();
      } finally {
        setBusy(false);
      }
    }
  };
  const run = (work: () => Promise<void>, after?: () => unknown) => {
    if (busy) return;
    setError(null);
    void wrap(work, after).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  };
  return { busy, error, run, wrap };
}

export function AutomaticUpdates({ reading }: { reading: Reading<Machine> }) {
  const machine = machineOf(reading);
  const op = useUpdateOp();
  const refreshMachine = useRefreshMachine(reading);
  if (!machine) return null;
  const { pausedVersion } = machine.update;
  const off = disconnected(reading) ? "Tools is disconnected." : null;
  return (
    <>
      <Switch
        row
        label="Update automatically"
        says="Installs a new version once no Revit has been open for two minutes and Pea is idle"
        checked={machine.update.automatic}
        act={(enabled) => op.wrap(() => setAutomaticUpdates(enabled), refreshMachine)}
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
  outcome: FinalUpdateOutcome;
  version: string | null;
}) {
  if (outcome.status === "failed" || outcome.status === "refused")
    return <OutcomeLine kind="error" text={outcome.evidence.reason} />;
  return (
    <div role="status">
      <OutcomeLine
        kind={outcome.status === "ok" ? "ok" : "advisory"}
        text={
          version ? `Updated to ${version}. Pe.Tools restarted.` : "Pe.Tools updated and restarted."
        }
      />
      {outcome.evidence.reason ? <p>{outcome.evidence.reason}</p> : null}
    </div>
  );
}

export function UpdateGroup({
  reading,
  checking = false,
}: {
  reading: Reading<Machine>;
  checking?: boolean;
}) {
  const machine = machineOf(reading);
  const gap = disconnected(reading);
  const consent = useUpdateConsent(reading);
  const check = useUpdateOp();
  const abandon = useUpdateOp();
  const refreshMachine = useRefreshMachine(reading);
  if (!machine) return null;
  const { lifecycle, applyRefusal } = machine.update;
  const status = updateStatus(machine, check.busy || checking);
  const recheck = (
    <>
      <Button
        label="recheck"
        hint="Check for updates and whether the installer can run."
        refusal={gap ? "Tools is disconnected." : null}
        busy={check.busy}
        onPress={() => check.run(recheckUpdate, refreshMachine)}
      />
      {check.error ? <OutcomeLine kind="error" text="The update check failed." /> : null}
    </>
  );

  const isPlan = status.state === "available" || status.state === "ready";
  let body;
  if (isPlan) {
    const { plan } = status;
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
        {status.state === "available" ? (
          <OutcomeLine kind="advisory" text={status.refusal} />
        ) : (
          <span className="text-ink-2">
            Pe.Tools will close to install the update and restart automatically.
          </span>
        )}
        <span className="flex flex-wrap items-center gap-2">
          <Button
            kind="commit"
            label="Update"
            hint="Install this update."
            refusal={consent.refusal}
            busy={consent.pending}
            onPress={() => void consent.consent()}
          />
          {recheck}
        </span>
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
      <AutomaticUpdates reading={reading} />
      <div className="flex flex-col gap-1 pt-1" aria-label="Update progress">
        {gap ? (
          <p>This window lost its connection. The update may still be running.</p>
        ) : (
          <>
            {lifecycle.state === "unavailable" ? <p>{lifecycle.reason}</p> : null}
            {lifecycle.state === "result" ? (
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
      </div>
    </div>
  );
}
