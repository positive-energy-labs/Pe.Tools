import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { decisionFoldersSchema, type DecisionSetId } from "@pe/host-contracts/agent";
import { Button, Input, OutcomeLine } from "@pe/ui/write";
import { onDecisionsMoved, RecordedDecisions } from "#/work/recorded-decisions";
import { sendOnce } from "#/work/use-command";

const HOST = { kind: "host" } as const;

export function ProjectFolders({ refusal }: { refusal: string | null }) {
  const [folders, setFolders] = useState<z.output<typeof decisionFoldersSchema>>();
  const known = useRef<Record<string, readonly DecisionSetId[]>>({});
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const ask = (input: { open?: string; forget?: string }) => {
    queue.current = queue.current.then(async () => {
      const outcome = await sendOnce("decisions.folders", HOST, input);
      if (outcome.kind !== "done")
        return setError(outcome.kind === "failed" ? outcome.error : "It is still running.");
      const next = decisionFoldersSchema.parse(outcome.result);
      for (const { folder, sets } of next) if (sets) known.current[folder] = sets;
      setFolders(next);
      setPath((typed) => (typed.trim() === input.open ? "" : typed));
      setError(null);
    });
  };
  useEffect(() => {
    if (refusal) return;
    ask({});
    return onDecisionsMoved(() => ask({}));
  }, [refusal]);
  return (
    <section className="flex flex-col gap-2" aria-label="Project folders">
      <span className="font-strong">Project folders</span>
      <p className="text-ink-2">
        Open one to see what the team decided without opening the model in Revit.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Project folder"
          className="font-mono"
          placeholder="Projects\Hospital"
          value={path}
          onChange={(event) => setPath(event.target.value)}
        />
        <Button
          label="open folder"
          refusal={refusal ?? (path.trim() ? null : "Type a project folder first.")}
          onPress={() => ask({ open: path.trim() })}
        />
      </div>
      {error && (
        <OutcomeLine kind="error" text="The folder list could not be updated." detail={error} />
      )}
      {folders?.map(({ folder, sets }) => (
        <div key={folder} className="flex flex-col gap-1" data-project-folder={folder}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{folder}</span>
            <Button
              label="forget"
              hint="Take it off this list; no decision is deleted"
              refusal={refusal}
              onPress={() => ask({ forget: folder })}
            />
          </div>
          {sets?.length === 0 && (
            <p className="text-ink-2">No model has recorded a decision in this folder yet.</p>
          )}
          {(sets ?? known.current[folder])?.map((set) => (
            <RecordedDecisions key={set} target={HOST} folder={folder} set={set} />
          ))}
          {sets === null && (
            <p role="status" data-tone="caution">
              {known.current[folder]?.length
                ? "This folder cannot be reached now, so this may be out of date."
                : "This folder cannot be reached now, so what was decided is not known."}
            </p>
          )}
        </div>
      ))}
    </section>
  );
}
