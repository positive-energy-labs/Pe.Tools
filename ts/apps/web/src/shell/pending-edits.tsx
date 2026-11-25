import { useSyncExternalStore } from "react";
import { useList } from "@pe/kit/lang/collection";
import { ListView } from "@pe/kit/lang/list-view";
import { Button } from "@pe/kit/lang/button";
import { Popover, PopoverTrigger, SubjectPopoverContent } from "@pe/kit/lang/popover";
import type { TimelineOwner } from "./situation-band";

export function PendingEdits({ owner }: { owner: TimelineOwner }) {
  useSyncExternalStore(owner.subscribe, owner.revision, owner.revision);
  const rows = owner.pendingEdits().map((intent) => ({
    key: `intent:${intent.id}`,
    label: intent.label,
    sub: intent.reason ?? "Awaiting acknowledgement",
    actions: (
      <>
        <Popover>
          <PopoverTrigger aria-label={`Inspect ${intent.label}`}>Inspect</PopoverTrigger>
          <SubjectPopoverContent aria-label={`Original input: ${intent.label}`}>
            <pre>{JSON.stringify(intent.input, null, 2)}</pre>
          </SubjectPopoverContent>
        </Popover>
        <Button
          label={`Discard ${intent.label}`}
          refusal={intent.status === "pending" ? "Awaiting acknowledgement" : null}
          onClick={() => owner.discardIntent(intent.id)}
        >
          Discard
        </Button>
      </>
    ),
  }));
  const list = useList({
    items: rows,
    keyOf: (row) => row.key,
    search: (row) => ({ text: [row.label, row.sub] }),
    select: "none",
  });
  if (!rows.length) return null;
  return (
    <ListView
      list={list}
      aria-label="Pending edits"
      maxHeight="min(24rem, 60vh)"
      empty={{ message: "No pending edits", exit: "Edit Work" }}
      row={(row) => ({ label: row.label, sub: row.sub, actions: row.actions, lines: 3 })}
    />
  );
}
