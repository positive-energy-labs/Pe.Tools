import { z } from "zod";
import {
  routeAddress,
  routeOf,
  SHELL_TIMELINE_READ,
  shellTimelineSchema,
  type DocumentKey,
  type FeedEvent,
  type ShellTimeline,
  type ShellTimelineEvent,
  type ShellTimelineTarget,
  workKey,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { peClient } from "#/host/pe-client";
import { useReading } from "./use-reading";
import { feed, type FeedClient } from "./feed-client";

const shellTimelineEnvelope = z.object({ value: z.object({ data: shellTimelineSchema }) });

/**
 * Read a document's shell timeline via `reads.value` and keep it fresh over `/feed` (ADR 0067,
 * Contract 3), replacing the legacy `openHostValue` / `resource-stream.ts` subscription.
 */
export function useShellTimeline(
  document: DocumentKey | null,
  ports: {
    readonly feed?: FeedClient;
    readonly client?: Pick<typeof peClient, "response">;
  } = {},
) {
  const client = ports.client ?? peClient;
  const { value, error, loading } = useReading<ShellTimeline>(
    document ? `${SHELL_TIMELINE_READ}:${document}` : null,
    async (signal) => {
      if (!document) throw Error("No document");
      const subscription = crypto.randomUUID();
      const body = {
        subscription,
        generation: 0,
        read: SHELL_TIMELINE_READ,
        args: { document },
      };
      const response = await client.response("reads.value", { body }, { signal });
      void client.response("reads.value", { body: { ...body, release: true } }).catch(() => {});
      if (!response.ok) throw Error(`Timeline read refused (${response.status})`);
      return shellTimelineEnvelope.parse(await response.json()).value.data;
    },
    {
      feed: ports.feed ?? feed,
      matches: (event: FeedEvent) =>
        event.kind === "work" ||
        (event.kind === "command" && event.state !== "running") ||
        (event.kind === "document" && (event.document === document || event.next === document)) ||
        (event.kind === "reading" && event.key === SHELL_TIMELINE_READ),
    },
  );
  return {
    value: value ?? null,
    reason: error ?? (loading && !value ? "Reading Timeline" : null),
  };
}

export const timelineHitWidth = 24;
export function timelineOffset(age: number, width: number) {
  return (width * Math.log1p(Math.max(0, age) / 10_000)) / Math.log1p(86_400_000 / 10_000);
}

/** Keep host order and reserve a full pointer target even for identical timestamps. */
export function timelinePositions(events: readonly ShellTimelineEvent[], now: number, width = 360) {
  const right = { work: -timelineHitWidth, pea: -timelineHitWidth, machine: -timelineHitWidth };
  const offsets = new Array<number>(events.length);
  // Start at Now and walk back so a burst expands toward the past.
  for (const [reverseIndex, event] of [...events].reverse().entries()) {
    right[event.lane] = Math.max(
      timelineOffset(now - event.at, width),
      right[event.lane] + timelineHitWidth,
    );
    offsets[events.length - 1 - reverseIndex] = right[event.lane];
  }
  return offsets;
}

export function timelineDestination(target: ShellTimelineTarget, document: DocumentKey) {
  switch (target.kind) {
    case "thread":
      return routeAddress("chat").link({}, { thread: target.thread, target: document });
    case "run":
      return routeAddress("ops").link({ actionId: target.id }, { target: document });
    case "document":
      return routeAddress("chat").link({}, { target: target.document });
    case "work": {
      const route = routeOf(target.work.route);
      const carry =
        target.work.binding === "document"
          ? { target: target.work.target, work: undefined }
          : { target: undefined, work: workKey(target.work) };
      if (route) return routeAddress(route).link(undefined, carry);
      const path = routeManifest.find((entry) => entry.key === target.work.route)?.path;
      if (!path) return null;
      const search = new URLSearchParams();
      if (carry.target) search.set("target", carry.target);
      if (carry.work) search.set("work", carry.work);
      return search.size ? `${path}?${search}` : path;
    }
  }
}

export function activityTime(at: number | string) {
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "Time unavailable";
}
