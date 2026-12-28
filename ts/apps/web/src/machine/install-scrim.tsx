import { updateInProgress } from "@pe/host-contracts/agent";
import { Dialog, DialogContent, DialogTitle } from "@pe/ui/tactile";
import { Button, OutcomeLine } from "@pe/ui/write";
import { useEffect, useRef, useState } from "react";
import { probeSuccessor, type SuccessorProbe } from "#/host/install";
import { reloadSystemAddress } from "#/route/url";
import { disconnected, machineOf, updateAppReady, updateProgressWords } from "./model";
import { useMachine } from "./use-machine";

const SUCCESSOR_POLL_MS = 2_000;
const SUCCESSOR_WAIT_MS = 15 * 60_000;
const RECOVERY_WORDS =
  "To find Pe.Tools at its current address, open Pe.Tools Tray from the Start menu.";

export function InstallScrim() {
  const reading = useMachine();
  const machine = machineOf(reading);
  const phase = machine?.update.phase ?? null;
  const targetVersion = machine?.update.check?.targetSemVer ?? null;
  const active = updateInProgress(phase);
  const [hostDown, setHostDown] = useState(false);
  const gone = active && (disconnected(reading) || hostDown);
  const [expired, setExpired] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const blocked = active && !dismissed;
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
  }, [gone, phase]);

  useEffect(() => {
    if (version === null || processId === null) return;
    const initial = (firstHost.current ??= { version, pid: processId });
    if (active) updateProcess.current ??= processId;
    if (
      initial.version !== version ||
      (updateProcess.current !== null && updateProcess.current !== processId)
    )
      reloadSystemAddress();
  }, [active, version, processId]);

  const isDisconnected = disconnected(reading);
  useEffect(() => {
    if (!active) return setHostDown(false);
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
  }, [active, isDisconnected, version, processId]);

  const bannerText =
    gone && dismissed && expired
      ? RECOVERY_WORDS
      : active && reading.state === "ready" && updateAppReady(phase)
        ? updateProgressWords(phase, targetVersion)
        : null;
  if (bannerText)
    return (
      <aside
        popover="manual"
        ref={(el) => void (el?.matches(":popover-open") || el?.showPopover())}
        className="pointer-events-none inset-x-3 top-auto bottom-3 w-auto flex-col items-center gap-2 open:flex"
        style={{ background: "none" }}
      >
        <p role="status" data-ground="artifact" className="px-3 py-2">
          {bannerText}
        </p>
      </aside>
    );

  return (
    <Dialog open={blocked} dismissible={false}>
      <DialogContent className="grid gap-gutter">
        <DialogTitle>{targetVersion ? `Updating to ${targetVersion}` : "Updating"}</DialogTitle>
        <div role="status" className="flex flex-col gap-2">
          {gone ? (
            <>
              <p>
                This window lost its connection. The update may still be running. We will keep
                checking.
              </p>
              {expired ? <p>{RECOVERY_WORDS}</p> : null}
            </>
          ) : active ? (
            <OutcomeLine kind="busy" text={updateProgressWords(phase, targetVersion)} />
          ) : null}
          {gone ? <Button label="Dismiss" kind="quiet" onPress={() => setDismissed(true)} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
