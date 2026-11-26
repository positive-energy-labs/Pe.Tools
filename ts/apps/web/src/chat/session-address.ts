import { useNavigate, useRouterState } from "@tanstack/react-router";
import { SessionRef } from "@pe/agent-contracts/pea-session";

declare module "@tanstack/react-router" {
  interface HistoryState {
    peaCompose?: boolean;
  }
}

export function useSessionAddress() {
  const navigate = useNavigate();
  const search = useRouterState({ select: (state) => state.location.search });
  const composing = useRouterState({ select: (state) => state.location.state.peaCompose === true });
  const ref =
    typeof search.thread === "string" && search.thread ? SessionRef.make(search.thread) : undefined;
  const open = (session?: SessionRef, replace = false) =>
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        thread: session,
        turn: undefined,
        prompt: undefined,
      }),
      replace,
      state: (previous) => ({ ...previous, peaCompose: !session }),
    });
  return { ref, open, composing, target: search.target, prompt: search.prompt, turn: search.turn };
}
