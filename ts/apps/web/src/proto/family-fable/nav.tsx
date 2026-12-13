/** Round state in the address (N5): the variant, the scope and the page ride `?…`, so a link reopens them. */
import { useRouter, useRouterState } from "@tanstack/react-router";
import { captureVisit, historyOf, navigateAddress } from "#/route/url";

export function useQuery(key: string, fallback: string) {
  const value = useRouterState({
    select: (s) => (s.location.search as Record<string, unknown>)[key],
  });
  const router = useRouter();
  /** A named move pushes; a passing change (hover-follow, typing) replaces. */
  const set = (next: string, mode: "push" | "replace" = "push") =>
    void navigateAddress(captureVisit(historyOf(router)), router, {
      to: ".",
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        [key]: next === fallback ? undefined : next,
      })) as never,
      replace: mode === "replace",
    });
  return [typeof value === "string" ? value : fallback, set] as const;
}
