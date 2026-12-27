import { useMemo, useRef, useState, type ReactNode } from "react";
import { commandTarget } from "@pe/product-catalog/actions";
import { useCommand } from "#/work/use-command";
import { OpenOwnerContext, type OpenOutcome, type OpenOwner } from "./context";

const COMMANDS = {
  start: "instances.start",
  open: "instances.open",
  close: "instances.close",
  stop: "instances.stop",
  restart: "instances.restart",
  sync: "instances.save",
} as const;
const isVerb = (id: string): id is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, id);

export function OpenControls({ children }: { children: ReactNode }) {
  const { run } = useCommand();
  const [busy, setBusy] = useState<string | null>(null);
  const running = useRef(false);
  const owner = useMemo<OpenOwner>(
    () => ({
      busy: () => busy,
      control: (id, input) => ({
        async run(): Promise<OpenOutcome> {
          const refused = (label: string): OpenOutcome => ({ kind: "refused", label });
          if (input.refusal) return refused(input.refusal);
          if (!isVerb(id)) return refused(`${id} is not a machine control`);
          if (running.current) return refused("Another Revit command is still running");
          running.current = true;
          setBusy(id);
          try {
            const key = COMMANDS[id];
            const request = { ...input.request };
            const outcome = await run({ key }, commandTarget(key, request), request);
            if (outcome.kind === "done")
              return { kind: "ok", label: "Revit finished the request." };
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
            running.current = false;
            setBusy(null);
          }
        },
      }),
    }),
    [busy, run],
  );
  return <OpenOwnerContext value={owner}>{children}</OpenOwnerContext>;
}
