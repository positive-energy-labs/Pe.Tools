import { useState } from "react";
import { instancesActions, type MachineSession } from "@pe/agent-contracts";
import type { OutcomeKind } from "@pe/kit/lang/outcome";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";
import { outcomeOf, useOpenOwner } from "#/machine/context";
import { machineOf } from "#/machine/model";
import { modelRows, type Recents } from "#/machine/open-model";
import { selectionOf } from "#/machine/session";
import { useMachine } from "#/machine/use-machine";
import { useShellLine } from "#/shell/line-scope";

export function useDeskReadings() {
  const machine = machineOf(useMachine().reading);
  const { reading } = useEnvironmentReading<Recents>({ kind: "sdk", read: "recents" });
  const sessions = machine?.revit.sessions ?? [];
  const recents = modelRows(sessions, previousOf(reading)?.result?.recents ?? []).filter(
    (row) => row.openIn === null,
  );
  const { revits } = useShellLine();
  const idle = (machine?.revit.years ?? []).filter(
    (year) =>
      !revits.some((revit) => revit.year === String(year)) &&
      !sessions.some((session) => session.row.year === year),
  );
  return { recents, sessions, idle };
}

export const recentRefusal = (recent: { cloud: boolean }) =>
  recent.cloud
    ? "Reopen this cloud document in Revit. Recent files lack its cloud identity."
    : undefined;

export function useRevitLaunch(sessions: readonly MachineSession[]) {
  const owner = useOpenOwner();
  const [outcome, say] = useState<{ kind: OutcomeKind; label: string } | null>(null);
  const run = (kind: "open" | "start", year: number | null, source?: string) => {
    const matches = sessions.filter((session) => year === null || session.row.year === year);
    const into = kind === "open" && matches.length === 1 ? matches[0] : null;
    if (kind === "open" && (matches.length > 1 || (!into && year === null))) {
      say({ kind: "refused", label: "Choose a Revit session to open this document." });
      return;
    }
    const start = { year: String(year), owner: "you", addins: "on" };
    const request =
      kind === "open"
        ? instancesActions["instances.open"].input.parse({
            source,
            into: into ? { session: selectionOf(into.row) } : { start },
          })
        : start;
    say({ kind: "busy", label: kind === "open" ? "Opening document…" : `Starting Revit ${year}…` });
    void owner
      .control(kind, { request, refusal: null })
      .run()
      .then((result) => say(outcomeOf(result)))
      .catch((error: unknown) => say({ kind: "error", label: String(error) }));
  };
  return { run, outcome, say };
}
