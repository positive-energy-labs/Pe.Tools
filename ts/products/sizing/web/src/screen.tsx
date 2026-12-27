import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import type { decisionsCommands, ExecutionTarget } from "@pe/host-contracts/agent";
import type { SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import {
  CONDITIONS,
  LINE_LABEL,
  LINES,
  LOADS,
  product,
  sizingDecision,
  WRITTEN,
  type ChoiceCell,
  type Finding,
  type LoadLine,
  type Sizing,
  type SizingUnit,
} from "@pe/sizing-contract/product";
import { Table, useCollection, type Column } from "@pe/ui/list";
import {
  Button,
  type ButtonProps,
  Cell,
  Empty,
  Input,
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

const Go = ({ href, children }: { href: string; children: string }) => (
  <a href={href} className="underline">
    {children}
  </a>
);
const Together = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex flex-wrap items-center gap-1">{children}</span>
);
function Findings({ of, door }: { of: readonly Finding[]; door: SizingDoor }) {
  return of.map(({ title, text, fix }) => (
    <p key={(title ?? "") + text} data-tone={fix === "review" ? "caution" : undefined}>
      {title && <strong>{title} </strong>}
      {text} {fix === "settings" && <Go href={door.settingsHref}>Settings</Go>}
      {fix === "rooms" && <Go href="/rooms">Rooms</Go>}
    </p>
  ));
}

type Row =
  | { readonly kind: "unit"; readonly unit: SizingUnit }
  | { readonly kind: "system"; readonly system: System };
const nameOf = (row: Row) => (row.kind === "unit" ? row.unit.name : "—");
const stateOf = (row: Row) => (row.kind === "unit" ? row.unit : row.system).state ?? "";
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
        .filter(({ state }) => state)
        .map((system) => ({ key: system.id, item: { kind: "system", system } as Row })),
    ],
    [sizing],
  );
  const picked = sizing.systems.find(({ id, state }) => id === system && state);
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
        <Findings of={sizing.findings} door={door} />
        {picked && (
          <div className="grid gap-1" role="group" aria-label={`System ${picked.label}`}>
            <Findings of={picked.findings} door={door} />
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
  const { subject, name, match, choice, recorded, against } = unit;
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
    const { staged, commit, ...held } = door.cell(id, subject);
    return (
      <Cell
        label={`${label} of ${name}`}
        value={choice.values[id]}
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
  const press = (
    label: string,
    onPress: () => void,
    { refusal, ...props }: Partial<ButtonProps> = {},
  ) => <Button {...props} label={label} refusal={door.refusal ?? refusal} onPress={onPress} />;
  const withdrawChoice =
    recorded &&
    press(
      "Withdraw",
      () => withdraw(["selection", subject], `Equipment for ${name}`, unit.selectionSaw),
      { kind: "quiet" },
    );
  const again = recorded && unit.findings.some(({ fix }) => fix === "review");

  return (
    <section aria-label={name} className="grid gap-gutter">
      <div>
        <p>
          <strong>{name}</strong> · {[unit.type, unit.level].filter(Boolean).join(" · ")}
        </p>
        <p>{unit.state}</p>
        {said && <OutcomeLine {...said} />}
      </div>
      <div className="grid gap-1" role="group" aria-label="What to know">
        <Findings of={unit.findings} door={door} />
      </div>
      {again && (
        <Group title="Look at this choice again">
          <Together>
            {press("Keep this choice", () => select(recorded.why), { refusal: unit.refusal })}
            {press(
              "Choose other equipment",
              () => {
                const input = model.current?.querySelector("input");
                input?.focus();
                input?.click();
              },
              { kind: "quiet" },
            )}
            {withdrawChoice}
          </Together>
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
          <Together key={id}>
            {label}
            {press(
              `Remove ${label}`,
              () =>
                void stageMatch(
                  role,
                  systems.filter((system) => system.id !== id),
                ),
              { kind: "quiet", children: "×" },
            )}
          </Together>
        ))}
        <Together>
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
          {unit.proposed &&
            press(
              `Use ${unit.proposed.systems[0]!.label}, which this unit's mark names`,
              () => void stageMatch("indoor", unit.proposed!.systems),
            )}
          {stagedMatch &&
            press(
              "Record this match",
              () =>
                void record("sizing.match", {
                  unit: subject,
                  role,
                  systems: systems.map(({ id }) => id),
                  saw: unit.matchSaw,
                }),
            )}
          {unit.matchSaw.length > 0 &&
            !stagedMatch &&
            press(
              "Withdraw this match",
              () => withdraw(["unit-match", subject], `Report systems for ${name}`, unit.matchSaw),
              { kind: "quiet" },
            )}
        </Together>
        {unit.rooms.length > 0 && <p>Rooms: {unit.rooms.join(", ")}</p>}
      </Group>

      <Group title="Capacity against load">
        {sizing.report.mark && <p>Loads: {sizing.report.mark}</p>}
        <Grid
          heads={["Btu/h", "Load", ...(recorded ? ["Recorded"] : []), "Capacity", "% of load", ""]}
          rows={unit.lines.map((line) => {
            const { low, high } = sizing.settings.limits[line.line];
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
              ...(recorded ? [shown(line.recorded)] : []),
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
                {override.recordedBy}{" "}
                {press(
                  `Use the report's ${LINE_LABEL[line].toLowerCase()} load`,
                  () =>
                    withdraw(
                      ["override", subject, line as LoadLine],
                      `${LINE_LABEL[line]} load for ${name}`,
                      overrideSaw,
                    ),
                  { kind: "quiet", refusal: load === null ? "The report can't be read." : null },
                )}
              </p>
            ),
        )}
        <details>
          <summary>Use a different load than the report</summary>
          <Together>
            <Switcher<LoadLine>
              label="Load to change"
              value={instead.load}
              options={LOADS.map((value) => ({ value, label: LINE_LABEL[value] }))}
              onChange={(load) => setInstead({ ...instead, load })}
            />
            <Input
              aria-label="Load to size against, Btu/h"
              placeholder="Btu/h"
              value={instead.value}
              onChange={({ target }) => setInstead({ ...instead, value: target.value })}
            />
            <Input
              aria-label="Why this load"
              placeholder="Why"
              value={instead.why}
              onChange={({ target }) => setInstead({ ...instead, why: target.value })}
            />
            {press(
              "Record this load",
              () =>
                void record("sizing.override", {
                  unit: subject,
                  load: instead.load,
                  value: numberOf(instead.value)!,
                  why: instead.why,
                  saw: unit.lines.find(({ line }) => line === instead.load)!.overrideSaw,
                }),
              {
                refusal: !instead.why.trim()
                  ? "Say why first."
                  : (numberOf(instead.value) ?? -1) >= 0
                    ? null
                    : "Enter the load in Btu/h.",
              },
            )}
          </Together>
        </details>
      </Group>

      <Group title="Equipment">
        <span ref={model}>{cell("model", { placeholder: "Model", parse: textOf })}</span>
        <p className="text-ink-2">Capacity is stated at:</p>
        {CONDITIONS.map((id) => (
          <Together key={id}>
            {product.cells[id].label}
            {cell(id, { unit: product.cells[id].domain.unit, parse: numberOf })}
          </Together>
        ))}
        <Together>
          {cell("sourcePath", { placeholder: "Path of the cut sheet", parse: textOf })}
          {cell("sourcePage", { placeholder: "Page", parse: numberOf })}
        </Together>
        {recorded && (
          <p>
            Recorded: {recorded.model}, by {recorded.recordedBy} on{" "}
            {new Date(recorded.recordedAt).toLocaleDateString()}
            {recorded.why && `: ${recorded.why}`}{" "}
            <Together>
              <Citations of={recorded.citations} at={{ target: door.target }} />
            </Together>
          </p>
        )}
        <Together>
          <Input
            aria-label={`Why this equipment for ${name}`}
            placeholder="Why (optional)"
            value={why}
            onChange={({ target }) => setWhy(target.value)}
          />
          {press("Record this choice", () => select(why), { refusal: unit.refusal })}
          {!again && withdrawChoice}
        </Together>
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
        Parameters named in <Go href={door.settingsHref}>Settings</Go>:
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
