import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  SHELL_TIMELINE_READ,
  shellTimelineSchema,
  type DocumentKey,
  type ShellTimeline,
} from "@pe/host-contracts/agent";
import type { HostOpResponse } from "@pe/host-contracts/operation-types";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button } from "@pe/ui/write";
import { instanceBounds } from "@pe/web-kernel/scene/geometry";
import type { PictureLayer } from "@pe/web-kernel/scene/picture/content";
import { peClient } from "#/host/pe-client";
import { markLayer } from "./picture-parts";
import { SyncImpactCheck } from "./sync-impact";
import { useRead } from "./use-read";

type DigestDiff = HostOpResponse<"document.sync.compare">;

/** Two sync occurrences (Timeline sync rows) compared from host storage: no path, no Revit call. */
async function compareSyncs(
  ids: { before: string; after: string },
  signal: AbortSignal,
): Promise<DigestDiff> {
  const response = await peClient.response(
    "operation.call",
    { body: { key: "document.sync.compare", request: ids } },
    { signal },
  );
  if (!response.ok) {
    const wire = await response.json().catch(() => null);
    throw Error(wire?.error?.message ?? `Sync compare failed (${response.status})`);
  }
  return (await response.json()) as DigestDiff;
}

export function digestOutlines(changes: DigestDiff): PictureLayer {
  const ids = new Map(
    [...changes.arrived, ...changes.moved, ...changes.changed].map((row) => [
      row.uniqueId,
      row.elementId,
    ]),
  );
  return {
    key: "digest-changes",
    draw: ({ meshes }) => {
      if (!meshes || changes.status !== "compared") return [];
      const matches = (instance: (typeof meshes.instances)[number]) =>
        instance.sdkSource === changes.afterSource &&
        instance.sourceElementId !== undefined &&
        ids.get(instance.uniqueId) === instance.sourceElementId;
      return [...instanceBounds(meshes, matches)].flatMap(([instance, bounds]) =>
        matches(instance)
          ? (markLayer(
              {
                kind: "outline",
                at: {
                  from: [bounds.minX, bounds.minY, bounds.minZ],
                  to: [bounds.maxX, bounds.maxY, bounds.maxZ],
                },
              },
              `digest-change:${instance.key}`,
            ) ?? [])
          : [],
      );
    },
  };
}

export function DigestChanges({
  documentKey,
  changes,
  onChanges,
}: {
  documentKey: string;
  changes: DigestDiff | null;
  onChanges: (changes: DigestDiff | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [compared, setCompared] = useState<{ before: string; after: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const docKey = documentKey as DocumentKey;
  const timeline = useRead<ShellTimeline>(
    SHELL_TIMELINE_READ,
    { document: docKey },
    { schema: shellTimelineSchema },
  );
  const syncs = (timeline.data?.events ?? []).filter((event) => event.kind === "document-sync");
  useEffect(
    () => () => {
      const attempt = pending.current;
      if (!attempt) return;
      pending.current = null;
      attempt.abort();
      setBusy(false);
    },
    [],
  );
  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const attempt = new AbortController();
    pending.current = attempt;
    const fields = new FormData(event.currentTarget);
    const ids = { before: fields.get("before") as string, after: fields.get("after") as string };
    setBusy(true);
    setError("");
    try {
      const result = await compareSyncs(ids, attempt.signal);
      if (!attempt.signal.aborted) {
        onChanges(result);
        setCompared(ids);
      }
    } catch (cause) {
      if (!attempt.signal.aborted) {
        onChanges(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (pending.current === attempt) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const options = syncs.map((sync) => (
    <option key={sync.source.id} value={sync.source.id}>
      {`${new Date(sync.at).toLocaleString()} · ${sync.label}`}
    </option>
  ));
  return (
    <Popover>
      <PopoverTrigger
        data-control="framed"
        aria-label="Sync changes"
        aria-pressed={changes !== null}
        className="relative"
      >
        {changes ? (changes.status === "gap" ? "Sync gap" : "Sync changes shown") : "Sync changes"}
      </PopoverTrigger>
      <PopoverContent aria-label="Sync changes" side="bottom" align="start">
        <form onSubmit={(event) => void compare(event)} className="grid gap-2">
          {syncs.length < 2 ? (
            <div role="status">Two synchronizes of this model are needed to compare.</div>
          ) : (
            <>
              <select
                required
                name="before"
                aria-label="Earlier sync"
                defaultValue={syncs.at(-2)?.source.id}
              >
                {options}
              </select>
              <select
                required
                name="after"
                aria-label="Later sync"
                defaultValue={syncs.at(-1)?.source.id}
              >
                {options}
              </select>
              <div className="flex gap-2">
                <Button type="submit" label="Compare syncs" busy={busy}>
                  Compare
                </Button>
                {changes && (
                  <Button label="Clear sync outlines" busy={busy} onPress={() => onChanges(null)}>
                    Clear
                  </Button>
                )}
              </div>
            </>
          )}
          <div role="status">
            {error ||
              (changes &&
                (changes.status === "gap"
                  ? changes.gaps.map((gap) => (
                      <div key={gap.occurrenceId}>
                        {gap.at ? `${new Date(gap.at).toLocaleString()}: ` : ""}
                        {gap.reason}
                      </div>
                    ))
                  : `${changes.arrived.length} arrived · ${changes.departed.length} departed · ${changes.moved.length} moved · ${changes.changed.length} changed`))}
          </div>
          {changes && compared && (
            <SyncImpactCheck
              key={`${compared.before}:${compared.after}`}
              document={docKey}
              before={compared.before}
              after={compared.after}
            />
          )}
        </form>
      </PopoverContent>
    </Popover>
  );
}
