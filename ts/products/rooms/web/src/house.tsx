import { useMemo, useState } from "react";
import type { z } from "zod";
import type { ExecutionTarget } from "@pe/host-contracts/agent";
import type { SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import type { decisionsCommands } from "@pe/host-contracts/agent";
import {
  noReportChoice,
  reportChoice,
  type ImportedLoadReport,
} from "@pe/loads-contract/imported-report";
import { product, SUPPLY, supplyDecision } from "@pe/rooms-contract/product";
import { Citations } from "@pe/web-kernel/decisions";
import { Scroll, Table, useCollection, type Column } from "@pe/ui/list";
import { Button, Cell, Empty, OutcomeLine, Switcher, type Outcome } from "@pe/ui/write";
import {
  earlierHere,
  LoadsBeside,
  ReportChangesSection,
  type Loads,
  type ReportChanges,
} from "./loads.tsx";
import { RoomShape } from "./room-shape.tsx";

const { commands, routes } = product;
type House = z.output<typeof routes.rooms.reads.house.output>["value"];
type Room = House["rooms"][number];
type Use = keyof typeof SUPPLY;
const USES = Object.keys(SUPPLY) as Use[];
type Decide = (
  ...asked:
    | ["rooms.match", z.input<(typeof commands)["rooms.match"]["input"]>]
    | ["rooms.accept-cfm", z.input<(typeof commands)["rooms.accept-cfm"]["input"]>]
    | ["decisions.record", z.input<(typeof decisionsCommands)["decisions.record"]["input"]>]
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
  changes,
  loads,
  target,
  picked,
  onPick,
  readReport,
  decide,
  refusal,
}: {
  readonly house: House;
  readonly changes: ReportChanges | undefined;
  readonly loads: Loads | undefined;
  readonly target: ExecutionTarget | null;
  readonly picked: ReadonlySet<string>;
  readonly onPick: (room: { readonly view: string; readonly subject: SubjectRefCode }) => void;
  readonly readReport: (path: string) => Promise<ImportedLoadReport>;
  readonly decide: Decide;
  readonly refusal: string | null;
}) {
  const [use, setUse] = useState<Use>("CFMSupplyActual");
  const [shown, setShown] = useState<"rooms" | "report">("rooms");
  const earlier = earlierHere(changes, house);
  const aside = [
    earlier.length &&
      `report changes (${new Set(earlier.flatMap((of) => of.changes.map(({ id }) => id))).size})`,
    loads?.calculated && "calculated loads",
  ]
    .filter(Boolean)
    .join(" · ");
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
  const held = room?.accepted[0];

  const match = (of: Room, parts: Room["parts"]) =>
    record("rooms.match", {
      room: of.subject,
      parts: parts.map(({ id, share }) => ({ id, ...(share && { share }) })),
      saw: of.matchSaw,
    });

  const choose = async (path: string) => {
    if (path === (house.report.fileName ?? "")) return null;
    return record("decisions.record", {
      decision: path ? reportChoice((await readReport(path)).source, path) : noReportChoice,
      saw: house.report.saw,
    });
  };

  const columns: readonly Column<Room>[] = [
    { field: "shape", width: "3.5rem", cell: (row) => <RoomShape rings={[row.outer]} /> },
    { field: "room", cell: (row) => row.name || "Unnamed" },
    { field: "status", width: "11.5rem", cell: statusText },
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
    <section
      aria-label="House"
      className="flex h-full flex-col gap-1"
      onKeyDown={(event) => event.key === "Escape" && !event.defaultPrevented && setShown("rooms")}
    >
      <div className="flex flex-wrap items-center gap-2 px-gutter">
        <Cell
          label="Load report file"
          value={house.report.fileName}
          placeholder="Path of the Rhvac file"
          locked={refusal}
          parse={(text) => text.trim().replace(/^"|"$/g, "")}
          commit={(path) => choose(String(path))}
        />
        <Switcher
          label="Airflow to accept"
          value={use}
          options={USES.map((value) => ({ value, label: SUPPLY[value] }))}
          onChange={setUse}
        />
        {aside && (
          <Switcher
            label="What the House pane shows"
            value={shown}
            options={[
              { value: "rooms", label: "rooms" },
              { value: "report", label: aside },
            ]}
            onChange={setShown}
          />
        )}
        {said && <OutcomeLine {...said} />}
      </div>
      <div className="grid px-gutter">
        {house.report.error && (
          <OutcomeLine
            kind="refused"
            text={`The load report cannot be read here: ${house.report.error}`}
          />
        )}
        {house.report.contested && (
          <OutcomeLine
            kind="advisory"
            text="People chose different load reports; the newest is used. Choose one to settle it."
          />
        )}
        {house.undecided && <OutcomeLine kind="refused" text={house.undecided} />}
        {house.unread.map(({ reason, plans }) => (
          <OutcomeLine
            key={reason}
            kind="refused"
            text={`${["Rooms missing from this list", plans.join(", ")].filter(Boolean).join(" · ")}: ${reason}`}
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
          {held && !room.contested && (
            <>
              {room.keep && (
                <Button
                  label={`Keep ${cfm(held.cfm)} cfm for ${room.name} against ${house.report.fileName}`}
                  refusal={refusal}
                  onPress={() =>
                    void record("decisions.record", {
                      decision: {
                        kind: "value",
                        ...supplyDecision(room),
                        value: held.cfm,
                        unit: "cfm",
                        why: `Kept against the load report ${house.report.fileName}`,
                        ...room.keep,
                      },
                      saw: room.cfmSaw,
                    })
                  }
                >
                  Keep {cfm(held.cfm)} against the new report
                </Button>
              )}
              <Button
                kind="quiet"
                label={`Withdraw ${cfm(held.cfm)} cfm for ${room.name}`}
                refusal={refusal}
                onPress={() =>
                  void record("decisions.record", {
                    decision: { kind: "withdrawal", ...supplyDecision(room), why: "" },
                    saw: room.cfmSaw,
                  })
                }
              >
                Withdraw {cfm(held.cfm)}
              </Button>
            </>
          )}
        </fieldset>
      )}
      <div className="min-h-0 flex-1">
        {aside && shown === "report" ? (
          <Scroll className="h-full px-gutter">
            <div className="grid gap-2">
              {loads && <LoadsBeside loads={loads} />}
              {changes && <ReportChangesSection changes={changes} house={house} />}
            </div>
          </Scroll>
        ) : (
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
        )}
      </div>
    </section>
  );
}
