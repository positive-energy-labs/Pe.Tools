import { useAddressVisit, type Visit } from "#/route/url";
import type { RegisterRow } from "@pe/host-contracts/agent";
import { markSeen } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor } from "./desk";

export function useOpenRegisterRow(afterOpen?: () => void) {
  const go = useDestination();
  const capture = useAddressVisit();
  const desk = useDeskDoor();
  return (row: RegisterRow, visit?: Visit) => {
    if (row.refusal || (visit && !visit.current())) return;
    if (row.url && !go(row.url, visit ?? capture())) return;
    void markSeen(row).catch(console.error);
    if (row.url) afterOpen?.();
    else desk?.reveal(row.key);
  };
}

export function RowState({ row, unread }: { row: RegisterRow; unread: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {unread ? (
        <span data-tone="done" role="img" aria-label="Finished, not yet read">
          ●
        </span>
      ) : null}
      <span className="text-small font-mono truncate">{row.verb}</span>
    </span>
  );
}
