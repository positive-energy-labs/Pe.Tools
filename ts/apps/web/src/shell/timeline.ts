import {
  routeAddress,
  routeOf,
  SHELL_TIMELINE_READ,
  shellTimelineSchema,
  type DocumentKey,
  type ShellTimeline,
  type ShellTimelineEvent,
  type ShellTimelineTarget,
} from "@pe/agent-contracts";
import { publicRoutes } from "../route/route-discovery";
import { peClient } from "../host/pe-client";
import { openHostValue } from "../host/open-host-value";

export function openShellTimeline(
  document: DocumentKey,
  deliver: (value: ShellTimeline | null, reason: string | null) => void,
  client: Pick<typeof peClient, "response"> = peClient,
) {
  return openHostValue(
    SHELL_TIMELINE_READ,
    { document },
    shellTimelineSchema,
    deliver,
    client,
    "Refreshing Timeline",
  );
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
      const carry = {
        target: target.work.target ?? undefined,
        work: target.work.work,
      };
      if (route) return routeAddress(route).link(undefined, carry);
      const path = publicRoutes.declaration(target.work.route)?.address;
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
