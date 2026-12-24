import { useMemo, useState } from "react";
import type { z } from "zod";
import type { ExecutionTarget } from "@pe/host-contracts/agent";
import type { SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import { product, SUPPLY } from "@pe/rooms-contract/product";
import { Citations } from "@pe/web-kernel/decisions";
import { Table, useCollection, type Column } from "@pe/ui/list";
import {
  Button,
  Cell,
  Empty,
  OutcomeLine,
  Switcher,
  type CellProps,
  type Outcome,
} from "@pe/ui/write";

const { commands, routes } = product;
type House = z.output<typeof routes.rooms.reads.house.output>["value"];
type Room = House["rooms"][number];
type Use = keyof typeof SUPPLY;
const USES = Object.keys(SUPPLY) as Use[];
type Decide = (
  ...asked:
    | ["rooms.match", z.input<(typeof commands)["rooms.match"]["input"]>]
    | ["rooms.accept-cfm", z.input<(typeof commands)["rooms.accept-cfm"]["input"]>]
) => Promise<Outcome | null>;

const cfm = (value: unknown) =>
  typeof value === "number" ? String(Math.round(value * 10) / 10) : "—";
const matched = ({ parts }: Room) => parts.map(({ label }) => label).join(" + ");
const statusText = ({ review, blocked, contested, parts }: Room) => {
  const says = [contested && "Two values are recorded; accept one"];
  if (review?.state === "changed")
    says.push(
      `Needs review: ${review.changes
        .map(
          ({ label, field, recorded, current }) =>
            `${label} ${SUPPLY[field as Use] ?? field} ${cfm(recorded.value)} → ${cfm(current.value)} cfm`,
        )
        .join("; ")}`,
    );
  else if (review?.state === "cant-check") says.push(`Can't check: ${review.reason}`);
  else if (blocked) says.push(blocked);
  if (!parts.length) says.push("Not matched");
  return says.filter(Boolean).join(" · ");
};

const FIELDS = [
  { id: "room", label: "room", of: (row: Room) => row.name },
  { id: "status", label: "status", of: statusText },
  { id: "level", label: "level", of: (row: Room) => row.level },
  { id: "load report", label: "load report", of: matched },
  { id: "supply cfm", label: "supply cfm", of: (row: Room) => row.accepted.map((v) => cfm(v.cfm)) },
];

export function RoomsHouse({
  house,
  target,
  picked,
  onPick,
  report,
  decide,
  refusal,
}: {
  readonly house: House;
  readonly target: ExecutionTarget | null;
  readonly picked: ReadonlySet<string>;
  readonly onPick: (room: { readonly view: string; readonly subject: SubjectRefCode }) => void;
  readonly report: Pick<CellProps, "locked" | "commit" | "staged">;
  readonly decide: Decide;
  readonly refusal: string | null;
}) {
  const [use, setUse] = useState<Use>("CFMSupplyActual");
  const [said, setSaid] = useState<Outcome | null>(null);
  const record: Decide = async (...asked) => {
    const outcome = await decide(...asked);
    setSaid(outcome?.kind === "ok" ? { ...outcome, text: "recorded" } : outcome);
    return outcome;
  };
  const { rooms } = house;
  const claims = Map.groupBy(
    rooms.flatMap(({ parts }) => parts),
    ({ id }) => id,
  );
  const loose = house.report.rooms.filter(({ id }) => !claims.has(id));
  const room = rooms.find(({ subject }) => picked.has(subject));

  const match = (of: Room, parts: Room["parts"]) =>
    record("rooms.match", {
      room: of.subject,
      parts: parts.map(({ id, share }) => ({ id, ...(share && { share }) })),
      saw: of.matchSaw,
    });

  const columns: readonly Column<Room>[] = [
    { field: "room", cell: (row) => row.name || "Unnamed" },
    { field: "status", width: "12rem", cell: statusText },
    { field: "level", width: "4rem", cell: (row) => row.level },
    { field: "load report", width: "9rem", cell: matched },
    ...(["CFMSupplyCooling", "CFMSupplyHeating", "CFMSupplyActual"] as const).map(
      (id): Column<Room> => ({
        field: SUPPLY[id],
        width: "4.5rem",
        align: "end",
        cell: ({ offer }) => offer && cfm(offer[id]),
      }),
    ),
    {
      field: "supply cfm",
      width: "6rem",
      align: "end",
      cell: (row) => row.accepted.map((value) => cfm(value.cfm)).join(" or "),
    },
    {
      field: "accept",
      width: "13rem",
      cell: (row) => {
        const value = row.offer?.[use] ?? null;
        const { sha256 } = house.report;
        if (value === null || !sha256) return null;
        return (
          <span className="inline-flex items-center gap-1">
            <Button
              label={`Accept ${SUPPLY[use]} ${cfm(value)} cfm for ${row.name}`}
              refusal={refusal}
              onPress={() =>
                void record("rooms.accept-cfm", {
                  room: row.subject,
                  use,
                  report: sha256,
                  cfm: value,
                  saw: row.cfmSaw,
                })
              }
            >
              Accept {cfm(value)}
            </Button>
            {(row.offer?.CFMSupplyHeating ?? 0) > value && (
              <span data-tone="caution">heating is {cfm(row.offer?.CFMSupplyHeating)}</span>
            )}
          </span>
        );
      },
    },
  ];
  const list = useCollection({
    nodes: useMemo(() => rooms.map((item) => ({ key: item.subject, item })), [rooms]),
    text: (row) => row.name,
    fields: FIELDS,
    subject: (row) => row.subject,
    selected: picked,
    onPick: (key) => {
      const row = rooms.find(({ subject }) => subject === key);
      if (row) onPick(row);
    },
  });

  return (
    <section aria-label="House" className="flex h-full flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 px-gutter">
        <Cell
          label="Load report file"
          value={house.report.path}
          placeholder="Path of the Rhvac file"
          {...report}
          parse={(text) => text.trim().replace(/^"|"$/g, "")}
        />
        <span>{house.report.path?.split(/[\\/]/).at(-1)}</span>
        <Switcher
          label="Airflow to accept"
          value={use}
          options={USES.map((value) => ({ value, label: SUPPLY[value] }))}
          onChange={setUse}
        />
        {said && <OutcomeLine {...said} />}
      </div>
      <div className="grid px-gutter">
        {house.report.error && (
          <OutcomeLine
            kind="refused"
            text={`The load report cannot be read here: ${house.report.error}`}
          />
        )}
        {house.undecided && <OutcomeLine kind="refused" text={house.undecided} />}
        {house.unread.map(({ reason, plans }) => (
          <OutcomeLine
            key={reason}
            kind="refused"
            text={`Rooms missing from this list · ${plans.join(", ")}: ${reason}`}
          />
        ))}
        {loose.length > 0 && (
          <OutcomeLine
            kind="advisory"
            text={`${loose.length} in the report not matched: ${loose.map(({ label }) => label).join(", ")}`}
          />
        )}
      </div>
      {room && (
        <fieldset className="flex flex-wrap items-center gap-2 px-gutter">
          <legend>{room.name || "Unnamed"} in the load report</legend>
          {room.parts.map((part) => (
            <span key={part.id} className="inline-flex items-center gap-1">
              {part.label}
              {(claims.get(part.id)?.length ?? 0) > 1 && (
                <Cell
                  label={`Share of ${part.label} in ${room.name}`}
                  value={part.share && Math.round(part.share * 1000) / 10}
                  placeholder="share"
                  unit="%"
                  locked={refusal}
                  parse={(text) => Number(text) / 100}
                  commit={(share) =>
                    match(
                      room,
                      room.parts.map((row) =>
                        row.id === part.id ? { ...row, share: Number(share) } : row,
                      ),
                    )
                  }
                />
              )}
              <Button
                kind="quiet"
                label={`Remove ${part.label}`}
                refusal={refusal}
                onPress={() =>
                  void match(
                    room,
                    room.parts.filter(({ id }) => id !== part.id),
                  )
                }
              >
                ×
              </Button>
            </span>
          ))}
          <select
            aria-label={`Add a report room to ${room.name}`}
            value=""
            disabled={!!refusal || !house.report.rooms.length}
            onChange={(event) => {
              const added = house.report.rooms.find(({ id }) => id === event.target.value);
              if (added) void match(room, [...room.parts, added]);
            }}
          >
            <option value="">Add a report room…</option>
            {house.report.rooms
              .filter(({ id }) => !room.parts.some((part) => part.id === id))
              .map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                  {claims.has(id) ? " · already matched" : ""}
                </option>
              ))}
          </select>
          <span>{statusText(room)}</span>
          {room.accepted.map(({ sha256, citations }) => (
            <Citations key={sha256} of={citations} at={{ target }} />
          ))}
        </fieldset>
      )}
      <div className="min-h-0 flex-1">
        <Table
          of={list}
          label="Rooms of the house"
          columns={columns}
          search={{ label: "Find a room", placeholder: "Find a room" }}
          empty={
            <Empty story="scope" exit="Partition a plan into rooms">
              No rooms on any plan
            </Empty>
          }
        />
      </div>
    </section>
  );
}
