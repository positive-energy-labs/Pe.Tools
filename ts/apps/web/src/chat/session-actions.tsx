import { useState } from "react";
import { DateTime } from "effect";
import type { RosterAct, SessionRef, SessionRow } from "@pe/agent-contracts/pea-session";
import { ChevronLeft } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Dialog, DialogContent, DialogTitle } from "@pe/kit/lang/dialog";
import { Input } from "@pe/kit/lang/input";
import { Popover, PopoverContent } from "@pe/kit/lang/popover";
import { exportSession, organizeSession } from "#/workbench/session-ports";

export type SessionActionTarget = { session: SessionRef; anchor: HTMLElement };
type Edit = { kind: "rename" | "custom"; session: SessionRef; anchor: HTMLElement; title: string };
type MenuItem = {
  label: string;
  act:
    | RosterAct
    | { kind: "renameDialog" }
    | { kind: "snoozeMenu" }
    | { kind: "custom" }
    | { kind: "export" };
  refusal?: string;
  when?: Date;
  minutes?: number;
};

// Default snooze presets from T3 v0.1.13. Calendar choices use the person's local time.
function snoozePresets(now: Date): MenuItem[] {
  const calendar = (days: number, hour: number) => {
    const wake = new Date(now);
    wake.setDate(now.getDate() + days);
    wake.setHours(hour, 0, 0, 0);
    return wake;
  };
  const monday = (8 - now.getDay()) % 7 || 7;
  const choices = [
    { label: "In 1 hour", when: new Date(now.getTime() + 3600_000), minutes: 60 },
    { label: "In 3 hours", when: new Date(now.getTime() + 3 * 3600_000), minutes: 180 },
    { label: "This evening", when: calendar(0, 18) },
    { label: "Tomorrow", when: calendar(1, 9) },
    { label: monday === 1 ? "Tomorrow" : "Next week", when: calendar(monday, 9) },
  ];
  const seen = new Set<number>();
  const presets = choices
    .filter(({ when }) => when > now)
    .sort((a, b) => a.when.getTime() - b.when.getTime())
    .flatMap(({ label, when, minutes }): MenuItem[] => {
      const minute = Math.floor(when.getTime() / 60_000);
      if (seen.has(minute)) return [];
      seen.add(minute);
      return [{ label, when, minutes, act: { kind: "snooze", until: DateTime.makeUnsafe(when) } }];
    });
  return [...presets, { label: "Custom…", act: { kind: "custom" } }];
}

function menuItems(row: SessionRow): MenuItem[] {
  const download: MenuItem = { label: "Export", act: { kind: "export" } };
  if (row.archived) return [download, { label: "Restore", act: { kind: "restore" } }];
  const settled = row.shelf === "settled";
  return [
    { label: row.pinned ? "Unpin" : "Pin", act: { kind: row.pinned ? "unpin" : "pin" } },
    { label: settled ? "Unsettle" : "Settle", act: { kind: settled ? "unsettle" : "settle" } },
    row.shelf === "snoozed"
      ? { label: "Unsnooze", act: { kind: "unsnooze" } }
      : { label: "Snooze", act: { kind: "snoozeMenu" } },
    { label: "Rename", act: { kind: "renameDialog" } },
    {
      label: row.autoSettle ? "Turn off auto-settle" : "Follow auto-settle settings",
      act: { kind: "autoSettle", enabled: !row.autoSettle },
    },
    download,
    {
      label: "Archive",
      act: { kind: "archive" },
      refusal: row.archiveBlocked ? "Wait for the session to stop" : undefined,
    },
  ];
}

export function SessionActions({
  target,
  close,
}: {
  target?: SessionActionTarget & { row: SessionRow };
  close: () => void;
}) {
  const [edit, setEdit] = useState<Edit>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const apply = async (session: SessionRef, act: RosterAct | { kind: "export" }) => {
    setError(undefined);
    setBusy(true);
    try {
      if (act.kind === "export") {
        if (await exportSession(session)) return true;
        setError("The session export could not be downloaded");
      } else {
        const outcome = await organizeSession({ session, act });
        if (outcome.ok) return true;
        setError(outcome.detail);
      }
    } catch {
      setError(
        act.kind === "export"
          ? "The session export could not be downloaded"
          : "The session action could not be completed",
      );
    } finally {
      setBusy(false);
    }
    return false;
  };
  return (
    <>
      {target && !busy && (
        <SessionMenu
          target={target}
          close={close}
          pick={(item) => {
            close();
            const { act } = item;
            switch (act.kind) {
              case "snoozeMenu":
                return;
              case "renameDialog":
              case "custom":
                setError(undefined);
                setEdit({
                  kind: act.kind === "custom" ? "custom" : "rename",
                  session: target.session,
                  title: target.row.title,
                  anchor: target.anchor,
                });
                return;
              case "snooze":
                if (item.minutes) {
                  void apply(target.session, {
                    kind: "snooze",
                    until: DateTime.makeUnsafe(Date.now() + item.minutes * 60_000),
                  });
                  return;
                }
                break;
            }
            void apply(target.session, act);
          }}
        />
      )}
      {edit ? (
        <SessionActionEditor
          edit={edit}
          busy={busy}
          error={error}
          close={() => {
            setEdit(undefined);
            setError(undefined);
          }}
          apply={(act) => apply(edit.session, act)}
        />
      ) : error ? (
        <p role="alert">{error}</p>
      ) : null}
    </>
  );
}

function SessionMenu({
  target,
  close,
  pick,
}: {
  target: SessionActionTarget & { row: SessionRow };
  close: () => void;
  pick: (item: MenuItem) => void;
}) {
  const [presets, setPresets] = useState<MenuItem[] | null>(null);
  const source = presets ?? menuItems(target.row);
  type ActionItem = CommandItem & { item: MenuItem };
  const items: ActionItem[] = source.map((item) => ({
    value: item.label,
    label: item.label,
    refusal: item.refusal,
    aside: item.when?.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
    item,
  }));
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <PopoverContent
        anchor={target.anchor}
        aria-label={`Actions for ${target.row.title}`}
        className="flex w-[min(18rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<ActionItem>
          key={presets ? "snooze" : "actions"}
          label={`Actions for ${target.row.title}`}
          searchable={false}
          autoFocus
          header={
            presets ? (
              <div className="flex items-center px-1 pb-0.5">
                <Button
                  kind="quiet"
                  icon={ChevronLeft}
                  label="Back to session actions"
                  onClick={() => setPresets(null)}
                >
                  Snooze until
                </Button>
              </div>
            ) : null
          }
          groups={[{ key: presets ? "snooze" : "actions", label: "", items }]}
          empty="No session actions"
          onEscape={() => (presets ? setPresets(null) : close())}
          onPick={({ item }) => {
            if (item.act.kind === "snoozeMenu") {
              setPresets(snoozePresets(new Date()));
              return;
            }
            pick(item);
            close();
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function SessionActionEditor({
  edit,
  busy,
  error,
  close,
  apply,
}: {
  edit: Edit;
  busy: boolean;
  error?: string;
  close: () => void;
  apply: (act: RosterAct) => Promise<boolean>;
}) {
  const rename = edit.kind === "rename";
  const label = rename ? "Rename thread" : "Snooze until";
  const [value, setValue] = useState(rename ? edit.title : "");
  const [invalid, setInvalid] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent finalFocus={() => edit.anchor}>
        <DialogTitle>{label}</DialogTitle>
        <form
          className="flex items-center gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            const date = new Date(value);
            if (rename ? !value.trim() : !(date.getTime() > Date.now())) {
              setInvalid(true);
              return;
            }
            const act: RosterAct = rename
              ? { kind: "rename", title: value.trim() }
              : { kind: "snooze", until: DateTime.makeUnsafe(date) };
            if (await apply(act)) close();
          }}
        >
          <Input
            aria-label={rename ? "Title" : "Wake time"}
            type={rename ? "text" : "datetime-local"}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setInvalid(false);
            }}
            required
          />
          <Button
            label={rename ? "Rename" : "Snooze"}
            type="submit"
            refusal={busy ? "Saving" : undefined}
          >
            {rename ? "Rename" : "Snooze"}
          </Button>
        </form>
        {invalid || error ? (
          <p role="alert">
            {invalid ? (rename ? "Enter a title" : "Choose a future time") : error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
