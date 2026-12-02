import { useNavigate, useRouter, useRouterState, type HistoryState } from "@tanstack/react-router";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { useCallback } from "react";
import { captureVisit, systemAddressWrite, type Visit } from "#/route/address-transport";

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
  const navigate = useNavigate();
  const { history } = useRouter();
  const search = useRouterState({ select: (state) => state.location.search });
  const composing = useRouterState({ select: (state) => state.location.state.peaCompose === true });
  const missing = useRouterState({
    select: (state) => state.location.state.peaMissingChat === true,
  });
  const ref =
    typeof search.thread === "string" && search.thread ? SessionRef.make(search.thread) : undefined;
  const openFrom = (visit: Visit, session?: SessionRef, replace = false) => {
    if (visit.current()) visit(() => void navigate({ ...sessionDestination(session), replace }));
  };
  const open = (session?: SessionRef, replace = false) =>
    openFrom(captureVisit(history), session, replace);
  const replaceMissing = useCallback(
    () =>
      void systemAddressWrite(() =>
        navigate({ ...sessionDestination(undefined, true), replace: true }),
      ),
    [navigate],
  );
  return {
    ref,
    open,
    openFrom,
    composing,
    missing,
    replaceMissing,
    prompt: search.prompt,
    turn: search.turn,
  };
}
