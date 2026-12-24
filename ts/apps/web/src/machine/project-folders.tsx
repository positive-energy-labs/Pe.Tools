import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";
import { decisionFoldersSchema } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { Button, Input, OutcomeLine } from "@pe/ui/write";
import { RecordedDecisions } from "#/work/recorded-decisions";
import { useCommand } from "#/work/use-command";

const HOST = { kind: "host" } as const;

export function ProjectFolders({ refusal }: { refusal: string | null }) {
  const { run } = useCommand();
  const [folders, setFolders] = useState<z.output<typeof decisionFoldersSchema>>();
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ask = useCallback(
    async (input: { open?: string; forget?: string }) => {
      const outcome = await run(handle("decisions.folders"), HOST, input);
      if (outcome.kind === "done") {
        setFolders(decisionFoldersSchema.parse(outcome.result));
        setPath("");
      }
      setError(outcome.kind === "failed" ? outcome.error : null);
    },
    [run],
  );
  useEffect(() => {
    if (!refusal) void ask({});
  }, [refusal, ask]);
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
          onPress={() => void ask({ open: path.trim() })}
        />
      </div>
      {error && <OutcomeLine kind="error" text="The folder was not changed." detail={error} />}
      {folders?.map(({ folder, sets }) => (
        <div key={folder} className="flex flex-col gap-1" data-project-folder={folder}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{folder}</span>
            <Button
              label="forget"
              hint="Take it off this list; no decision is deleted"
              refusal={refusal}
              onPress={() => void ask({ forget: folder })}
            />
          </div>
          {sets === null && (
            <p role="status" data-tone="caution">
              This folder cannot be reached now, so what was decided is not known.
            </p>
          )}
          {sets?.length === 0 && (
            <p className="text-ink-2">No model has recorded a decision in this folder yet.</p>
          )}
          {sets?.map((set) => (
            <RecordedDecisions key={set} target={HOST} folder={folder} set={set} />
          ))}
        </div>
      ))}
    </section>
  );
}
