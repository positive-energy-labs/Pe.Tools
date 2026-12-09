import type { RevitDetailParameterLinks, RevitDetailSheets } from "@pe/host-contracts/generated";
import { Provenance, Section } from "@pe/ui/pane";
import { Chip, Empty } from "@pe/ui/write";
import { Issues, type OpViewProps, UnrecognizedShape, asRecord } from "#/ops/registry";
import { SheetCanvas } from "./schedules";

export function SheetsView({ data }: OpViewProps) {
  const rec = asRecord(data);
  if (!rec || !Array.isArray(rec.sheets)) return <UnrecognizedShape />;
  const res = rec as unknown as RevitDetailSheets.Res.Response;
  if (res.sheets.length === 0)
    return (
      <Empty story="filter" exit="widen the sheet reference query">
        no sheets resolved
      </Empty>
    );

  return (
    <div className="flex flex-col gap-5">
      {res.sheets.map((entry) => {
        const s = entry.summary;
        const unplaced = entry.anchors.filter((a) => a.bounds == null);
        return (
          <Section
            key={s.handle.uniqueId ?? s.sheetNumber}
            label={`${s.sheetNumber} — ${s.sheetName}`}
            aside={
              <>
                <Chip hint="viewports placed on the sheet">{s.viewportCount} views</Chip>
                <Chip hint="schedule instances placed on the sheet">
                  {s.scheduleInstanceCount} schedules
                </Chip>
                <Chip hint="text notes on the sheet">{s.textNoteCount} notes</Chip>
              </>
            }
          >
            <SheetCanvas entry={entry} />
            {unplaced.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {unplaced.map((a, i) => (
                  <Chip key={i} hint={`${a.kind} — no bounding box in response`}>
                    {a.label}
                  </Chip>
                ))}
              </div>
            )}
            {unplaced.length > 0 && (
              <Provenance>
                {unplaced.length} anchors carried no bounding box and are listed, not drawn
              </Provenance>
            )}
            <Issues issues={entry.issues} />
          </Section>
        );
      })}
      <Issues issues={res.issues} />
      <Provenance>
        {res.page.returnedCount} of {res.page.totalCount} sheets
        {res.page.isTruncated ? " · truncated by budget" : ""} · anchor boxes in sheet coordinates
        (units per host)
      </Provenance>
    </div>
  );
}

export function linkValueText(
  v: RevitDetailParameterLinks.Res.ParameterLinkValue | null | undefined,
): string {
  if (!v) return "∅";
  return (
    v.displayValue ??
    v.stringValue ??
    (v.doubleValue != null ? String(v.doubleValue) : null) ??
    (v.integerValue != null ? String(v.integerValue) : null) ??
    (v.elementIdValue != null ? String(v.elementIdValue) : null) ??
    "∅"
  );
}
