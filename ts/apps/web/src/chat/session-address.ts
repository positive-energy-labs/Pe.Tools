import { historyOf, captureVisit, currentVisit, navigateAddress, type Visit } from "#/route/url";
import { useRouter, useRouterState, type HistoryState } from "@tanstack/react-router";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { useCallback, useMemo } from "react";

declare module "@tanstack/react-router" {
  interface HistoryState {
    peaCompose?: boolean;
    peaMissingChat?: boolean;
  }
}

const sessionDestination = (session?: SessionRef, missing = false) => ({
  to: "." as const,
  search: (previous: Record<string, unknown>) => ({
    ...previous,
    thread: session,
    turn: undefined,
    prompt: undefined,
  }),
  state: (previous: HistoryState) => ({
    ...previous,
    peaCompose: !session,
    peaMissingChat: missing,
  }),
});

/** A new thread: no thread in the address, composing. */
export const newThreadAddress = sessionDestination();

export function useSessionAddress() {
  const router = useRouter();
  const history = historyOf(router);
  const location = useRouterState({ select: (state) => state.location });
  const entryVisit = useMemo(() => currentVisit(history), [history, location]);
  const search = useRouterState({
    select: (state) => state.location.search as Record<string, unknown>,
  });
  const composing = useRouterState({ select: (state) => state.location.state.peaCompose === true });
  const missing = useRouterState({
    select: (state) => state.location.state.peaMissingChat === true,
  });
  const ref =
    typeof search.thread === "string" && search.thread ? SessionRef.make(search.thread) : undefined;
  const openFrom = (visit: Visit, session?: SessionRef, replace = false) => {
    if (visit.current())
      void navigateAddress(visit, router, { ...sessionDestination(session), replace });
  };
  const open = (session?: SessionRef, replace = false) =>
    openFrom(captureVisit(history), session, replace);
  const replaceMissing = useCallback(() => {
    if (entryVisit.current())
      void navigateAddress(entryVisit, router, {
        ...sessionDestination(undefined, true),
        replace: true,
      });
  }, [entryVisit, router]);
  return {
    ref,
    open,
    openFrom,
    composing,
    missing,
    replaceMissing,
    prompt: typeof search.prompt === "string" ? search.prompt : undefined,
    turn: typeof search.turn === "number" ? search.turn : undefined,
  };
}
