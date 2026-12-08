import { reloadSystemAddress } from "#/route/address-transport";
import { useEffect, useRef, useState } from "react";
import {
  updateAppReady,
  updateInProgress,
  type Machine,
  type Reading,
  type UpdateResult,
} from "@pe/agent-contracts";

import { Button } from "@pe/kit/lang/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@pe/kit/lang/dialog";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { probeSuccessor, respondToUpdate, type SuccessorProbe } from "#/host/install";

import { disconnected, machineOf, updateProgressWords } from "./model";
import { useAction } from "#/actions/use-action";
import { useMachine } from "./use-machine";
import { UpdateResultLine } from "./update";

const SUCCESSOR_POLL_MS = 2_000;
const SUCCESSOR_WAIT_MS = 15 * 60_000;
const recoveryWords =
  "To find Pe.Tools at its current address, open Pe.Tools Tray from the Start menu.";

function InstallGate({
  reading,
  fixture,
  probe = probeSuccessor,
  reload = reloadSystemAddress,
}: {
  reading: Reading<Machine>;
  fixture: boolean;
  probe?: typeof probeSuccessor;
  reload?: () => void;
}) {
  const machine = fixture ? null : machineOf(reading);
  const lifecycle = machine?.update.lifecycle;
  const state = lifecycle && updateInProgress(lifecycle) ? lifecycle : null;
  const requestId = state?.requestId;
  const gone = state !== null && disconnected(reading);
  const [expired, setExpired] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const dismiss = useAction<string, void>((id) => respondToUpdate(id, "dismiss"));
  const dialog = state && "dialog" in state ? state.dialog : null;
  const mayDismiss = dialog === "dismissible";
  const blocked = state !== null && (gone ? !dismissed : dialog !== "dismissed");
  useEffect(() => {
    setExpired(false);
    setDismissed(false);
    if (!gone) return;
    const timer = setTimeout(() => setExpired(true), SUCCESSOR_WAIT_MS);
    return () => clearTimeout(timer);
  }, [gone, requestId]);
  const version = machine?.host?.version ?? null;
  const processId = machine?.host?.process.pid ?? null;
  const firstHost = useRef<{ version: string; pid: number } | null>(null);
  const updateProcess = useRef<number | null>(null);
  useEffect(() => {
    if (version === null || processId === null) return;
    const initial = (firstHost.current ??= { version, pid: processId });
    if (state) updateProcess.current ??= processId;
    if (
      initial.version !== version ||
      (updateProcess.current !== null && updateProcess.current !== processId)
    )
      reload();
  }, [state, version, processId, reload]);
  useEffect(() => {
    if (!gone) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const answer = await probe(version, processId).catch((): SuccessorProbe => "down");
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
  }, [gone, version, processId]);
  if (gone && dismissed && expired)
    return (
      <aside
        role="status"
        className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex justify-center"
      >
        <p data-surface="artifact" className="hairline-x hairline-y px-3 py-2">
          {recoveryWords}
        </p>
      </aside>
    );
  const results = machine?.update.previousResults ?? [];
  const currentResult =
    lifecycle?.state === "result" && machine?.update.showUpdateResult ? lifecycle : null;
  const notices =
    reading.state === "ready"
      ? [...(currentResult ? [{ result: currentResult, abandoned: false }] : []), ...results].map(
          (notice) => <ResultBanner key={notice.result.requestId} {...notice} />,
        )
      : [];
  const ready = state && reading.state === "ready" && updateAppReady(state);
  if (ready || (!blocked && notices.length))
    return (
      <aside className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex flex-col items-center gap-2">
        {notices}
        {ready ? (
          <p role="status" data-surface="artifact" className="hairline-x hairline-y px-3 py-2">
            {updateProgressWords(state)}
          </p>
        ) : null}
      </aside>
    );
  return (
    <Dialog open={blocked} onOpenChange={() => {}} disablePointerDismissal>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{state?.version ? `Updating to ${state.version}` : "Updating"}</DialogTitle>
        </DialogHeader>
        <div role="status" className="flex flex-col gap-2">
          {gone ? (
            <>
              <p>
                This window lost its connection. The update may still be running. We will keep
                checking.
              </p>
              {expired ? <p>{recoveryWords}</p> : null}
            </>
          ) : state ? (
            <OutcomeLine kind="busy" label={updateProgressWords(state)} />
          ) : null}
          {dismiss.error && !gone ? (
            <OutcomeLine kind="error" label={dismiss.error.message} />
          ) : null}
          {notices}
          {gone || mayDismiss ? (
            <Button
              label="Dismiss"
              kind="quiet"
              busy={dismiss.isPending}
              onClick={() => {
                if (gone) setDismissed(true);
                else if (requestId) dismiss.mutate(requestId);
              }}
            >
              Dismiss
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ResultBanner({ result, abandoned }: { result: UpdateResult; abandoned: boolean }) {
  useEffect(() => {
    let frame: number | undefined;
    const confirm = () => {
      if (document.visibilityState !== "visible" || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          if (document.visibilityState === "visible")
            void respondToUpdate(result.requestId, "shown").catch(() => {});
        });
      });
    };
    confirm();
    document.addEventListener("visibilitychange", confirm);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", confirm);
    };
  }, [result.requestId]);
  return (
    <div data-surface="artifact" className="hairline-x hairline-y px-3 py-2">
      {abandoned ? (
        <p>Result of the abandoned update{result.version ? ` to ${result.version}` : ""}.</p>
      ) : null}
      <UpdateResultLine outcome={result.outcome} version={result.version} />
    </div>
  );
}

/** Mounted once at the app root, over every page including the tray. */
export function InstallScrim() {
  const { reading, fixture } = useMachine();
  return <InstallGate reading={reading} fixture={fixture} />;
}
