import { useState } from "react";
import {
  settingsCandidate,
  workKey,
  type Author,
  type FileWorkDocument,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { JsonEditor, problemsOf } from "@pe/ui/editor";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Chip, OutcomeLine } from "@pe/ui/write";
import type { WorkDoor, WorkOutcome } from "./use-work";

/** A home file as its route last read it. `sha256` null: the home holds no such file yet. */
export interface SavedFile {
  readonly text: string;
  readonly sha256: string | null;
}

/** A file's Work as the editor reads it: the `{ basis, fields }` document and its write door. */
export type FileWork = Pick<WorkDoor, "key" | "apply"> & {
  readonly doc: FileWorkDocument | undefined;
};

/**
 * What a file's Work stages over its saved bytes: the candidate text an Apply would land, who
 * staged it, and the hash that Apply must expect. Edits keep the basis they were staged on, so a
 * file that moved since then is `drift`, never a silent rebase.
 */
export function fileStage(doc: FileWorkDocument | undefined, saved: SavedFile | null) {
  const fields = doc?.fields ?? {};
  const staged = Object.entries(fields).filter(([, cell]) => cell.edit);
  const base = doc?.basis?.rawContent ?? saved?.text ?? "";
  let text = base;
  let error: string | null = null;
  try {
    text = settingsCandidate(base, fields);
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  return {
    text,
    error,
    staged: staged.map(([pointer]) => pointer),
    authors: [
      ...new Set(staged.flatMap(([, cell]): Author[] => (cell.edit ? [cell.edit.by] : []))),
    ],
    drift: Boolean(doc?.basis && saved && doc.basis.sha256 !== saved.sha256),
    expectedSha256: doc?.basis?.sha256 ?? saved?.sha256 ?? null,
  };
}

/**
 * The one editor of a home file's JSON, over its file-scoped Work (`file:<home>/<path>`). Typing is
 * local until Stage puts the whole text in the Work as the root edit, where Pea and the Timeline
 * see it; Discard drops the typing, or with none, every staged edit. Landing the candidate on disk
 * is the route's band verb (`fileStage` gives it the text and the expected hash), and undo is the
 * route's Timeline.
 */
export function FileEditor(p: {
  readonly label: string;
  readonly work: FileWork;
  readonly saved: SavedFile | null;
  /** Why this view stages nothing: a recorded snapshot, or a home that was not found. */
  readonly refusal?: string | null;
  readonly onOutcome?: (outcome: WorkOutcome) => void;
}) {
  const address = p.work.key ? workKey(p.work.key) : "";
  const [typed, setTyped] = useState<{ address: string; text: string } | null>(null);
  const draft = typed?.address === address ? typed.text : null;
  const stage = fileStage(p.work.doc, p.saved);
  const closed = p.refusal ?? (p.work.doc ? null : "This file's Work is not open");
  const send = async (patches: RouteStatePatch[], label: string) => {
    const outcome = await p.work.apply(patches, { label });
    p.onOutcome?.(outcome);
    if (outcome.ok) setTyped(null);
  };
  const edit = (pointer: string, value: RouteStatePatch["value"]): RouteStatePatch => ({
    path: ["fields", pointer, "edit"],
    value,
  });

  return (
    <ArtifactFrame
      label={p.label}
      head={
        <>
          {stage.authors.map((by) => (
            <Chip key={by} tone={by === "pea" ? "pea" : undefined} hint={stage.staged.join(", ")}>
              {by === "pea" ? "Pea staged" : "you staged"}
            </Chip>
          ))}
          {draft !== null && <Chip dashed>typing</Chip>}
          <Button
            kind="quiet"
            label={`Stage ${p.label}`}
            refusal={
              closed ??
              (draft === null ? "No typing to stage" : (problemsOf(draft)[0]?.message ?? null))
            }
            onPress={() => void send([edit("", { value: draft })], `Edit ${p.label}`)}
          >
            Stage
          </Button>
          <Button
            kind="quiet"
            label={draft === null ? `Discard staged ${p.label}` : `Discard typing in ${p.label}`}
            refusal={
              draft !== null ? null : (closed ?? (stage.staged.length ? null : "Nothing staged"))
            }
            onPress={() =>
              draft === null
                ? void send(
                    stage.staged.map((pointer) => edit(pointer, null)),
                    `Discard staged ${p.label}`,
                  )
                : setTyped(null)
            }
          >
            Discard
          </Button>
        </>
      }
    >
      {stage.drift && (
        <OutcomeLine kind="refused" text="The file changed on disk after these edits were staged" />
      )}
      {stage.error && <OutcomeLine kind="error" text={stage.error} />}
      <JsonEditor
        value={draft ?? stage.text}
        onChange={(text) => setTyped(text === stage.text ? null : { address, text })}
        aria-label={p.label}
      />
    </ArtifactFrame>
  );
}
