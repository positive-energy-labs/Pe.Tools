import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { commandTarget } from "@pe/product-catalog/actions";
import { sendOnce } from "#/work/use-command";
import { OpenOwnerContext, type OpenOutcome, type OpenOwner, type RevitNotice } from "./context";

export function OpenControls({ children }: { children: ReactNode }) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [revits, setRevits] = useState<OpenOwner["revits"]>({});
  const tell = useCallback(
    (launchId: string, notice: RevitNotice | null, now = launchId) =>
      setRevits(({ [launchId]: prior, ...rest }) => {
        const was = prior?.was ?? [];
        return { ...rest, [now]: { was: now === launchId ? was : [...was, launchId], notice } };
      }),
    [],
  );
  const running = useRef(new Set<string>());
  const owner = useMemo<OpenOwner>(
    () => ({
      busy,
      revits,
      tell,
      async run(slot, { key, input }, refusal): Promise<OpenOutcome> {
        const refused = (label: string): OpenOutcome => ({ kind: "refused", label });
        if (refusal) return refused(refusal);
        if (running.current.has(slot)) return refused("Another Revit command is still running");
        running.current.add(slot);
        setBusy(new Set(running.current));
        try {
          const outcome = await sendOnce(key, commandTarget(key, input), input);
          if (outcome.kind === "done")
            return { kind: "ok", label: "Revit finished the request.", result: outcome.result };
          if (outcome.kind === "failed" && !outcome.mayHaveRun) return refused(outcome.error);
          return {
            kind: "advisory",
            label:
              outcome.kind === "failed"
                ? `This may have run. ${outcome.error}`
                : "This window stopped waiting. The command's receipt is in History.",
          };
        } catch (error) {
          return refused(error instanceof Error ? error.message : String(error));
        } finally {
          running.current.delete(slot);
          setBusy(new Set(running.current));
        }
      },
    }),
    [busy, revits, tell],
  );
  return <OpenOwnerContext value={owner}>{children}</OpenOwnerContext>;
}
