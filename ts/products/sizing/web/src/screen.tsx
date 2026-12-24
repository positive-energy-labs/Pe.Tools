import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import type { decisionsCommands, ExecutionTarget } from "@pe/host-contracts/agent";
import type { SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import {
  LINE_LABEL,
  LINES,
  LOADS,
  product,
  sizingDecision,
  WRITTEN,
  type ChoiceCell,
  type LoadLine,
  type Sizing,
  type SizingUnit,
} from "@pe/sizing-contract/product";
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
import { Citations } from "@pe/web-kernel/decisions";

type Commands = (typeof product)["commands"];
type System = Sizing["systems"][number];
type Role = NonNullable<SizingUnit["match"]>["role"];
export type StagedCell = Pick<CellProps, "staged" | "locked" | "commit">;
export interface SizingDoor {
  readonly target: ExecutionTarget | null;
  readonly refusal: string | null;
  readonly settingsHref: string;
  readonly cell: (cell: "match" | ChoiceCell, subject: string) => StagedCell;
  readonly record: (
    ...asked:
      | ["sizing.match", Omit<z.input<Commands["sizing.match"]["input"]>, "work">]
      | ["sizing.select", Omit<z.input<Commands["sizing.select"]["input"]>, "work">]
      | ["sizing.override", Omit<z.input<Commands["sizing.override"]["input"]>, "work">]
      | ["decisions.record", z.input<(typeof decisionsCommands)["decisions.record"]["input"]>]
  ) => Promise<Outcome | null>;
}

const SAID = {
  "sizing.match": "Match recorded",
  "sizing.select": "Choice recorded",
  "sizing.override": "Load recorded",
  "decisions.record": "Withdrawn",
} as const;
const PLACE = "Place the unit in Revit, then match it.";
const whole = (value: number) => Math.round(value).toLocaleString("en-US");
const shown = (value: unknown) =>
  typeof value === "number" ? whole(value) : value === "none" ? "none" : "—";
const percent = (value: number | null) => (value === null ? "—" : `${value}%`);
const capacityOf = (text: string) => {
  const said = text.trim().toLowerCase();
  return said === "" ? null : said === "none" ? "none" : Number(said.replaceAll(",", ""));
};
const numberOf = (text: string) => (text.trim() ? Number(text.replaceAll(",", "")) : null);
const textOf = (text: string) => text.trim().replace(/^"|"$/g, "") || null;

export function Says({ of, href }: { of: Sizing["says"]; href: string }) {
  return of.map(({ title, text, fix }) => (
    <p key={(title ?? "") + text}>
      {title && <strong>{title} </strong>}
      {text}
      {fix === "settings" && (
        <>
          {" "}
          <a href={href} className="underline">
            Settings
          </a>
        </>
      )}
      {fix === "rooms" && (
        <>
          {" "}
          <a href="/rooms" className="underline">
            Rooms
          </a>
        </>
      )}
    </p>
  ));
}

type Row =
  | { readonly kind: "unit"; readonly unit: SizingUnit }
  | { readonly kind: "system"; readonly system: System };
const nameOf = (row: Row) => (row.kind === "unit" ? row.unit.name : "—");
const stateOf = (row: Row) => (row.kind === "unit" ? row.unit.state : "No unit matched");
const systemsOf = (row: Row) =>
  row.kind === "unit"
    ? (row.unit.match?.systems.map(({ label }) => label).join(" + ") ?? "")
    : row.system.label;
const FIELDS = [
  { id: "unit", label: "unit", of: nameOf },
  { id: "report system", label: "report system", of: systemsOf },
  { id: "state", label: "state", of: stateOf },
];

export function SizingUnits({
  sizing,
  door,
  open,
  onOpen,
}: {
  readonly sizing: Sizing;
  readonly door: SizingDoor;
  readonly open: string | null;
  readonly onOpen: (unit: SubjectRefCode) => void;
}) {
  const [system, setSystem] = useState<string | null>(null);
  const nodes = useMemo(
    () => [
      ...sizing.units.map((unit) => ({ key: unit.subject, item: { kind: "unit", unit } as Row })),
      ...sizing.systems
        .filter(({ units }) => !units.length)
        .map((system) => ({ key: system.id, item: { kind: "system", system } as Row })),
    ],
    [sizing],
  );
  const picked = sizing.systems.find(({ id, units }) => id === system && !units.length);
  const list = useCollection<Row>({
    nodes,
    text: nameOf,
    fields: FIELDS,
    subject: (row) => (row.kind === "unit" ? row.unit.subject : row.system.id),
    selected: useMemo(() => new Set([picked?.id ?? open ?? ""]), [picked, open]),
    onPick: (key) => {
      const unit = sizing.units.find(({ subject }) => subject === key);
      setSystem(unit ? null : key);
      if (unit) onOpen(unit.subject);
    },
  });
  const columns: readonly Column<Row>[] = [
    { field: "unit", width: "8rem", cell: nameOf },
    { field: "report system", width: "8rem", cell: systemsOf },
    { field: "state", width: "11rem", cell: stateOf },
    ...LINES.map(
      (line): Column<Row> => ({
        field: LINE_LABEL[line].toLowerCase(),
        width: "5.5rem",
        align: "end",
        cell: (row) => {
          if (row.kind === "system") return null;
          const at = row.unit.lines.find((each) => each.line === line)!;
          return (
            <span data-tone={at.short ? "caution" : undefined}>
              {at.percent === null ? "" : percent(at.percent)}
            </span>
          );
        },
      }),
    ),
  ];
  const { fileName, mark } = sizing.report;
  return (
    <section aria-label="Units" className="flex h-full flex-col gap-1">
      <div className="grid gap-1 px-gutter">
        {fileName && (
          <p>
            Loads from {fileName} · <strong>{mark}</strong>
          </p>
        )}
        <Says of={sizing.says} href={door.settingsHref} />
        {picked && (
          <div className="grid gap-1" role="group" aria-label={`System ${picked.label}`}>
            <Says of={picked.says} href={door.settingsHref} />
            <p>{PLACE}</p>
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1">
        <Table
          of={list}
          label="Placed units and report systems"
          columns={columns}
          search={{ label: "Find a unit", placeholder: "Find a unit" }}
          empty={
            <Empty story="scope" exit={PLACE}>
              No mechanical equipment is placed in this model
            </Empty>
          }
        />
      </div>
    </section>
  );
}

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <fieldset className="grid justify-items-start gap-1">
    <legend className="font-strong">{title}</legend>
    {children}
  </fieldset>
);
const Grid = ({ heads, rows }: { heads: readonly string[]; rows: readonly ReactNode[][] }) => (
  <table className="w-full">
    <thead>
      <tr>
        {heads.map((head, at) => (
          <th key={head} scope="col" className={at ? "px-1 text-end" : "text-start"}>
            {head}
          </th>
        ))}
      </tr>
    </thead>
    <tbody>
      {rows.map((cells, row) => (
        <tr key={row} className="border-t border-line align-baseline">
          {cells.map((cell, at) =>
            at ? (
              <td key={at} className="px-1 text-end">
                {cell}
              </td>
            ) : (
              <th key={at} scope="row" className="text-start">
                {cell}
              </th>
            ),
          )}
        </tr>
      ))}
    </tbody>
  </table>
);

const CONDITIONS = [
  ["outdoorDb", "°F"],
  ["enteringDb", "°F"],
  ["enteringWb", "°F"],
  ["airflow", "cfm"],
  ["heatingOutdoorDb", "°F"],
] as const;

export function SizingUnitPane({
  unit,
  sizing,
  door,
}: {
  readonly unit: SizingUnit;
  readonly sizing: Sizing;
  readonly door: SizingDoor;
}) {
  const model = useRef<HTMLSpanElement>(null);
  const [said, setSaid] = useState<Outcome | null>(null);
  const [why, setWhy] = useState("");
  const [instead, setInstead] = useState({ load: "sensible" as LoadLine, value: "", why: "" });
  const { subject, name, match, choice, review, recorded, against } = unit;
  const at = { target: door.target };
  const record = async (...asked: Parameters<SizingDoor["record"]>) => {
    const outcome = await door.record(...asked);
    setSaid(outcome?.kind === "ok" ? { kind: "advisory", text: SAID[asked[0]] } : outcome);
    if (outcome?.kind === "ok") setWhy("");
    return outcome;
  };
  const stageMatch = async (role: Role, systems: readonly { id: string; label: string }[]) =>
    setSaid(
      (await door.cell("match", subject).commit(systems.length ? { role, systems } : null)) ?? null,
    );
  const cell = (id: ChoiceCell, props: Omit<CellProps, keyof StagedCell | "label" | "value">) => {
    const { label } = product.cells[id];
    const value =
      id === "model"
        ? choice.model
        : id === "sourcePath"
          ? choice.source?.label
          : id === "sourcePage"
            ? choice.source?.page
            : id in choice.at
              ? choice.at[id as keyof typeof choice.at]
              : choice.capacity[id as LoadLine];
    const { staged, commit, ...held } = door.cell(id, subject);
    return (
      <Cell
        label={`${label} of ${name}`}
        value={value}
        staged={choice.staged[id] ? staged : undefined}
        {...held}
        {...props}
        commit={(value) => {
          setSaid(null);
          return commit(value);
        }}
      />
    );
  };
  const role = match?.role ?? "indoor";
  const systems = match?.systems ?? [];
  const stagedMatch = !!match?.staged;
  const edited = Object.keys(choice.staged).length > 0;
  const select = (reason: string) =>
    against &&
    void record("sizing.select", { unit: subject, against, why: reason, saw: unit.selectionSaw });
  const withdraw = (
    key: Parameters<typeof sizingDecision>,
    label: string,
    saw: readonly string[],
  ) =>
    void record("decisions.record", {
      decision: { kind: "withdrawal", key: sizingDecision(...key), label, why: "" },
      saw: [...saw],
    });
  const withdrawChoice = (
    <Button
      kind="quiet"
      label="Withdraw"
      refusal={door.refusal}
      onPress={() => withdraw(["selection", subject], `Equipment for ${name}`, unit.selectionSaw)}
    />
  );
  const again = recorded && review?.state !== "unchanged";
  const limitsOf = (line: (typeof LINES)[number]) => sizing.settings.limits[line];

  return (
    <section aria-label={name} className="grid gap-gutter">
      <div>
        <p>
          <strong>{name}</strong> · {[unit.type, unit.level].filter(Boolean).join(" · ")}
        </p>
        <p>{unit.state}</p>
        {said && <OutcomeLine {...said} />}
      </div>
      {unit.says.length > 0 && (
        <div className="grid gap-1" role="group" aria-label="What to know">
          <Says of={unit.says} href={door.settingsHref} />
        </div>
      )}

      {again && (
        <Group title={review?.state === "changed" ? "Look at this choice again" : "Can't check"}>
          {review?.state === "changed" ? (
            <>
              <p data-tone="caution">
                The load report changed after this choice was recorded. The choice was not changed.
              </p>
              <Grid
                heads={["Btu/h", "Recorded", "Now", "Capacity"]}
                rows={unit.lines.map((line) => [
                  LINE_LABEL[line.line],
                  shown(line.recorded),
                  shown(line.load),
                  shown(line.capacity),
                ])}
              />
              <ul>
                {review.changes.map(({ label, field, recorded, current }, index) => (
                  <li key={index}>
                    {field === "covered"
                      ? `${label} ${current.value ? "was added" : "was removed"}`
                      : `${label}, ${field}: ${shown(recorded.value) === "—" ? String(recorded.value) : shown(recorded.value)} → ${shown(current.value) === "—" ? String(current.value) : shown(current.value)}`}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>{review?.state === "cant-check" && review.reason}</p>
          )}
          <span className="inline-flex flex-wrap gap-1">
            <Button
              label="Keep this choice"
              refusal={
                door.refusal ?? (edited ? "Clear or record the staged values first." : unit.refusal)
              }
              onPress={() => select(recorded.why)}
            />
            <Button
              label="Choose other equipment"
              kind="quiet"
              refusal={door.refusal}
              onPress={() => {
                const input = model.current?.querySelector("input");
                input?.focus();
                input?.click();
              }}
            />
            {withdrawChoice}
          </span>
        </Group>
      )}

      <Group title="Report systems">
        <Switcher<Role>
          label={`What ${name} serves`}
          value={role}
          options={[
            { value: "indoor", label: "Indoor unit" },
            { value: "outdoor", label: "Outdoor unit" },
          ]}
          onChange={(next) => systems.length > 0 && void stageMatch(next, systems)}
        />
        {systems.map(({ id, label }) => (
          <span key={id} className="inline-flex items-center gap-1">
            {label}
            <Button
              kind="quiet"
              label={`Remove ${label}`}
              refusal={door.refusal}
              onPress={() =>
                void stageMatch(
                  role,
                  systems.filter((system) => system.id !== id),
                )
              }
            >
              ×
            </Button>
          </span>
        ))}
        <span className="inline-flex flex-wrap items-center gap-1">
          <select
            aria-label={`Add a report system to ${name}`}
            value=""
            disabled={!!door.refusal || !sizing.systems.length}
            onChange={(event) => {
              const added = sizing.systems.find(({ id }) => id === event.target.value);
              if (added) void stageMatch(role, [...systems, { id: added.id, label: added.label }]);
            }}
          >
            <option value="">Add a report system…</option>
            {sizing.systems
              .filter(({ id }) => !systems.some((system) => system.id === id))
              .map(({ id, label, units }) => (
                <option key={id} value={id}>
                  {label}
                  {units.length ? " · already matched" : ""}
                </option>
              ))}
          </select>
          {unit.proposed && (
            <Button
              label={`Use ${unit.proposed.systems[0]!.label}, which this unit's mark names`}
              refusal={door.refusal}
              onPress={() => void stageMatch("indoor", unit.proposed!.systems)}
            />
          )}
          {stagedMatch && (
            <Button
              label="Record this match"
              refusal={door.refusal}
              onPress={() =>
                void record("sizing.match", {
                  unit: subject,
                  role,
                  systems: systems.map(({ id }) => id),
                  saw: unit.matchSaw,
                })
              }
            />
          )}
          {unit.matchSaw.length > 0 && !stagedMatch && (
            <Button
              kind="quiet"
              label="Withdraw this match"
              refusal={door.refusal}
              onPress={() =>
                withdraw(["unit-match", subject], `Report systems for ${name}`, unit.matchSaw)
              }
            />
          )}
        </span>
        {unit.rooms.length > 0 && <p>Rooms: {unit.rooms.join(", ")}</p>}
      </Group>

      <Group title="Capacity against load">
        {sizing.report.mark && <p>Loads: {sizing.report.mark}</p>}
        <Grid
          heads={["Btu/h", "Load", "Capacity", "% of load", ""]}
          rows={unit.lines.map((line) => {
            const { low, high } = limitsOf(line.line);
            return [
              LINE_LABEL[line.line],
              <Fragment key="load">
                {shown(line.load)}
                {line.override && (
                  <p className="text-ink-2">set here; the report gives {shown(line.printed)}</p>
                )}
                {line.other && (
                  <p className="text-ink-2">
                    {line.other.method} {shown(line.other.load)}
                    {line.other.percent !== null && ` · ${line.other.percent}%`}
                  </p>
                )}
              </Fragment>,
              line.line === "totalCooling"
                ? shown(line.capacity)
                : cell(line.line, {
                    parse: capacityOf,
                    format: (v) => (v == null ? "" : shown(v)),
                  }),
              percent(line.percent),
              <Fragment key="said">
                {line.short && <p data-tone="caution">Short by {whole(line.short)} Btu/h</p>}
                {line.limit === "below" && <p data-tone="caution">Below your limit of {low}%</p>}
                {line.limit === "above" && <p data-tone="caution">Above your limit of {high}%</p>}
                {line.limit === "within" && (
                  <p>
                    Within your limits, {low}% to {high}%
                  </p>
                )}
              </Fragment>,
            ];
          })}
        />
        {unit.calculated && (
          <p>
            <strong>{unit.calculated.label}</strong>, for comparison only:{" "}
            {LOADS.map((line) => `${line} ${shown(unit.calculated!.loads[line])}`).join(" · ")}{" "}
            Btu/h
          </p>
        )}
        {unit.lines.map(
          ({ line, override, overrideSaw, load }) =>
            override && (
              <p key={line}>
                {LINE_LABEL[line]} is sized against {shown(override.value)} Btu/h: {override.why}.{" "}
                {override.recordedBy}
                {override.review.state === "changed" && (
                  <span data-tone="caution"> The report changed after this was recorded.</span>
                )}{" "}
                <Button
                  kind="quiet"
                  label={`Use the report's ${LINE_LABEL[line].toLowerCase()} load`}
                  refusal={door.refusal ?? (load === null ? "The report can't be read." : null)}
                  onPress={() =>
                    withdraw(
                      ["override", subject, line as LoadLine],
                      `${LINE_LABEL[line]} load for ${name}`,
                      overrideSaw,
                    )
                  }
                />
              </p>
            ),
        )}
        <details>
          <summary>Use a different load than the report</summary>
          <span className="inline-flex flex-wrap items-center gap-1">
            <Switcher<LoadLine>
              label="Load to change"
              value={instead.load}
              options={LOADS.map((value) => ({ value, label: LINE_LABEL[value] }))}
              onChange={(load) => setInstead({ ...instead, load })}
            />
            <input
              aria-label="Load to size against, Btu/h"
              placeholder="Btu/h"
              value={instead.value}
              onChange={(event) => setInstead({ ...instead, value: event.target.value })}
            />
            <input
              aria-label="Why this load"
              placeholder="Why"
              value={instead.why}
              onChange={(event) => setInstead({ ...instead, why: event.target.value })}
            />
            <Button
              label="Record this load"
              refusal={
                door.refusal ??
                (!instead.why.trim()
                  ? "Say why first."
                  : !((numberOf(instead.value) ?? -1) >= 0)
                    ? "Enter the load in Btu/h."
                    : null)
              }
              onPress={() =>
                void record("sizing.override", {
                  unit: subject,
                  load: instead.load,
                  value: numberOf(instead.value)!,
                  why: instead.why,
                  saw: unit.lines.find(({ line }) => line === instead.load)!.overrideSaw,
                })
              }
            />
          </span>
        </details>
      </Group>

      <Group title="Equipment">
        <span ref={model}>{cell("model", { placeholder: "Model", parse: textOf })}</span>
        <p className="text-ink-2">Capacity is stated at:</p>
        {CONDITIONS.map(([id, unitOf]) => (
          <span key={id} className="inline-flex items-center gap-1">
            {product.cells[id].label}
            {cell(id, { unit: unitOf, parse: numberOf })}
          </span>
        ))}
        <span className="inline-flex flex-wrap items-center gap-1">
          {cell("sourcePath", { placeholder: "Path of the cut sheet", parse: textOf })}
          {cell("sourcePage", { placeholder: "Page", parse: numberOf })}
        </span>
        {recorded && (
          <p>
            Recorded: {recorded.model}, by {recorded.recordedBy} on{" "}
            {new Date(recorded.recordedAt).toLocaleDateString()}
            {recorded.why && `: ${recorded.why}`}{" "}
            <span className="inline-flex flex-wrap gap-1">
              <Citations of={recorded.citations} at={at} />
            </span>
          </p>
        )}
        <span className="inline-flex flex-wrap items-center gap-1">
          <input
            aria-label={`Why this equipment for ${name}`}
            placeholder="Why (optional)"
            value={why}
            onChange={(event) => setWhy(event.target.value)}
          />
          <Button
            label="Record this choice"
            refusal={
              door.refusal ??
              unit.refusal ??
              (recorded && !edited && review?.state === "unchanged"
                ? "This choice is already recorded."
                : null)
            }
            onPress={() => select(why)}
          />
          {recorded && !again && withdrawChoice}
        </span>
      </Group>
    </section>
  );
}

export function SizingWrite({ sizing, door }: { sizing: Sizing; door: SizingDoor }) {
  return (
    <section aria-label="Write" className="grid gap-1">
      <p>
        Pe does not write sizing values to Revit yet. Choices are recorded in the project folder.
      </p>
      <p>
        Parameters named in{" "}
        <a href={door.settingsHref} className="underline">
          Settings
        </a>
        :
      </p>
      <Grid
        heads={["Value", "Parameter"]}
        rows={Object.entries(WRITTEN).map(([key, label]) => [
          label,
          sizing.settings.parameters[key as keyof typeof WRITTEN] ?? "none chosen",
        ])}
      />
    </section>
  );
}
