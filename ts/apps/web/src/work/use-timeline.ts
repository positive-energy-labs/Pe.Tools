import { useCallback, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  WORK_TIMELINE_READ,
  canonicalRouteInput,
  workKey,
  workTimelineSchema,
  type DocumentKey,
  type FeedEvent,
  type WorkKey,
  type WorkTimeline,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { feed, type FeedClient } from "./feed-client";
import { useReading } from "./use-reading";
import type { WorkDoor } from "./cell-handle";
import type { TimelineOwner } from "./situation-band";

const timelineEnvelope = z.object({ value: z.object({ data: workTimelineSchema }) });

/**
 * Shared Timeline + Undo/Redo over `work.timeline`, `work.history` and `/feed` (ADR 0067, Contract 3).
 * Replaces `createTimelineClient` + `TypedMount.stepTimeline` for migrated plain routes.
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
  const source = options.feed ?? feed;
  const [stepProblem, setStepProblem] = useState<{
    readonly direction: "undo" | "redo";
    readonly message: string;
  } | null>(null);
  const workAddresses = useMemo(
    () => new Set(options.works.map((key) => workKey(key))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canonicalRouteInput(options.works)],
  );
  const documentScope = useMemo(
    () =>
      !options.works.length && options.document
        ? { binding: "document" as const, route: options.route, target: options.document }
        : undefined,
    [options.works.length, options.document, options.route],
  );
  const readKey = useMemo(
    () =>
      options.works.length || documentScope
        ? canonicalRouteInput({ read: WORK_TIMELINE_READ, works: options.works, documentScope })
        : null,
    [options.works, documentScope],
  );
  const { value, error, refresh } = useReading<WorkTimeline>(
    readKey,
    async (signal) => {
      const subscription = crypto.randomUUID();
      const body = {
        subscription,
        generation: 0,
        read: WORK_TIMELINE_READ,
        args: { works: options.works, ...(documentScope ? { document: documentScope } : {}) },
      };
      const response = await client.response("reads.value", { body }, { signal });
      void client.response("reads.value", { body: { ...body, release: true } }).catch(() => {});
      if (!response.ok) throw Error(`Timeline read refused (${response.status})`);
      return timelineEnvelope.parse(await response.json()).value.data;
    },
    {
      feed: source,
      matches: (event: FeedEvent) =>
        (event.kind === "work" && workAddresses.has(event.key)) ||
        (event.kind === "command" && event.state !== "running") ||
        (event.kind === "reading" && event.key === WORK_TIMELINE_READ),
    },
  );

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
      const query =
        key.work !== undefined ? { work: key.work } : key.target ? { target: key.target } : {};
      const response = await client.response("work.history", {
        params: { route: key.route },
        query,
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

  // Stable snapshot bridge for TimelineButtons / ShellTimelineBand / HistoryControls.
  const revRef = useRef(0);
  const stateKey = canonicalRouteInput({ value, error, stepProblem, readOnly: options.readOnly });
  const lastKeyRef = useRef(stateKey);
  if (lastKeyRef.current !== stateKey) {
    lastKeyRef.current = stateKey;
    revRef.current += 1;
  }

  const owner = useMemo<TimelineOwner>(
    () => ({
      subscribe: () => () => {},
      revision: () => revRef.current,
      timeline: () => value ?? null,
      timelineRefusal: () => (options.readOnly ? "Read-only" : error),
      stepTimeline: step,
      pendingEdits: () => [],
      discardIntent: () => {},
      commandStatuses: () => null,
      stopCommand: async () => {},
      reviewProblem: (id) =>
        stepProblem && id === `work.${stepProblem.direction}` ? stepProblem.message : null,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stateKey, step],
  );

  return {
    timeline: value ?? null,
    refusal: options.readOnly ? "Read-only" : error,
    stepError: stepProblem?.message ?? null,
    step,
    owner,
  };
}
