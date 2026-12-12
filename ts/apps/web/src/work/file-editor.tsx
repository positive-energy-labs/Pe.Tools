import { useEffect, useState } from "react";
import type { z } from "zod";
import {
  settingsCandidate,
  workKey,
  type Author,
  type settingsRouteState,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { JsonEditor, problemsOf } from "@pe/ui/editor";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Chip, OutcomeLine } from "@pe/ui/write";
import { said } from "./command-button";
import type { CommandOutcome } from "./use-command";
import type { WorkDoor, WorkOutcome } from "./use-work";

/** A home file as its route last read it. `sha256` null: the home holds no such file yet. */
export interface SavedFile {
  readonly text: string;
  readonly sha256: string | null;
}

/** A file's Work as the editor reads it: the `{ basis, fields }` document and its write door. */
export type FileWork = Pick<WorkDoor, "key" | "apply"> & {
  readonly doc: FileDoc | undefined;
};
/** Any file Work's document: a settings tier file's basis may record an absent file (`sha256` null). */
type FileDoc = z.output<typeof settingsRouteState.schema>;

/**
 * A route's basis-adopting host command (`settings.adopt`, `settings.observe`) as `FileEditor`'s
 * `adoptBasis` door: it pins the adoption to the hash the person was shown and answers the refusal.
 */
export const basisDoor =
  (
    run: (input: Record<string, unknown>) => Promise<CommandOutcome>,
    { key, revision }: Pick<WorkDoor, "key" | "revision">,
  ) =>
  async (sha256: string | null): Promise<string | null> => {
    if (!key || revision === undefined) return "Reading Work…";
    // `null` is a pin too: the person was shown no file, so one created since refuses.
    const outcome = await run({ sha256, work: { key, revision } });
    return outcome.kind === "done" ? null : (said(outcome)?.text ?? "This tab stopped waiting");
  };

/**
 * What a file's Work stages over its saved bytes: the candidate text an Apply would land and who
 * staged it. Edits keep the basis they were staged on, so a file that moved since then is `drift`,
 * never a silent rebase; `blocked` says why the staged edits cannot land (drift, or edits staged
 * with no recorded basis). With nothing staged the candidate is the saved file, never a stale basis.
 */
export function fileStage(doc: FileDoc | undefined, saved: SavedFile | null) {
  const fields = doc?.fields ?? {};
  const staged = Object.entries(fields).filter(([, cell]) => cell.edit);
  const basis = doc?.basis;
  const base =
    (staged.length ? basis?.rawContent : saved?.text) ?? basis?.rawContent ?? saved?.text ?? "";
  const drift = Boolean(staged.length && basis && saved && basis.sha256 !== saved.sha256);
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
    drift,
    blocked: !staged.length
      ? null
      : !basis
        ? "These edits were staged before the saved file was recorded; discard them and stage again"
        : drift
          ? "The file changed on disk after these edits were staged; discard them and stage again"
          : null,
  };
}

/**
 * The one editor of a home file's JSON, over its file-scoped Work (`file:<home>/<path>`). Typing is
 * local until Stage puts the whole text in the Work as the root edit, where Pea and the Timeline
 * see it; Discard drops the typing, or with none, every staged edit. Stage never puts an edit in a
 * Work that holds no current basis: with none recorded, or a stale one under no edits, it adopts the
 * saved bytes first and stages once the Work shows them. The adoption is pinned to the hash the
 * typing began over (`over`), so a file that moved while the person typed refuses instead of being
 * overwritten. Landing the candidate on disk is the route's band verb, and undo is the route's
 * Timeline.
 */
export function FileEditor(p: {
  readonly label: string;
  readonly work: FileWork;
  readonly saved: SavedFile | null;
  /** Why this view stages nothing: a recorded snapshot, or a home that was not found. */
  readonly refusal?: string | null;
  /**
   * Record the saved file (at the hash this view was shown) as the Work's basis. Answers why the
   * host refused, or null once it is recorded.
   */
  readonly adoptBasis: (sha256: string | null) => Promise<string | null>;
  readonly onOutcome?: (outcome: WorkOutcome) => void;
}) {
  const address = p.work.key ? workKey(p.work.key) : "";
  const [typed, setTyped] = useState<{
    address: string;
    text: string;
    /** The hash of the bytes this typing began over (null: no file). */
    over: string | null;
  } | null>(null);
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
  const basis = p.work.doc?.basis;
  const stageTyping = (text: string) => send([edit("", { value: text })], `Edit ${p.label}`);
  // An adoption this editor asked for, pinned to `target`: the hash the host is asked to record
  // (null: no file yet). It is recorded once the Work's basis shows that hash. Stage only adopts
  // while the basis does not show it already, so a `null` target settles as surely as a hash.
  const [adopting, setAdopting] = useState<{ address: string; target: string | null } | null>(null);
  const recorded = adopting?.address === address && !!basis && basis.sha256 === adopting.target;
  useEffect(() => {
    if (!recorded) return;
    setAdopting(null);
    if (draft !== null) void stageTyping(draft);
    // Fires on the adoption landing only; the draft it stages is the one on screen when it lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recorded]);
  const stageOnBasis = async (text: string) => {
    const over = typed?.address === address ? typed.over : (p.saved?.sha256 ?? null);
    if (basis && (stage.staged.length || basis.sha256 === over)) return stageTyping(text);
    setAdopting({ address, target: over });
    const refusal = await p.adoptBasis(over);
    if (!refusal) return;
    setAdopting(null);
    p.onOutcome?.({ ok: false, stale: false, error: refusal });
  };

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
              (adopting?.address === address ? "Recording the saved file…" : null) ??
              (draft === null ? "No typing to stage" : (problemsOf(draft)[0]?.message ?? null))
            }
            onPress={() => draft !== null && void stageOnBasis(draft)}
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
                : (setTyped(null), setAdopting(null))
            }
          >
            Discard
          </Button>
        </>
      }
    >
      {stage.blocked && <OutcomeLine kind="refused" text={stage.blocked} />}
      {stage.error && <OutcomeLine kind="error" text={stage.error} />}
      <JsonEditor
        value={draft ?? stage.text}
        onChange={(text) => {
          if (text === stage.text) return setTyped(null);
          const shown = p.saved?.sha256 ?? null;
          const began = stage.staged.length ? (basis?.sha256 ?? shown) : shown;
          setTyped({ address, text, over: typed?.address === address ? typed.over : began });
        }}
        aria-label={p.label}
      />
    </ArtifactFrame>
  );
}
