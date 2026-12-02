import { useCallback } from "react";
import { useRouter } from "@tanstack/react-router";
import {
  captureVisit,
  commitAddress,
  commitSystemAddress,
  rawQuery,
  type Visit,
} from "#/route/address-transport";
import { navigationSnapshotSchema, withoutWindowKeys } from "@pe/agent-contracts";
import { shellWorkSchema } from "../../../../packages/agent-contracts/src/shell-state.ts";
import { useShellCut } from "./notice-feed";
import { peReadings } from "#/host/resource-stream";
import { admittedDestination } from "./model";
import { useSurfaceHost } from "./surface-host";

declare module "@tanstack/react-router" {
  interface HistoryState {
    pePlaceSource?: "link" | "internal";
  }
}

export function useNavigation() {
  const cut = useShellCut();
  const work = cut?.Work.outcome;
  const threads = cut?.Threads.outcome;
  const census = work?.kind === "success" ? shellWorkSchema.parse(work.value) : null;
  const directory =
    threads?.kind === "success" &&
    threads.value &&
    typeof threads.value === "object" &&
    "directory" in threads.value
      ? threads.value.directory
      : [];
  const snapshot = census
    ? {
        ...census,
        threads: navigationSnapshotSchema.shape.threads.parse(directory),
      }
    : null;
  return {
    snapshot,
    loading: !cut,
    error: work?.kind === "failure" ? work.error : null,
    refresh: () => peReadings.dirty({ kind: "shell" }, "subject"),
  };
}
export function useDestination() {
  const router = useRouter();
  const host = useSurfaceHost();
  return useCallback(
    (destination: string, visit: Visit | "system" = captureVisit(router.history)) => {
      if (visit !== "system" && !visit.current()) return false;
      const admitted = admittedDestination(destination, window.location.origin);
      if (!admitted) return false;
      const url = new URL(admitted, window.location.origin);
      const query = withoutWindowKeys(url.searchParams);
      const current = rawQuery(router);
      // Tool entry neither creates nor switches a conversation: it carries the selected `?thread`
      // unchanged; only an explicit conversation link names its own. The root's other carries
      // (`work`, `fixture`) ride along as its retention middleware did; `target` is never inferred.
      for (const key of ["thread", "work", "fixture"])
        if (!query.has(key) && current.has(key)) query.set(key, current.get(key)!);
      if (host.surface === "tray") query.set("shell", "tray");
      const options = {
        state: { pePlaceSource: "link" },
        hash: url.hash,
      };
      if (visit === "system") void commitSystemAddress(router, url.pathname, query, options);
      else void commitAddress(visit, router, url.pathname, query, options);
      return true;
    },
    [router, host],
  );
}
