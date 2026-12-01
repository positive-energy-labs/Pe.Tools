/**
 * The install scrim: while an update installs, the whole app is dimmed and inert, with the current
 * leg said over it, so nobody wonders whether the page can be used. It is a modal Dialog nobody can
 * dismiss, driven by the Machine stream. Its last observation stays visible during a restart.
 *
 * The successor host is a different build. This page's JS names the old runtime service and the new
 * host refuses it, so re-subscribing can never recover: once the host is gone the page polls
 * (`probeSuccessor`) and does a full reload when a different build answers. The wait is bounded; past
 * the bound the scrim says so and offers Reload and Dismiss instead of trapping the page.
 */
import { useEffect, useState } from "react";
import {
  updateInProgress,
  type Machine,
  type Reading,
  type UpdateLifecycle,
} from "@pe/agent-contracts";

import { Button } from "@pe/kit/lang/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@pe/kit/lang/dialog";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { probeSuccessor, type SuccessorProbe } from "#/host/install";

import { disconnected, machineOf, updateProgressWords } from "./model";
import { useMachine } from "./use-machine";

export const SUCCESSOR_POLL_MS = 2_000;
/** MSI, then the relaunch: past this the successor is not coming by itself. */
export const SUCCESSOR_WAIT_MS = 10 * 60_000;

export function InstallGate({
  reading,
  fixture,
  probe = probeSuccessor,
  reload = () => location.reload(),
}: {
  reading: Reading<Machine>;
  fixture: boolean;
  probe?: (version: string | null) => Promise<SuccessorProbe>;
  reload?: () => void;
}) {
  const machine = fixture ? null : machineOf(reading);
  const lifecycle = machine?.update.lifecycle;
  const state = lifecycle && updateInProgress(lifecycle) ? lifecycle : null;
  const requestId = state?.requestId;
  const gone = state !== null && disconnected(reading);
  const [expired, setExpired] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    setExpired(false);
    setDismissed(false);
    if (!gone) return;
    const timer = setTimeout(() => setExpired(true), SUCCESSOR_WAIT_MS);
    return () => clearTimeout(timer);
  }, [gone, requestId]);
  const version = machine?.host?.version ?? null;
  useEffect(() => {
    if (!gone) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const answer = await probe(version).catch((): SuccessorProbe => "down");
      if (!live) return;
      if (answer === "successor") reload();
      else timer = setTimeout(() => void tick(), SUCCESSOR_POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // probe and reload are call-site constants; a new identity must not restart the wait.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, version]);
  if (lifecycle?.state === "done" || lifecycle?.state === "failed")
    return <UpdateResult key={lifecycle.requestId} update={lifecycle} />;
  return (
    <Dialog open={state !== null && !dismissed} onOpenChange={() => {}} disablePointerDismissal>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{state?.version ? `Updating to ${state.version}` : "Updating"}</DialogTitle>
        </DialogHeader>
        <div role="status" className="flex flex-col gap-2">
          {expired ? (
            <OutcomeLine
              kind="error"
              label="Tools hasn’t reconnected after 10 minutes. The update result is unknown."
            />
          ) : (
            <OutcomeLine
              kind="busy"
              label={
                gone
                  ? "Waiting for Tools to restart"
                  : state
                    ? updateProgressWords(state, machine?.update.receipt ?? null)
                    : ""
              }
            />
          )}
          <span className="text-ink-2">
            {expired
              ? "Reload to look again, or dismiss this and check Settings."
              : "Nothing on this page can be used until the update finishes. It reloads by itself."}
          </span>
          {expired ? (
            <span className="flex items-center gap-2">
              <Button label="reload" onClick={reload}>
                reload
              </Button>
              <Button kind="quiet" label="dismiss" onClick={() => setDismissed(true)}>
                dismiss
              </Button>
            </span>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function UpdateResult({
  update,
}: {
  update: Extract<UpdateLifecycle, { state: "done" | "failed" }>;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const remaining = Date.parse(update.finishedAtUtc) + 120_000 - Date.now();
    if (remaining <= 0) return;
    setVisible(true);
    const timer = setTimeout(() => setVisible(false), Math.min(remaining, 120_000));
    return () => clearTimeout(timer);
  }, [update.finishedAtUtc]);
  if (!visible) return null;
  return (
    <aside className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex justify-center">
      <div data-surface="artifact" className="hairline-x hairline-y px-3 py-2">
        {update.state === "done" ? (
          <OutcomeLine
            kind="receipt"
            label={update.version ? `Updated to ${update.version}` : "Update installed"}
          />
        ) : (
          <>
            <OutcomeLine
              kind="error"
              label={update.version ? `Update to ${update.version} failed` : "Update failed"}
            />
            <p className="text-ink-2">{update.reason}</p>
          </>
        )}
      </div>
    </aside>
  );
}

/** Mounted once at the app root, over every page including the tray. */
export function InstallScrim() {
  const { reading, fixture } = useMachine();
  return <InstallGate reading={reading} fixture={fixture} />;
}
