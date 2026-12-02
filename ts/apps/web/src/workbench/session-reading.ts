import { useMemo } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { Reading } from "@pe/agent-contracts";
import {
  SessionEvent,
  SessionRow,
  SessionView,
  type SessionRef,
} from "@pe/agent-contracts/pea-session";
import { Schema } from "effect";
import * as Atom from "effect/reactivity/Atom";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";
import { peReadings } from "#/host/resource-stream";
import { applyPageUpdate, mergePageRuns } from "./page-cards";

const decodeRoster = Schema.decodeUnknownOption(Schema.Array(SessionRow));
const decodeSession = Schema.decodeUnknownOption(SessionView);
const decodeEvent = Schema.decodeUnknownOption(SessionEvent);

export function useSessionRoster() {
  const { reading, remote } = useEnvironmentReading({ kind: "agent-sessions" });
  const observed = previousOf(reading);
  const result = useMemo(() => decodeRoster(observed), [observed]);
  if (result._tag === "Some") return { rows: result.value, reading, remote };
  return {
    rows: [],
    remote,
    reading:
      reading.state === "ready"
        ? { state: "failed" as const, message: "The session roster could not be read" }
        : reading,
  };
}

const absent = Atom.make<Reading<SessionView>>({ state: "absent" });
const family = Atom.family((session: SessionRef) =>
  Atom.make<Reading<SessionView>>((get) => {
    const request = { kind: "agent-session", session } as const;
    let reading: Reading<SessionView> = {
      state: "loading",
      requestId: session,
      deadline: Date.now() + 30_000,
    };
    let subscribed = false;
    const publish = (next: Reading<SessionView>) => {
      reading = next;
      if (subscribed) get.setSelf(next);
    };
    const failure = (message: string) =>
      publish({ state: "failed", message, previous: previousOf(reading) });
    const timeout = setTimeout(() => failure("The session reading timed out"), 30_000);
    const release = peReadings.subscribe(request, (frame) => {
      switch (frame.kind) {
        case "snapshot": {
          if (frame.value === null) {
            if (!frame.stale) {
              clearTimeout(timeout);
              publish({ state: "absent" });
            }
            return;
          }
          const decoded = decodeSession(frame.value);
          if (decoded._tag === "None" || decoded.value.ref !== session) {
            clearTimeout(timeout);
            failure("The session reading does not match this session");
          } else if (frame.stale) {
            publish({ state: "stale", previous: decoded.value, reason: "disconnected" });
          } else {
            clearTimeout(timeout);
            const snapshot = decoded.value;
            const previous = previousOf(reading);
            const first = snapshot.items[0];
            const overlap = first ? previous?.items.findIndex(({ ref }) => ref === first.ref) : -1;
            // A snapshot from another host start replaces the reading wholesale: the rows it kept
            // would keep cards no later update could correct.
            const prefix =
              previous?.pageEpoch === snapshot.pageEpoch
                ? Math.min(snapshot.olderItems ?? 0, overlap ?? 0)
                : 0;
            publish({
              state: "ready",
              observation:
                prefix > 0
                  ? {
                      ...snapshot,
                      olderItems: (snapshot.olderItems ?? 0) - prefix,
                      // The kept rows keep their runs' cards; the snapshot's copy wins a tie.
                      pages: mergePageRuns(previous!.pages, snapshot.pages),
                      items: [
                        ...previous!.items.slice(overlap! - prefix, overlap),
                        ...snapshot.items,
                      ],
                    }
                  : snapshot,
            });
          }
          return;
        }
        case "event": {
          if (reading.state !== "ready") return;
          const decoded = decodeEvent(frame.value);
          if (decoded._tag === "None") {
            peReadings.dirty(request, "subject");
            return;
          }
          if (decoded.value.kind === "pages") {
            const { kind: _, ...update } = decoded.value;
            publish({ state: "ready", observation: applyPageUpdate(reading.observation, update) });
            return;
          }
          const { item, ordinal } = decoded.value;
          const items = [...reading.observation.items];
          const at = items.findIndex(({ ref }) => ref === item.ref);
          if (at >= 0) items[at] = item;
          else items.splice(Math.max(0, ordinal - (reading.observation.olderItems ?? 0)), 0, item);
          item.kind === "user" && items.findLast(({ kind }) => kind === "user") === item;
          publish({
            state: "ready",
            observation: {
              ...reading.observation,
              items,
            },
          });
          return;
        }
        case "failure":
          clearTimeout(timeout);
          failure(frame.error);
          return;
        case "gap":
        case "stale": {
          const previous = previousOf(reading);
          if (previous)
            publish({
              state: "stale",
              previous,
              reason: frame.kind === "gap" ? "gap" : "disconnected",
            });
          if (frame.kind === "gap") peReadings.dirty(request, "subject");
        }
      }
    });
    subscribed = true;
    get.addFinalizer(() => {
      clearTimeout(timeout);
      release();
    });
    return reading;
  }).pipe(Atom.setIdleTTL(0)),
);

export const sessionAtom = (session: SessionRef | undefined) =>
  session ? family(session) : absent;
export function useSession(session: SessionRef | undefined) {
  const { remote, reading } = useEnvironmentReading<SessionView>(
    null,
    session ? `agent-session:${session}` : "agent-session",
  );
  const live = useAtomValue(sessionAtom(remote ? session : undefined));
  return remote ? live : reading;
}
