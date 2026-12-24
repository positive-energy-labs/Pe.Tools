import type { RoomTerminals } from "@pe/ducts-contract/duct-systems/ducts-read";
import { roomTerminalsKey } from "@pe/ducts-domain/room-terminals";
import { Scroll } from "@pe/ui/list";
import { Button, Cell, OutcomeLine } from "@pe/ui/write";
import type { Immutable } from "@pe/host-contracts/agent/immutable";
import type { RecordInput } from "@pe/web-kernel/decisions";
import { useState } from "react";
import type { DuctsPaneProps } from "../context.ts";

const cfm = (value: number | null) => (value === null ? "—" : `${Math.round(value * 10) / 10} cfm`);

function RoomRow({
  row,
  refusal,
  record,
}: {
  row: Immutable<RoomTerminals>;
  refusal: string | null;
  record: DuctsPaneProps["record"];
}) {
  const [state, setState] = useState<{ busy?: true; error?: string | null }>({});
  const send = async (
    decision:
      | { kind: "withdrawal"; why: string }
      | { kind: "value"; why: string; value: { terminal: string; share?: number }[] },
  ) => {
    setState({ busy: true });
    const said = {
      ...decision,
      key: roomTerminalsKey(row.room),
      label: `Terminals of ${row.label}`,
    };
    const error = await record({ decision: said as RecordInput["decision"], saw: [...row.saw] });
    setState({ error });
    return error;
  };
  return (
    <li className="flex flex-col gap-1 border-b border-line py-1" data-room={row.label}>
      <p>
        {row.label}
        <span className="text-ink-2">
          {row.level && ` · ${row.level}`} · {cfm(row.cfm)}
        </span>
      </p>
      {row.blocked && <OutcomeLine kind="refused" text={`Not priced: ${row.blocked}`} />}
      {row.notes.map((note) => (
        <p key={note} data-tone="caution">
          {note}
        </p>
      ))}
      {row.terminals.map(({ terminal, name, share, cfm: flow }) => (
        <div key={terminal} className="flex items-center gap-1">
          <span className="min-w-0 flex-1 wrap-anywhere">{name}</span>
          <span className="w-20">
            <Cell
              label={`Share of ${row.label} at ${name}`}
              value={Math.round(share * 1000) / 10}
              unit="%"
              locked={
                refusal ??
                (row.recorded && !row.contested ? null : "Accept the terminals, then set shares")
              }
              parse={(text) => {
                const percent = Number(text);
                if (!(percent > 0 && percent <= 100)) throw Error("Type a share from 0 to 100");
                return percent / 100;
              }}
              commit={async (typed) => {
                const error = await send({
                  kind: "value",
                  why: "Shares set by hand.",
                  value: row.terminals.map((part) => ({
                    terminal: part.terminal,
                    share: part.terminal === terminal ? Number(typed) : part.share,
                  })),
                });
                return error ? { kind: "refused", text: error } : null;
              }}
            />
          </span>
          <span className="w-20 text-right font-mono">{cfm(flow)}</span>
        </div>
      ))}
      <div>
        <Button
          label={row.recorded ? `Withdraw ${row.label}` : `Accept ${row.label}`}
          refusal={refusal}
          busy={state.busy}
          onPress={() =>
            void send(
              row.recorded
                ? { kind: "withdrawal", why: "" }
                : {
                    kind: "value",
                    why: "They are inside the room's outline.",
                    value: row.terminals.map(({ terminal }) => ({ terminal })),
                  },
            )
          }
        >
          {row.recorded ? "Withdraw" : `Accept ${row.terminals.length}, split equally`}
        </Button>
      </div>
      {state.error && <OutcomeLine kind="error" text="Not recorded." detail={state.error} />}
    </li>
  );
}

export function RoomAirflow({
  recorded,
  offer: { reading, ask },
  refusal,
  record,
}: {
  recorded: Immutable<RoomTerminals[]>;
  offer: DuctsPaneProps["rooms"];
  refusal: string | null;
  record: DuctsPaneProps["record"];
}) {
  const offered = reading && "value" in reading ? reading.value : null;
  const unread = offered?.reason ?? (reading?.state === "refused" ? reading.reason : null);
  const held = new Set(recorded.map(({ room }) => room));
  const rows = [...recorded, ...(offered?.rooms ?? []).filter(({ room }) => !held.has(room))];
  return (
    <Scroll className="max-h-1/2 flex-none border-b border-line">
      <section aria-label="Room airflow" className="flex flex-col gap-1 px-gutter py-1">
        <div className="flex items-center gap-2">
          <h3>Room airflow</h3>
          <a href="/rooms" className="underline">
            Rooms
          </a>
          {!reading && <Button label="Find terminals in each room" onPress={ask} />}
        </div>
        {reading?.state === "reading" && (
          <OutcomeLine kind="busy" text="Finding the terminals in each room…" />
        )}
        {unread && <OutcomeLine kind="refused" text={`Rooms can't be read: ${unread}`} />}
        {offered && !offered.reason && !offered.rooms.length && (
          <p className="text-ink-2">No other room has a supply terminal inside it.</p>
        )}
        <ul>
          {rows.map((row) => (
            <RoomRow key={row.room} row={row} refusal={refusal} record={record} />
          ))}
        </ul>
        {!!offered?.unplaced.length && (
          <p className="text-ink-2">
            In no room, in two, or in one already recorded: {offered.unplaced.join(", ")}
          </p>
        )}
      </section>
    </Scroll>
  );
}
