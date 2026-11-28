import { useEffect, useRef, useState, type FormEvent } from "react";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { Button } from "@pe/kit/lang/button";
import { Input } from "@pe/kit/lang/input";
import { Popover, PopoverTrigger, SubjectPopoverContent } from "@pe/kit/lang/popover";
import { instanceBounds } from "@pe/web-kernel/scene/geometry";
import type { PictureLayer } from "@pe/web-kernel/scene/picture/content";
import { callHostRpc } from "#/host/client";
import { markLayer } from "./marks.ts";

const OP = "revit.detail.element-digest-diff";
type Changes = OpResponseOf<typeof OP>;

export function digestOutlines(changes: Changes): PictureLayer {
  const ids = new Map(
    [...changes.added, ...changes.changed].map((row) => [row.uniqueId, row.elementId]),
  );
  return {
    key: "digest-changes",
    draw: ({ meshes }) => {
      if (!meshes) return [];
      const matches = (instance: (typeof meshes.instances)[number]) =>
        instance.revitId !== null && ids.get(instance.uniqueId) === instance.revitId;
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
              `digest-change:${instance.uniqueId}`,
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
  changes: Changes | null;
  onChanges: (changes: Changes | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const attempt = new AbortController();
    pending.current = attempt;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const result = await callHostRpc(
        OP,
        {
          before: { path: String(fields.get("before")).trim() },
          after: { path: String(fields.get("after")).trim() },
        },
        { documentKey, signal: attempt.signal },
      );
      if (!attempt.signal.aborted) onChanges(result);
    } catch (cause) {
      if (!attempt.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = null;
      if (!attempt.signal.aborted) setBusy(false);
    }
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button label="Digest changes" pressed={changes !== null}>
            Digest changes
          </Button>
        }
      />
      <SubjectPopoverContent>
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
              <Button label="Clear digest outlines" busy={busy} onClick={() => onChanges(null)}>
                Clear
              </Button>
            )}
          </div>
          <div role="status">
            {error ||
              (changes &&
                `${changes.added.length} added · ${changes.removed.length} removed · ${changes.changed.length} changed`)}
          </div>
        </form>
      </SubjectPopoverContent>
    </Popover>
  );
}
