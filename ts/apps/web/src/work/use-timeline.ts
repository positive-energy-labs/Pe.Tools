import { useCallback, useMemo, useState } from "react";
import {
  WORK_TIMELINE_READ,
  workQuery,
  workTimelineSchema,
  type DocumentKey,
  type WorkKey,
  type WorkTimeline,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import type { FeedClient } from "./feed";
import { useRead } from "./use-read";
import type { WorkDoor } from "./use-work";
import type { TimelineOwner } from "./situation-band";

/**
 * Shared Timeline + Undo/Redo over stateless `work.timeline` (`useRead`), `work.history`, and `/feed`.
 * Zero manual `matches` predicate: staleness comes solely from `work.timeline`'s returned `deps`.
 */
export function useWorkTimeline(options: {
  readonly works: readonly WorkKey[];
  readonly document?: DocumentKey | null;
  readonly route: string;
  readonly work?: WorkDoor | null;
  readonly readOnly?: boolean;
  readonly feed?: FeedClient;
  readonly client?: Pick<typeof peClient, "response">;
}): {
  readonly timeline: WorkTimeline | null;
  readonly refusal: string | null;
  readonly stepError: string | null;
  readonly step: (direction: "undo" | "redo") => Promise<{ message: string } | null>;
  readonly owner: TimelineOwner;
} {
  const client = options.client ?? peClient;
  const [stepProblem, setStepProblem] = useState<{
    readonly direction: "undo" | "redo";
    readonly message: string;
  } | null>(null);

  const documentScope = useMemo(
    () =>
      !options.works.length && options.document
        ? { binding: "document" as const, route: options.route, target: options.document }
        : undefined,
    [options.works.length, options.document, options.route],
  );

  const readArgs = useMemo(
    () =>
      options.works.length || documentScope
        ? { works: options.works, ...(documentScope ? { document: documentScope } : {}) }
        : null,
    [options.works, documentScope],
  );

  const {
    data: value,
    error,
    refresh,
  } = useRead<WorkTimeline>(WORK_TIMELINE_READ, readArgs, {
    schema: workTimelineSchema,
    feed: options.feed,
    client,
  });

  const step = useCallback(
    async (direction: "undo" | "redo"): Promise<{ message: string } | null> => {
      setStepProblem(null);
      if (options.readOnly) {
        const message = "Recorded or read-only Work cannot undo or redo";
        setStepProblem({ direction, message });
        return { message };
      }
      if (options.work && options.works.length === 1 && !documentScope) {
        const outcome = await (direction === "undo" ? options.work.undo() : options.work.redo());
        refresh();
        if (!outcome.ok) {
          setStepProblem({ direction, message: outcome.error });
          return { message: outcome.error };
        }
        return null;
      }
      const expected = value?.[direction];
      if (!expected) {
        const message = value?.refusal[direction] ?? error ?? `Nothing to ${direction}`;
        setStepProblem({ direction, message });
        return { message };
      }
      const key = options.works[0] ?? documentScope;
      if (!key) {
        const message = "No Work in this Timeline";
        setStepProblem({ direction, message });
        return { message };
      }
      const response = await client.response("work.history", {
        params: { route: key.route },
        query: workQuery(key),
        body: {
          direction,
          works: options.works,
          expected,
          ...(documentScope ? { document: documentScope } : {}),
        },
      });
      const wire = await response.json().catch(() => null);
      refresh();
      if (!response.ok || wire?.ok === false) {
        const message =
          typeof wire?.error === "string"
            ? wire.error
            : (wire?.error?.message ?? `Timeline step refused (${response.status})`);
        setStepProblem({ direction, message });
        return { message };
      }
      return null;
    },
    [options.readOnly, options.work, options.works, documentScope, value, error, client, refresh],
  );

  const owner = useMemo<TimelineOwner>(
    () => ({
      timeline: () => value ?? null,
      timelineRefusal: () => (options.readOnly ? "Read-only" : error),
      stepTimeline: step,
    }),
    [value, error, options.readOnly, step],
  );

  return {
    timeline: value ?? null,
    refusal: options.readOnly ? "Read-only" : error,
    stepError: stepProblem?.message ?? null,
    step,
    owner,
  };
}
