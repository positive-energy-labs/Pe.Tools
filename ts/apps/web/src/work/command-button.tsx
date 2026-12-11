import type { ReactNode } from "react";
import { writePreviewSchema, type ExecutionTarget, type WorkKey } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { Button, type CommandName, type Outcome } from "@pe/ui/write";
import { useCommand, type CommandOutcome, type CommandRef } from "./use-command";

/**
 * The host's answer as write's one line. A held act (ADR 0038, ADR 0052) is a refusal carrying the
 * host's own sentence; a detached tab draws no line (COHESION defaults, write).
 */
export const said = (o: CommandOutcome): Outcome | null =>
  o.kind === "done"
    ? { kind: "ok", text: "written" }
    : o.kind === "held"
      ? { kind: "refused", text: o.notice }
      : o.kind === "failed"
        ? { kind: "error", text: o.error }
        : null;

/**
 * A reviewed host command as write's named `Button` with a `plan`: press plans it (after an optional
 * `prepare` stages its intent), the plan shows `{ sentence, rows }`, Apply sends exactly the input
 * that was reviewed (`useCommand` seals it) and its outcome lands in the button's slot. Every Work
 * command names its Work (`{ work: { key, revision } }`); a `prepare` that stages answers the
 * revision it wrote, since this render's revision is already behind it.
 */
export function ReviewedCommandButton(p: {
  readonly name: CommandName;
  readonly command: CommandRef;
  readonly label: string;
  readonly target: ExecutionTarget | null;
  readonly work: { readonly key: WorkKey | null; readonly revision?: number };
  readonly refusal?: string | null;
  readonly prepare?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly present?: (preview: z.infer<typeof writePreviewSchema>) => {
    readonly sentence: string | null;
    readonly rows: readonly ReactNode[];
  };
  readonly onDone?: (outcome: CommandOutcome) => void;
}) {
  const cmd = useCommand();
  return (
    <Button
      name={p.name}
      label={p.label}
      refusal={
        p.refusal ??
        (!p.target || !p.work.key
          ? "Choose a document first"
          : p.work.revision === undefined
            ? "Reading Work…"
            : null)
      }
      plan={async () => {
        if (!p.work.key) return { kind: "advisory", text: "Choose a document first" };
        const work = { key: p.work.key, revision: p.work.revision };
        const planned = await cmd.plan(p.command, p.target!, { work, ...(await p.prepare?.()) });
        if (planned.kind !== "done")
          return said(planned) ?? { kind: "advisory", text: "This tab stopped waiting" };
        const shown = p.present?.(writePreviewSchema.parse(planned.result));
        return {
          sentence: shown?.sentence ?? `Apply ${p.label}`,
          rows: shown?.rows ?? [],
          apply: async () => {
            const applied = await cmd.apply();
            p.onDone?.(applied);
            return said(applied);
          },
        };
      }}
    />
  );
}
