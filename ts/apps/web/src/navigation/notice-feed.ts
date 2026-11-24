import { useSyncExternalStore } from "react";
import { NOTICE_GROUPS, type NoticeRow, type NoticeGroup } from "@pe/agent-contracts";
import {
  shellRunsSchema,
  type ShellCut,
  type ShellRuns,
} from "../../../../packages/agent-contracts/src/shell-state.ts";
import type { RegisterRow } from "@pe/agent-contracts";
import { shellReadings } from "#/host/resource-stream";
import { GROUP_NAME } from "./ledger-model";

export function currentRegister(cut: ShellCut | null) {
  const frame = cut?.Runs;
  if (frame?.outcome.kind !== "success") return undefined;
  const parsed = shellRunsSchema.safeParse(frame.outcome.value);
  return parsed.success ? { ...parsed.data, basis: frame.basis } : undefined;
}

export const isUnseen = (runs: Pick<ShellRuns, "seen">, row: RegisterRow) =>
  row.delivery !== "quiet" &&
  (!Object.hasOwn(runs.seen, row.key) || (runs.seen[row.key] ?? -1) < row.revision);

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}

export function useNoticeFeed() {
  const cut = useShellCut();
  const register = currentRegister(cut);
  if (register) return { state: "ready", observation: register } as const;
  const outcome = cut?.Runs?.outcome;
  return outcome?.kind === "failure"
    ? ({ state: "failed", message: outcome.error } as const)
    : ({ state: "absent" } as const);
}

export const openNotices = (feed: ShellRuns | undefined) => {
  const rows = feed?.rows.filter((row) => isUnseen(feed, row)) ?? [];
  if (!rows.length) return null;
  const groups = NOTICE_GROUPS.flatMap((group) => {
    const count = rows.filter((row) => row.group === group).length;
    return count ? [String(count) + " " + GROUP_NAME[group]] : [];
  });
  return { count: rows.length, says: groups.join(", ") };
};

export const feedRows = (
  feed: { rows: readonly NoticeRow[] } | undefined,
  groups: readonly NoticeGroup[],
) =>
  feed
    ? groups.flatMap((group) =>
        feed.rows
          .filter((row) => row.group === group)
          .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")),
      )
    : [];
