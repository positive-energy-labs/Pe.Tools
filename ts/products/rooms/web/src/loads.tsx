import { useMemo } from "react";
import type { z } from "zod";
import { CALCULATED_MARK } from "@pe/loads-contract/calculated-loads";
import { product, SUPPLY } from "@pe/rooms-contract/product";
import { Table, useCollection, type Column } from "@pe/ui/list";
import { Chip, OutcomeLine } from "@pe/ui/write";

const { reads } = product.routes.rooms;
type House = z.output<typeof reads.house.output>["value"];
export type ReportChanges = z.output<typeof reads.reportChanges.output>["value"];
export type Loads = z.output<typeof reads.loads.output>["value"];
type Side = NonNullable<Loads["imported"]>;
type Earlier = ReportChanges["earlier"][number];
type Values = Side["building"];

const FIELD_WORDS: Readonly<Record<string, string>> = {
  CFMSupplyActual: `${SUPPLY.CFMSupplyActual} airflow`,
  CFMSupplyCooling: `${SUPPLY.CFMSupplyCooling} airflow`,
  CFMSupplyHeating: `${SUPPLY.CFMSupplyHeating} airflow`,
  RegistersCalculated: "registers",
  VentilationCFM: "ventilation",
  PeopleNumber: "people",
  LightingWatts: "lighting",
  EquipmentSensible: "equipment sensible",
  EquipmentLatent: "equipment latent",
  System: "system",
};
const amount = (held: Values[string] | undefined) =>
  typeof held?.value === "number"
    ? held.value.toLocaleString("en-US", { maximumFractionDigits: 1 })
    : null;
const said = (held: Values[string]) =>
  [amount(held) ?? held.value ?? "blank", held.value !== null && held.unit]
    .filter(Boolean)
    .join(" ");

interface ChangeRow {
  readonly key: string;
  readonly room: string;
  readonly here: string;
  readonly what: string;
  readonly was: string;
  readonly now: string;
}
const COLUMNS: readonly Column<ChangeRow>[] = [
  { field: "report room", width: "minmax(10rem, 1fr)", cell: (row) => row.room },
  { field: "change", width: "10rem", cell: (row) => row.what },
  { field: "was", width: "minmax(7rem, auto)", align: "end", cell: (row) => row.was },
  { field: "now", width: "minmax(7rem, auto)", align: "end", cell: (row) => row.now },
  { field: "in this model", width: "minmax(12rem, 1fr)", cell: (row) => row.here },
];

function changeRows({ changes, acceptedFor }: Earlier, house: House): ChangeRow[] {
  const waiting = new Set<string>(acceptedFor);
  return changes.flatMap(({ id, label, was, kind, fields }) => {
    const here =
      house.rooms
        .filter(({ parts }) => parts.some((part) => part.id === id))
        .map(({ name, subject }) => `${name}${waiting.has(subject) ? " · needs review" : ""}`)
        .join(", ") || "not matched";
    const row = (what: string, before: string, now: string) => ({
      key: `${id}:${what}`,
      room: label,
      here,
      what,
      was: before,
      now,
    });
    if (kind !== "changed")
      return [kind === "added" ? row(kind, "—", "in the report") : row(kind, "in the report", "—")];
    return [
      ...(was === label ? [] : [row("renamed", was, label)]),
      ...fields.map(({ field, recorded, current }) =>
        row(FIELD_WORDS[field] ?? field, said(recorded), said(current)),
      ),
    ];
  });
}

function Revision({ of, house }: { readonly of: Earlier; readonly house: House }) {
  const nodes = useMemo(
    () => changeRows(of, house).map((item) => ({ key: item.key, item })),
    [of, house],
  );
  const list = useCollection({ nodes, text: (row) => `${row.room} ${row.here}`, onPick: () => {} });
  const count = (kind: string) => of.changes.filter((change) => change.kind === kind).length;
  const waiting = new Set<string>(of.acceptedFor);
  const names = house.rooms.filter(({ subject }) => waiting.has(subject));
  return (
    <div className="grid gap-1">
      <p>
        Airflow accepted for{" "}
        {names.length > 5 ? `${names.length} rooms` : names.map(({ name }) => name).join(", ")} is
        from the earlier {of.fileName}{" "}
        <span className="font-mono text-ink-2">{of.sha256.slice(0, 7)}</span>
        {!of.error &&
          ` · ${["changed", "added", "removed"].map((kind) => `${count(kind)} ${kind}`).join(", ")}`}
      </p>
      {of.error ? (
        <OutcomeLine
          kind="refused"
          text={`The earlier report cannot be compared, so its changes are unknown: ${of.error}`}
        />
      ) : (
        of.changes.length > 0 && (
          <Table
            of={list}
            label={`Changes since ${of.fileName} ${of.sha256.slice(0, 7)}`}
            columns={COLUMNS}
            search={{ label: "Find a changed room", placeholder: "Find a changed room" }}
          />
        )
      )}
    </div>
  );
}

export function earlierHere(changes: ReportChanges | undefined, house: House) {
  const here = new Set<string>(house.rooms.map(({ subject }) => subject));
  return (changes?.earlier ?? []).filter(({ acceptedFor }) =>
    acceptedFor.some((id) => here.has(id)),
  );
}

export function ReportChangesSection({
  changes,
  house,
}: {
  readonly changes: ReportChanges;
  readonly house: House;
}) {
  const earlier = earlierHere(changes, house);
  if (!earlier.length) return null;
  return (
    <section aria-label="Report changes" className="grid gap-1">
      <p>
        <strong>Report changes</strong> up to {changes.fileName ?? "no report"}{" "}
        <span className="font-mono text-ink-2">{changes.sha256?.slice(0, 7)}</span>
      </p>
      {earlier.map((of) => (
        <Revision key={of.sha256} of={of} house={house} />
      ))}
    </section>
  );
}

function LoadsSide({ side }: { readonly side: Side }) {
  const calculated = side.mark === CALCULATED_MARK;
  const total = [side.building.BuildingHeatingLoad, side.building.BuildingCoolingLoadNet].map(
    amount,
  );
  const numbers = (values: Values) => {
    const method = values.CalculatedPeakMethodForSystem?.value === true ? "Peak" : "Average";
    return [
      values.CalculatedHeatingLoad,
      values[`CalculatedCoolingSensibleLoad${method}`],
      values[`CalculatedCoolingLatentLoad${method}`],
    ].map((held) => amount(held) ?? "—");
  };
  return (
    <section aria-label={side.mark} className="grid content-start gap-1">
      <p>
        <Chip {...(calculated && { tone: "caution", dashed: true })}>{side.mark}</Chip>{" "}
        {side.fileName}
      </p>
      {side.error ? (
        <OutcomeLine kind="refused" text={side.error} />
      ) : (
        <table>
          <thead className="text-ink-2">
            <tr>
              {["Btu/h", "heating", "sensible", "latent"].map((head, index) => (
                <th key={head} scope="col" className={`px-1 ${index ? "text-end" : "text-left"}`}>
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {side.systems.map(({ id, label, values }) => (
              <tr key={id}>
                <th scope="row" className="px-1 text-left">
                  {label}
                </th>
                {numbers(values).map((value, index) => (
                  <td key={index} className="px-1 text-end font-mono">
                    {value}
                  </td>
                ))}
              </tr>
            ))}
            {total.some(Boolean) && (
              <tr className="border-t border-line">
                <th scope="row" className="px-1 text-left">
                  Whole building
                </th>
                <td className="px-1 text-end font-mono">{total[0] ?? "—"}</td>
                <td colSpan={2} className="px-1 text-end font-mono">
                  {total[1] ?? "—"} net cooling
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function LoadsBeside({ loads: { imported, calculated } }: { readonly loads: Loads }) {
  return calculated ? (
    <div className="flex flex-wrap gap-8">
      {imported && <LoadsSide side={imported} />}
      <LoadsSide side={calculated} />
    </div>
  ) : null;
}
