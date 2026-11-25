import { NOTICE_GROUPS, type RegisterRow, type ShellRuns } from "@pe/agent-contracts";

export const GROUP_NAME = {
  waits: "Waiting on you",
  working: "Working",
  interrupted: "Interrupted",
  failed: "Failed",
  unread: "Finished",
} as const;

export const groupedRuns = (register: Pick<ShellRuns, "rows">) =>
  NOTICE_GROUPS.flatMap((group) => {
    const rows = register.rows
      .filter((row) => row.group === group)
      .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
    return rows.length ? [{ group, name: GROUP_NAME[group], rows }] : [];
  });

export const runTitle = (row: RegisterRow) => row.what || row.where || row.verb;
