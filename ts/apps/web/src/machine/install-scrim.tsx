import { updateAppReady, updateInProgress, type UpdateResult } from "@pe/host-contracts/agent";
import { Dialog, DialogContent, DialogTitle } from "@pe/ui/tactile";
import { Button, OutcomeLine } from "@pe/ui/write";
import { useEffect, useRef, useState } from "react";
import { probeSuccessor, respondToUpdate, type SuccessorProbe } from "#/host/install";
import { reloadSystemAddress } from "#/route/url";
import { disconnected, machineOf, updateProgressWords } from "./model";
import { UpdateResultLine } from "./update";
import { useMachine } from "./use-machine";

const SUCCESSOR_POLL_MS = 2_000;
const SUCCESSOR_WAIT_MS = 15 * 60_000;
const RECOVERY_WORDS =
  "To find Pe.Tools at its current address, open Pe.Tools Tray from the Start menu.";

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
    <div data-ground="artifact" className="px-3 py-2">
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
  const machine = fixture ? null : machineOf(reading);
  const lifecycle = machine?.update.lifecycle;
  const state = lifecycle && updateInProgress(lifecycle) ? lifecycle : null;
  const requestId = state?.requestId;
  const [hostDown, setHostDown] = useState(false);
  const gone = state !== null && (disconnected(reading) || hostDown);
  const [expired, setExpired] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);
  const dialog = state && "dialog" in state ? state.dialog : null;
  const blocked = state !== null && (gone ? !dismissed : dialog !== "dismissed");
  const version = machine?.host?.version ?? null;
  const processId = machine?.host?.process.pid ?? null;
  const firstHost = useRef<{ version: string; pid: number } | null>(null);
  const updateProcess = useRef<number | null>(null);

  useEffect(() => {
    setExpired(false);
    setDismissed(false);
    if (!gone) return;
    const timer = setTimeout(() => setExpired(true), SUCCESSOR_WAIT_MS);
    return () => clearTimeout(timer);
  }, [gone, requestId]);

  useEffect(() => {
    if (version === null || processId === null) return;
    const initial = (firstHost.current ??= { version, pid: processId });
    if (state) updateProcess.current ??= processId;
    if (
      initial.version !== version ||
      (updateProcess.current !== null && updateProcess.current !== processId)
    )
      reloadSystemAddress();
  }, [state, version, processId]);

  const isDisconnected = disconnected(reading);
  useEffect(() => {
    if (!state) return setHostDown(false);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const answer = await probeSuccessor(version, processId).catch((): SuccessorProbe => "down");
      if (!live) return;
      if (answer === "successor") return reloadSystemAddress();
      setHostDown(answer === "down");
      timer = setTimeout(() => void tick(), SUCCESSOR_POLL_MS);
    };
    if (isDisconnected) void tick();
    else timer = setTimeout(() => void tick(), SUCCESSOR_POLL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [Boolean(state), isDisconnected, version, processId]);

  const currentResult =
    lifecycle?.state === "result" && machine?.update.showUpdateResult ? lifecycle : null;
  const notices =
    reading.state === "ready"
      ? [
          ...(currentResult ? [{ result: currentResult, abandoned: false }] : []),
          ...(machine?.update.previousResults ?? []),
        ].map((notice) => <ResultBanner key={notice.result.requestId} {...notice} />)
      : [];
  const bannerText =
    gone && dismissed && expired
      ? RECOVERY_WORDS
      : state && reading.state === "ready" && updateAppReady(state)
        ? updateProgressWords(state)
        : null;
  if (bannerText || (!blocked && notices.length))
    return (
      <aside
        popover="manual"
        ref={(el) => void (el?.matches(":popover-open") || el?.showPopover())}
        className="pointer-events-none inset-x-3 top-auto bottom-3 w-auto flex-col items-center gap-2 open:flex"
        style={{ background: "none" }}
      >
        {notices}
        {bannerText ? (
          <p role="status" data-ground="artifact" className="px-3 py-2">
            {bannerText}
          </p>
        ) : null}
      </aside>
    );

  const onDismiss = () => {
    if (gone) return setDismissed(true);
    if (!requestId || dismissing) return;
    setDismissing(true);
    setDismissError(null);
    void respondToUpdate(requestId, "dismiss")
      .catch((err) => setDismissError(err instanceof Error ? err.message : String(err)))
      .finally(() => setDismissing(false));
  };

  return (
    <Dialog open={blocked} dismissible={false}>
      <DialogContent className="grid gap-gutter">
        <DialogTitle>{state?.version ? `Updating to ${state.version}` : "Updating"}</DialogTitle>
        <div role="status" className="flex flex-col gap-2">
          {gone ? (
            <>
              <p>
                This window lost its connection. The update may still be running. We will keep
                checking.
              </p>
              {expired ? <p>{RECOVERY_WORDS}</p> : null}
            </>
          ) : state ? (
            <OutcomeLine kind="busy" text={updateProgressWords(state)} />
          ) : null}
          {dismissError && !gone ? <OutcomeLine kind="error" text={dismissError} /> : null}
          {notices}
          {gone || dialog === "dismissible" ? (
            <Button label="Dismiss" kind="quiet" busy={dismissing} onPress={onDismiss} />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
