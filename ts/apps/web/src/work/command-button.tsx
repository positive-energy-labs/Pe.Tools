import type { ReactNode } from "react";
import {
  suggestionsLeftWaitingText,
  writePreviewSchema,
  type ExecutionTarget,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import { targetOutcome } from "@pe/ui/parameters";
import { Button, type CommandName, type Outcome } from "@pe/ui/write";
import { staleText } from "./use-work";
import { useCommand, type CommandOutcome, type CommandRef } from "./use-command";

export function said(o: CommandOutcome): Outcome {
  if (o.kind === "detached")
    return { kind: "advisory", text: "Outcome unknown. Check the receipt before writing again." };
  return targetOutcome(
    o.targets,
    o.kind === "failed" ? staleText(o.code, o.error) : undefined,
    o.suggestionsWaiting,
  );
}

interface PlannedWork {
  readonly key: WorkKey | null;
  readonly revision?: number;
}
export function ReviewedCommandButton(p: {
  readonly name: CommandName;
  readonly command: CommandRef;
  readonly label: string;
  readonly target: ExecutionTarget | null;
  readonly work: PlannedWork;
  readonly refusal?: string | null;
  readonly prepare?: () => Promise<Record<string, unknown>>;
  readonly present?: (preview: z.infer<typeof writePreviewSchema>) => {
    readonly sentence: string | null;
    readonly rows: readonly ReactNode[];
  };
  readonly onApplyStart?: () => void;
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
        if (planned.kind !== "done") return said(planned);
        const preview = writePreviewSchema.parse(planned.result);
        const shown = p.present?.(preview);
        const base = [preview.note, shown?.sentence ?? `Apply ${p.label}`]
          .filter(Boolean)
          .join(" ");
        const waiting = planned.suggestionsWaiting
          ? suggestionsLeftWaitingText(planned.suggestionsWaiting)
          : null;
        return {
          sentence: [base, waiting].filter(Boolean).join(" · "),
          rows: shown?.rows ?? [],
          apply: async () => {
            p.onApplyStart?.();
            const applied = await cmd.apply();
            p.onDone?.(applied);
            return said(applied);
          },
        };
      }}
    />
  );
}
