import { useEffect, useState } from "react";
import type { z } from "zod";
import {
  canonicalRouteInput,
  settingsCandidate,
  workKey,
  authorLabel,
  type Author,
  type settingsRouteState,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { JsonEditor, problemsOf } from "@pe/ui/editor";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Chip, OutcomeLine } from "@pe/ui/write";
import { said } from "./command-button";
import type { CommandOutcome } from "./use-command";
import type { ReadResult } from "./use-read";
import type { useWork, WorkDoor, WorkOutcome } from "./use-work";

export interface SavedFile {
  readonly text: string;
  readonly sha256: string | null;
}

export type FileWork = Pick<WorkDoor, "key" | "apply"> & {
  readonly doc: FileDoc | undefined;
};
type FileDoc = z.output<typeof settingsRouteState.schema>;

export const basisDoor =
  (
    run: (input: Record<string, unknown>) => Promise<CommandOutcome>,
    { key, revision }: Pick<WorkDoor, "key" | "revision">,
  ) =>
  async (sha256: string | null): Promise<string | null> => {
    if (!key || revision === undefined) return "Reading Work…";
    const outcome = await run({ sha256, work: { key, revision } });
    return outcome.kind === "done" ? null : (said(outcome)?.text ?? "This tab stopped waiting");
  };

type FileBasis = NonNullable<FileDoc["basis"]>;

export async function saveFile<D>(p: {
  readonly work: Pick<
    ReturnType<typeof useWork<typeof settingsRouteState.schema>>,
    "key" | "revision" | "doc" | "save"
  >;
  readonly run: (input: Record<string, unknown>) => Promise<CommandOutcome>;
  readonly read: Pick<ReadResult<D>, "refresh">;
  readonly put: (data: D, saved: FileBasis, over: string | null) => D;
}) {
  const { key, revision, doc } = p.work;
  if (!key || revision === undefined) return { kind: "refused" as const, text: "Reading Work…" };
  const over = doc?.basis?.sha256 ?? null;
  const outcome = await p.work.save(
    (rev) => p.run({ work: { key, revision: rev ?? revision } }),
    ({ basis }) => p.read.refresh((data) => (basis ? p.put(data, basis, over) : data)),
  );
  return said(outcome);
}

function sameContent(a: string, b: string) {
  const content = (text: string) => {
    const json: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return canonicalRouteInput(
      json && typeof json === "object" && !Array.isArray(json) ? { ...json, written: null } : json,
    );
  };
  try {
    return content(a) === content(b);
  } catch {
    return a === b;
  }
}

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

export function FileEditor(p: {
  readonly label: string;
  readonly work: FileWork;
  readonly saved: SavedFile | null;
  readonly refusal?: string | null;
  readonly adoptBasis: (sha256: string | null) => Promise<string | null>;
  readonly onOutcome?: (outcome: WorkOutcome) => void;
}) {
  const address = p.work.key ? workKey(p.work.key) : "";
  const [typed, setTyped] = useState<{
    address: string;
    text: string;
    on: string;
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
  const [adopting, setAdopting] = useState<{ address: string; target: string | null } | null>(null);
  const recorded = adopting?.address === address && !!basis && basis.sha256 === adopting.target;
  useEffect(() => {
    if (!recorded) return;
    setAdopting(null);
    if (draft !== null) void stageTyping(draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recorded]);
  const stageOnBasis = async (text: string) => {
    const began = typed?.address === address ? typed : null;
    const over =
      basis && began && sameContent(began.on, basis.rawContent)
        ? basis.sha256
        : began
          ? began.over
          : (p.saved?.sha256 ?? null);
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
              {authorLabel[by]} staged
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
          const pin = typed?.address === address ? typed : { on: stage.text, over: began };
          setTyped({ ...pin, address, text });
        }}
        aria-label={p.label}
      />
    </ArtifactFrame>
  );
}
