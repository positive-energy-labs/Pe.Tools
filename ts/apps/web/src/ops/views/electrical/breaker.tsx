import type { ReactNode } from "react";
import { useHint } from "@pe/ui/overlay";
import { Provenance, Section } from "@pe/ui/pane";
import { Empty } from "@pe/ui/write";
import { OpTable } from "#/ops/primitives";
import {
  asNumber,
  asRecord,
  asRecords,
  asString,
  Issues,
  type OpViewProps,
  UnrecognizedShape,
} from "#/ops/registry";

type Rec = Record<string, unknown>;

function joinNonEmpty(parts: (string | undefined)[], sep = " · "): string {
  return parts.filter((p): p is string => Boolean(p && p.trim())).join(sep);
}

const MonoAside = ({ children }: { children: ReactNode }) => (
  <span className="font-mono text-ink-2">{children}</span>
);

type BreakerCell = { num: number; load?: string; trip?: string; poles?: string };

const CKT_HEADER = /ckt|cct|circuit|^no\.?$|^#$/i;

function extractBreakerCells(body: Rec): BreakerCell[] | undefined {
  const rows = asRecords(body.rows).filter((row) => row.isCircuitTableRow === true);
  const slots: BreakerCell[] = [];
  const seen = new Set<number>();
  for (const row of rows) {
    const cells = asRecords(row.cells)
      .slice()
      .sort((a, b) => (asNumber(a.columnNumber) ?? 0) - (asNumber(b.columnNumber) ?? 0));
    const numberIndexes: number[] = [];
    cells.forEach((cell, i) => {
      const textValue = asString(cell.displayText)?.trim() ?? "";
      if (!/^\d{1,3}$/.test(textValue)) return;
      const header = asString(cell.columnHeaderText) ?? "";
      if (asNumber(cell.circuitId) !== undefined || CKT_HEADER.test(header)) numberIndexes.push(i);
    });
    for (const i of numberIndexes) {
      const num = Number.parseInt(asString(cells[i]?.displayText) ?? "", 10);
      if (!Number.isFinite(num) || seen.has(num)) continue;
      const dir = i < cells.length / 2 ? 1 : -1;
      let load: string | undefined;
      let trip: string | undefined;
      let poles: string | undefined;
      let firstText: string | undefined;
      for (let j = i + dir; j >= 0 && j < cells.length; j += dir) {
        const cell = cells[j];
        if (!cell) break;
        const header = asString(cell.columnHeaderText) ?? "";
        if (CKT_HEADER.test(header) && numberIndexes.includes(j)) break; // crossed the spine
        const textValue = asString(cell.displayText)?.trim();
        if (!textValue) continue;
        if (!load && /load|descr|name/i.test(header)) load = textValue;
        else if (!trip && /trip|breaker|amp|rating/i.test(header)) trip = textValue;
        else if (!poles && /pole/i.test(header)) poles = textValue;
        else if (!firstText && !/^[\d.,/-]+$/.test(textValue)) firstText = textValue;
      }
      seen.add(num);
      slots.push({ num, load: load ?? firstText, trip, poles });
    }
  }
  return slots.length >= 2 ? slots : undefined;
}

function BreakerHalf({ slot, side }: { slot: BreakerCell | undefined; side: "left" | "right" }) {
  const gutter = (
    <span
      className={`w-[34px] shrink-0 px-1.5 py-1 ${side === "left" ? "text-right" : "text-left"}`}
    >
      {slot?.num ?? ""}
    </span>
  );
  const facts = slot && (slot.trip || slot.poles) && (
    <span className="shrink-0 px-1">
      {joinNonEmpty([slot.trip, slot.poles ? `${slot.poles}P` : undefined], "/")}
    </span>
  );
  const load = (
    <span
      {...useHint(slot?.load)}
      className={`min-w-0 flex-1 truncate px-1.5 py-1 ${side === "right" ? "text-right" : ""}`}
    >
      {slot ? (slot.load ?? "—") : ""}
    </span>
  );
  const inner =
    side === "left" ? (
      <>
        {gutter}
        {load}
        {facts}
      </>
    ) : (
      <>
        {facts}
        {load}
        {gutter}
      </>
    );
  return <div className="flex min-w-0 items-center border-b border-line">{inner}</div>;
}

function Panelboard({ slots }: { slots: BreakerCell[] }) {
  const odds = slots.filter((s) => s.num % 2 === 1).sort((a, b) => a.num - b.num);
  const evens = slots.filter((s) => s.num % 2 === 0).sort((a, b) => a.num - b.num);
  const rowCount = Math.max(odds.length, evens.length);
  return (
    <div>
      {Array.from({ length: rowCount }, (_, i) => (
        <div key={i} className="grid grid-cols-2">
          <BreakerHalf slot={odds[i]} side="left" />
          <BreakerHalf slot={evens[i]} side="right" />
        </div>
      ))}
    </div>
  );
}

function SectionGrid({ section }: { section: Rec }) {
  const rows = asRecords(section.rows);
  if (rows.length === 0) return null;
  const columnNumbers = [
    ...new Set(
      rows.flatMap((row) => asRecords(row.cells).map((cell) => asNumber(cell.columnNumber) ?? 0)),
    ),
  ].sort((a, b) => a - b);
  const headers = new Map<number, string>();
  for (const row of rows) {
    for (const cell of asRecords(row.cells)) {
      const col = asNumber(cell.columnNumber);
      const header = asString(cell.columnHeaderText);
      if (col !== undefined && header && !headers.has(col)) headers.set(col, header);
    }
  }
  const columns = columnNumbers.map((col) => ({
    field: String(col),
    label: headers.get(col) ?? `c${col}`,
    value: (row: Rec) => {
      const cell = asRecords(row.cells).find((c) => asNumber(c.columnNumber) === col);
      return cell && cell.isBlank !== true ? (asString(cell.displayText) ?? "") : "";
    },
  }));
  return (
    <OpTable
      label="panel schedule cells"
      columns={columns}
      rows={rows}
      rowKey={(row) => String(asNumber(row.rowNumber) ?? rows.indexOf(row))}
    />
  );
}

function SectionLines({ section }: { section: Rec }) {
  const lines = asRecords(section.rows)
    .map((row) =>
      asRecords(row.cells)
        .filter(
          (cell) => cell.isBlank !== true && (asString(cell.displayText)?.trim() ?? "") !== "",
        )
        .map((cell) => asString(cell.displayText)?.trim())
        .join("  "),
    )
    .filter((line) => line !== "");
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5 px-2 py-1.5">
      {lines.map((line, i) => (
        <MonoAside key={i}>{line}</MonoAside>
      ))}
    </div>
  );
}

function PanelScheduleCard({ entry }: { entry: Rec }) {
  const sections = asRecords(entry.sections);
  const header = sections.find((s) => asString(s.sectionType) === "Header");
  const body = sections.find((s) => asString(s.sectionType) === "Body");
  const summary = sections.find((s) => asString(s.sectionType) === "Summary");
  const footer = sections.find((s) => asString(s.sectionType) === "Footer");
  const slots = body ? extractBreakerCells(body) : undefined;
  const panelName = asString(entry.panelName) ?? asString(entry.scheduleName) ?? "(unnamed panel)";
  return (
    <article className="min-w-0">
      <div data-ground="recess" className="flex items-baseline justify-between gap-2 px-2 py-1.5">
        <h3 {...useHint(panelName)} className="truncate font-strong">
          {panelName}
        </h3>
        <MonoAside>
          {joinNonEmpty([
            asString(entry.scheduleName),
            asString(entry.templateName),
            asString(entry.panelScheduleType),
          ])}
        </MonoAside>
      </div>
      {header && <SectionLines section={header} />}
      {body ? (
        slots ? (
          <Panelboard slots={slots} />
        ) : (
          <div className="p-1.5">
            <MonoAside>odd/even reconstruction unavailable — faithful grid</MonoAside>
            <div className="mt-1">
              <SectionGrid section={body} />
            </div>
          </div>
        )
      ) : (
        <div className="px-2 py-2">
          <Empty story="scope" exit="request the Body section in the projection">
            no body section in projection
          </Empty>
        </div>
      )}
      {summary && <SectionLines section={summary} />}
      {footer && <SectionLines section={footer} />}
    </article>
  );
}

export function PanelSchedulesView({ data }: OpViewProps) {
  const record = asRecord(data);
  if (!record) return <UnrecognizedShape />;
  const entries = asRecords(record.entries);
  const requested = asNumber(record.requestedScheduleCount);
  const resolved = asNumber(record.resolvedScheduleCount);
  return (
    <Section label="Panel schedules" aside={<MonoAside>{entries.length} schedules</MonoAside>}>
      {entries.length === 0 ? (
        <Empty story="filter" exit="widen the schedule reference query">
          no panel schedules resolved
        </Empty>
      ) : (
        <div className="flex flex-col gap-3">
          {entries.map((entry, i) => (
            <PanelScheduleCard key={asString(entry.scheduleUniqueId) ?? i} entry={entry} />
          ))}
        </div>
      )}
      <Provenance>
        {joinNonEmpty([
          asString(record.documentTitle) ? `doc ${asString(record.documentTitle)}` : undefined,
          asString(record.queryKind) ? `query ${asString(record.queryKind)}` : undefined,
          requested !== undefined && resolved !== undefined
            ? `resolved ${resolved} of ${requested} requested`
            : undefined,
        ])}
      </Provenance>
      <Issues issues={record.issues} />
    </Section>
  );
}
