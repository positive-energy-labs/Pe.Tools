import { Button, Chip } from "@pe/ui/write";
import { BBOX_BY_ID, PDF_BY_ID } from "../fixtures/schedules-data";
import type { PdfBboxProvenance, PdfSubmittalDoc } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

interface PdfSubmittalPlateProps {
  readonly pdfId: string | null;
  readonly activeBboxId?: string | null;
  readonly store: ScheduleStore;
  readonly onSelectBbox?: (bbox: PdfBboxProvenance) => void;
}

export function PdfSubmittalPlate({
  pdfId,
  activeBboxId = null,
  store,
  onSelectBbox,
}: PdfSubmittalPlateProps) {
  const doc: PdfSubmittalDoc | undefined = pdfId ? PDF_BY_ID.get(pdfId) : undefined;
  const activeBbox = activeBboxId ? BBOX_BY_ID.get(activeBboxId) : doc?.bboxes[0];

  if (!doc) {
    return (
      <div className="grid place-content-center gap-1 p-4 text-center text-ink-2">
        <p className="m-0">No PDF submittal linked to this schedule.</p>
        <p className="m-0 text-ink-mute">
          Switch to Fan, GRD, or AWHP to inspect LlamaParse bounding-box provenance.
        </p>
      </div>
    );
  }

  const activeOv = activeBbox
    ? store.getOverlay(doc.scheduleId, activeBbox.rowId, activeBbox.columnKey)
    : undefined;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="min-w-0">
          <div className="truncate font-mono font-strong">{doc.filename}</div>
          <div className="truncate text-ink-2">
            {doc.vendor} · {doc.parsedAt}
          </div>
        </div>
        <Chip tone="pea">{doc.bboxes.length} bboxes</Chip>
      </div>

      {/* Crisp engineering submittal plate rendered with interactive LlamaParse BBox overlays */}
      <div className="sn-pdf-stage" aria-label={`PDF submittal plate ${doc.filename}`}>
        <div className="flex h-full flex-col justify-between p-3 text-[10px] leading-tight">
          {/* Submittal header block */}
          <div className="flex items-start justify-between border-b border-line-2 pb-1.5">
            <div>
              <div className="caps text-[10px] text-ink">{doc.vendor}</div>
              <div className="text-ink-2">{doc.equipmentFamily}</div>
            </div>
            <div className="text-right font-mono text-ink-2">
              <div>
                {doc.titleBlock.submittalNo} · {doc.titleBlock.rev}
              </div>
              <div>{doc.titleBlock.date}</div>
            </div>
          </div>

          {/* Engineering schedule table facsimile */}
          <div className="my-1.5 flex-1">
            <div
              className="grid border-y border-line-2 bg-(--artifact) py-0.5 font-mono text-[9px] text-ink-2"
              style={{
                gridTemplateColumns: `repeat(${doc.tableHeaders.length}, minmax(0, 1fr))`,
              }}
            >
              {doc.tableHeaders.map((h) => (
                <span key={h} className="truncate px-1">
                  {h}
                </span>
              ))}
            </div>
            {doc.tableRows.map((tr) => (
              <div
                key={tr.tag}
                className="grid border-b border-line py-1 font-mono text-[9.5px]"
                style={{
                  gridTemplateColumns: `repeat(${doc.tableHeaders.length}, minmax(0, 1fr))`,
                }}
              >
                {tr.cells.map((cell, i) => (
                  <span key={i} className="truncate px-1">
                    {cell}
                  </span>
                ))}
              </div>
            ))}
          </div>

          {/* Submittal footnotes */}
          <div className="border-t border-line pt-1 text-[9px] text-ink-mute">
            {doc.notes.map((n, i) => (
              <div key={i} className="truncate">
                {n}
              </div>
            ))}
          </div>
        </div>

        {/* Interactive bounding boxes */}
        {doc.bboxes.map((box) => {
          const isActive = activeBbox?.id === box.id;
          return (
            <button
              key={box.id}
              type="button"
              className="sn-pdf-bbox"
              data-active={isActive ? "true" : undefined}
              data-confidence={box.confidence}
              style={{
                left: `${box.bbox[0]}%`,
                top: `${box.bbox[1]}%`,
                width: `${box.bbox[2]}%`,
                height: `${box.bbox[3]}%`,
              }}
              aria-label={`Jump to ${box.label}`}
              data-hint={`${box.excerpt} (click to land on cell)`}
              onClick={() => onSelectBbox?.(box)}
            />
          );
        })}
      </div>

      {/* BBox citation ledger + 1-click accept/dismiss */}
      {activeBbox && (
        <div data-ground="artifact" className="flex flex-col gap-1.5 rounded-(--radius) p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono font-strong">{activeBbox.label}</span>
            <Chip tone={activeBbox.confidence === "high" ? "pea" : "caution"}>
              p.{activeBbox.page} · {activeBbox.confidence}
            </Chip>
          </div>
          <p className="m-0 font-mono text-ink-2">{activeBbox.excerpt}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button kind="framed" label="Jump to cell" onPress={() => onSelectBbox?.(activeBbox)} />
            {activeOv?.stagedBy === "pea" ? (
              <>
                <Button
                  kind="commit"
                  label={`Accept ${activeBbox.extractedValue}`}
                  onPress={() =>
                    store.acceptPeaCell(doc.scheduleId, activeBbox.rowId, activeBbox.columnKey)
                  }
                />
                <Button
                  kind="quiet"
                  label="Dismiss"
                  onPress={() =>
                    store.revertCell(doc.scheduleId, activeBbox.rowId, activeBbox.columnKey)
                  }
                />
              </>
            ) : (
              <span className="text-ink-2">Already resolved in staged Work.</span>
            )}
          </div>
        </div>
      )}

      {/* Quick bbox index */}
      <div className="grid gap-1">
        {doc.bboxes.map((box) => {
          const ov = store.getOverlay(doc.scheduleId, box.rowId, box.columnKey);
          const isActive = activeBbox?.id === box.id;
          return (
            <button
              key={box.id}
              type="button"
              aria-selected={isActive}
              onClick={() => onSelectBbox?.(box)}
              className="flex items-center justify-between gap-2 rounded-(--radius) border border-line px-2 py-1 text-left hover:bg-(--hover)"
            >
              <span className="truncate font-mono">{box.label}</span>
              <span className="flex items-center gap-1.5">
                {ov?.stagedBy === "pea" ? (
                  <Chip tone="pea">proposed</Chip>
                ) : ov?.stagedBy === "human" ? (
                  <Chip tone="done">accepted</Chip>
                ) : (
                  <Chip>model</Chip>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
