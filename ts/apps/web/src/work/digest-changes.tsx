import { useEffect, useRef, useState, type FormEvent } from "react";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import type { HostOpResponse } from "@pe/host-contracts/operation-types";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Input } from "@pe/ui/write";
import { instanceBounds } from "@pe/web-kernel/scene/geometry";
import type { PictureLayer } from "@pe/web-kernel/scene/picture/content";
import { peClient } from "#/host/pe-client";
import { markLayer } from "./picture-parts";

type DigestDiff = HostOpResponse<"revit.detail.element-digest-diff">;

async function compareElementDigests(
  documentKey: string,
  paths: { before: string; after: string },
  signal: AbortSignal,
): Promise<DigestDiff> {
  const response = await peClient.response(
    "operation.call",
    {
      body: {
        key: "revit.detail.element-digest-diff",
        request: { before: { path: paths.before }, after: { path: paths.after } },
      },
    },
    { headers: { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(documentKey) }, signal },
  );
  if (!response.ok) {
    const wire = await response.json().catch(() => null);
    throw Error(wire?.error?.message ?? `Digest diff failed (${response.status})`);
  }
  return (await response.json()) as DigestDiff;
}

export function digestOutlines(changes: DigestDiff): PictureLayer {
  const ids = new Map(
    [...changes.added, ...changes.changed].map((row) => [row.uniqueId, row.elementId]),
  );
  return {
    key: "digest-changes",
    draw: ({ meshes }) => {
      if (!meshes || !changes.matchesView) return [];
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
  const [inputs, setInputs] = useState<{ before: string; after: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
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
    const paths = {
      before: String(fields.get("before")).trim(),
      after: String(fields.get("after")).trim(),
    };
    setBusy(true);
    setError("");
    try {
      const result = await compareElementDigests(documentKey, paths, attempt.signal);
      if (!attempt.signal.aborted) {
        setInputs(paths);
        onChanges(result);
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

  const name = (path: string) => path.split(/[\\/]/).at(-1);
  return (
    <Popover>
      <PopoverTrigger
        data-control="framed"
        aria-label="Digest changes"
        aria-pressed={changes !== null}
        className="relative"
      >
        {changes && inputs
          ? changes.matchesView
            ? `${name(inputs.before)} → ${name(inputs.after)}`
            : "Digest Source mismatch"
          : "Digest changes"}
      </PopoverTrigger>
      <PopoverContent aria-label="Digest changes" side="bottom" align="start">
        <form onSubmit={(event) => void compare(event)} className="grid gap-2">
          <Input
            required
            name="before"
            aria-label="Before digest path"
            placeholder="Before digest path"
          />
          <Input
            required
            name="after"
            aria-label="After digest path"
            placeholder="After digest path"
          />
          <div className="flex gap-2">
            <Button type="submit" label="Compare digests" busy={busy}>
              Compare
            </Button>
            {changes && (
              <Button label="Clear digest outlines" busy={busy} onPress={() => onChanges(null)}>
                Clear
              </Button>
            )}
          </div>
          <div role="status">
            {error ||
              (changes && inputs && (
                <>
                  <div>
                    Before {name(inputs.before)} · {changes.beforeSource}
                  </div>
                  <div>
                    After {name(inputs.after)} · {changes.afterSource}
                  </div>
                  {!changes.matchesView && (
                    <div>After Source does not match this document or a loaded link.</div>
                  )}
                  <div>
                    {`${changes.addedCount} added · ${changes.removedCount} removed · ${changes.changedCount} changed`}
                    {changes.truncated && " · ID list limited"}
                  </div>
                </>
              ))}
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
