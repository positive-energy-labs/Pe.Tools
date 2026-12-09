import { useMemo } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { Reading } from "@pe/agent-contracts";
import { SessionRow, SessionView, type SessionRef } from "@pe/agent-contracts/pea-session";
import { Schema } from "effect";
import * as Atom from "effect/reactivity/Atom";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf, subscribeReading, usePollReading } from "#/work/host-reading";

const decodeRoster = Schema.decodeUnknownOption(Schema.Array(SessionRow));
const decodeSession = Schema.decodeUnknownOption(SessionView);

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

const connections = Atom.family((_session: SessionRef) => Atom.make(0));
const unconnected = Atom.make(0);
export const sessionConnectionAtom = (session: SessionRef | undefined) =>
  session ? connections(session) : unconnected;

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
    const release = subscribeReading(request, (raw) => {
      if (raw.state === "loading") {
        if (reading.state === "absent")
          publish({ state: "loading", requestId: raw.requestId, deadline: raw.deadline });
        return;
      }
      if (raw.state === "failed") {
        publish({ state: "failed", message: raw.message, previous: previousOf(reading) });
        return;
      }
      if (raw.state === "stale") {
        const previous = previousOf(reading);
        if (previous) publish({ state: "stale", previous, reason: raw.reason });
        return;
      }
      if (raw.state !== "ready") return;
      if (raw.observation === null) {
        publish({ state: "absent" });
        return;
      }
      const decoded = decodeSession(raw.observation);
      if (decoded._tag === "None" || decoded.value.ref !== session) {
        publish({
          state: "failed",
          message: "The session reading does not match this session",
          previous: previousOf(reading),
        });
        return;
      }
      const snapshot = decoded.value;
      const opened = reading.state !== "ready";
      if (opened) get.set(connections(session), get.once(connections(session)) + 1);
      const previous = opened ? undefined : previousOf(reading);
      const first = snapshot.items[0];
      const overlap = first
        ? (previous?.items.findIndex(({ ref }) => ref === first.ref) ?? -1)
        : -1;
      const prefix = Math.min(snapshot.olderItems ?? 0, overlap);
      publish({
        state: "ready",
        observation:
          previous && prefix > 0
            ? {
                ...snapshot,
                olderItems: (snapshot.olderItems ?? 0) - prefix,
                items: [...previous.items.slice(overlap - prefix, overlap), ...snapshot.items],
              }
            : snapshot,
      });
    });
    subscribed = true;
    get.addFinalizer(release);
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
  const active = remote ? live : reading;
  const running = previousOf(active)?.delivery.busy === true;
  usePollReading(remote && session ? { kind: "agent-session", session } : null, running, 1500);
  return active;
}
