import { useNavigate, useRouterState, type HistoryState } from "@tanstack/react-router";
import { SessionRef } from "@pe/agent-contracts/pea-session";

declare module "@tanstack/react-router" {
  interface HistoryState {
    peaCompose?: boolean;
  }
}

export const sessionDestination = (session?: SessionRef) => ({
  to: "." as const,
  search: (previous: Record<string, unknown>) => ({
    ...previous,
    thread: session,
    turn: undefined,
    prompt: undefined,
  }),
  state: (previous: HistoryState) => ({ ...previous, peaCompose: !session }),
});

export function useSessionAddress() {
  const navigate = useNavigate();
  const search = useRouterState({ select: (state) => state.location.search });
  const composing = useRouterState({ select: (state) => state.location.state.peaCompose === true });
  const ref =
    typeof search.thread === "string" && search.thread ? SessionRef.make(search.thread) : undefined;
  const open = (session?: SessionRef, replace = false) =>
    void navigate({ ...sessionDestination(session), replace });
  return { ref, open, composing, target: search.target, prompt: search.prompt, turn: search.turn };
}
