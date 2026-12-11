import { useAddressVisit, type Visit } from "#/route/url";
import type { RegisterRow } from "@pe/host-contracts/agent";
import { useState } from "react";
import { Copy } from "lucide-react";
import { Button, Empty } from "@pe/ui/write";
import { glyph } from "./desk/desk";
import { type currentRegister, isUnseen, markSeen } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor } from "./desk";
import { groupedRuns, runTitle } from "./register";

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

/** A row's state: its verb (sent, kept, review), led by the unread mark when it is unread. No row
 *  prints a status word. */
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

export function RegisterRows({
  register,
  focus,
  afterOpen,
}: {
  register: ReturnType<typeof currentRegister>;
  focus?: string | null;
  afterOpen?: () => void;
}) {
  const open = useOpenRegisterRow(afterOpen);
  const [copied, setCopied] = useState<string | null>(null);
  if (!register)
    return (
      <Empty story="scope" exit="wait for the host">
        Reading the Register…
      </Empty>
    );
  return groupedRuns(register).map(({ group, name, rows }) => (
    <section key={group} data-tt-group="" aria-label={name}>
      <div data-tt-head="">
        <b>{name}</b>
      </div>
      {rows.map((row) => {
        const unread = isUnseen(register, row);
        const detail = row.visibleDetail ?? row.says;
        const raw = row.detail;
        const focused = focus === row.key;
        return (
          <div key={row.key} data-run-row="" data-unread={unread || undefined} data-row={row.key}>
            <Button
              kind="quiet"
              label={runTitle(row)}
              hint={row.detail ?? undefined}
              refusal={row.refusal}
              onPress={() => open(row)}
            >
              <span className="min-w-0 truncate">{runTitle(row)}</span>
            </Button>
            <RowState row={row} unread={unread} />
            <span className="min-w-0 truncate">{row.where}</span>
            <span className="flex min-w-0 items-center">
              {detail && (
                <span className={focused ? "min-w-0 break-words" : "min-w-0 truncate"}>
                  {detail}
                </span>
              )}
              {raw && (
                <Button
                  kind="quiet"
                  icon={glyph(Copy)}
                  iconOnly
                  label={copied === row.key ? "Copied the details" : "Copy the details"}
                  onPress={() =>
                    void navigator.clipboard.writeText(raw).then(() => setCopied(row.key))
                  }
                />
              )}
            </span>
          </div>
        );
      })}
    </section>
  ));
}
