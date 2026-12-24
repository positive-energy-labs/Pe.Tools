import { useEffect, useRef, type ReactNode } from "react";
import { writePreviewSchema, type ExecutionTarget, type WorkKey } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { Button, type CommandName, type Outcome } from "@pe/ui/write";
import { useCommand, type CommandOutcome, type CommandRef } from "./use-command";

export const said = (o: CommandOutcome): Outcome | null =>
  o.kind === "done"
    ? { kind: "ok", text: "written" }
    : o.kind === "failed"
      ? { kind: "error", text: o.error }
      : null;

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
  readonly prepare?: () => Promise<{ readonly work?: PlannedWork }>;
  readonly present?: (preview: z.infer<typeof writePreviewSchema>) => {
    readonly sentence: string | null;
    readonly rows: readonly ReactNode[];
  };
  readonly onDone?: (outcome: CommandOutcome) => void;
}) {
  const cmd = useCommand();
  const latest = useRef(p.work.revision);
  useEffect(() => void (latest.current = p.work.revision), [p.work.revision]);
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
        const input: { work: PlannedWork } = { work, ...(await p.prepare?.()) };
        const planned = await cmd.plan(p.command, p.target!, input);
        if (planned.kind !== "done")
          return said(planned) ?? { kind: "advisory", text: "This tab stopped waiting" };
        const preview = writePreviewSchema.parse(planned.result);
        const shown = p.present?.(preview);
        return {
          sentence: [preview.note, shown?.sentence ?? `Apply ${p.label}`].filter(Boolean).join(" "),
          rows: shown?.rows ?? [],
          stale: () => latest.current !== input.work.revision,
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
