import { useMemo, useRef, useState, type ReactNode } from "react";
import { commandTarget } from "@pe/product-catalog/actions";
import { useCommand } from "#/work/use-command";
import { OpenOwnerContext, type OpenOutcome, type OpenOwner } from "./context";

/** The desk's Revit lifecycle and document verbs, each a host command. */
const COMMANDS = {
  start: "instances.start",
  open: "instances.open",
  close: "instances.close",
  stop: "instances.stop",
  restart: "instances.restart",
} as const;
const isVerb = (id: string): id is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, id);

/**
 * The machine controls as plain commands (ADR 0067, Contract 3): one command at a time, sent
 * through `useCommand` to the target the command itself names. No route is mounted for them.
 */
export function OpenControls({ children }: { children: ReactNode }) {
  const { run } = useCommand();
  const [busy, setBusy] = useState<string | null>(null);
  const running = useRef(false);
  const owner = useMemo<OpenOwner>(
    () => ({
      busy: () => busy,
      control: (id, input) => ({
        async run(): Promise<OpenOutcome> {
          const refused = (message: string) => ({ state: "refused", refusal: { message } });
          if (input.refusal) return refused(input.refusal);
          if (!isVerb(id)) return refused(`${id} is not a machine control`);
          if (running.current) return refused("Another Revit command is still running");
          running.current = true;
          setBusy(id);
          try {
            const key = COMMANDS[id];
            const request = { ...input.request };
            const outcome = await run({ key }, commandTarget(key, request), request);
            if (outcome.kind === "done") return { state: "done", outcome: { state: "succeeded" } };
            if (outcome.kind === "failed") return refused(outcome.error);
            if (outcome.kind === "held") return refused(outcome.notice);
            return refused("This window stopped waiting. The command's receipt is in History.");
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
