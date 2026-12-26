import { useEffect, useId, useRef, useState } from "react";
import { HOST_RUNTIME_SERVICE_QUERY } from "@pe/host-contracts/contracts";
import {
  citationUrl,
  type CellAnchor,
  type Citation,
  type CitationDiscrepancy,
  type CitationRegion,
  type CitedIn,
  type DiscrepancyKind,
} from "@pe/host-contracts/agent";
import { Button, Chip } from "@pe/ui/write";

const INLINE_MEDIA = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "text/plain",
  "application/json",
]);

export const isInlineCitation = (citation: Citation): boolean => {
  if (citation.mediaType) return INLINE_MEDIA.has(citation.mediaType);
  return /\.pdf$/i.test(citation.label ?? "");
};

const runtimeService: string | undefined = import.meta.env.PE_RUNTIME_SERVICE;

const inlineCitationUrl = (citation: Citation, at: CitedIn): string => {
  const url = citationUrl(citation, at);
  if (!runtimeService) return url;
  const [base = url, hash = ""] = url.split("#");
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${HOST_RUNTIME_SERVICE_QUERY}=${encodeURIComponent(runtimeService)}${hash ? `#${hash}` : ""}`;
};

const isImageCitation = (citation: Citation): boolean => !!citation.mediaType?.startsWith("image/");

const isPdfCitation = (citation: Citation): boolean =>
  citation.mediaType === "application/pdf" ||
  (!citation.mediaType && /\.pdf$/i.test(citation.label ?? ""));

const pct = (value: number) => `${Math.round(value * 100)}%`;

export const discrepancyLabel = (kind: DiscrepancyKind): string =>
  kind === "contradicted"
    ? "Contradicted · source revised"
    : kind === "drift"
      ? "Drift · basis differs"
      : "Source changed";

function RegionHighlight({
  region,
  page,
  supports,
  caution,
}: {
  region: CitationRegion;
  page?: number;
  supports?: string;
  caution: boolean;
}) {
  const accent = caution ? "var(--caution)" : "var(--commit)";
  return (
    <div
      data-evidence-region=""
      data-region-page={page}
      data-region-left={region.left}
      data-region-top={region.top}
      data-region-width={region.width}
      data-region-height={region.height}
      style={{
        left: `${region.left * 100}%`,
        top: `${region.top * 100}%`,
        width: `${region.width * 100}%`,
        height: `${region.height * 100}%`,
        borderColor: accent,
        backgroundColor: `color-mix(in srgb, ${accent} 14%, transparent)`,
      }}
      className="pointer-events-none absolute border-2"
    >
      <span className="inline-block bg-(--page) px-1 font-mono text-small text-ink">
        {page ? `p.${page}` : "region"}
        {supports ? ` · ${supports}` : ""}
      </span>
    </div>
  );
}

export interface EvidenceViewerProps {
  readonly open: boolean;
  readonly citation: Citation | null;
  readonly at: CitedIn;
  readonly cell?: CellAnchor | null;
  readonly heading?: string;
  readonly recordedValue?: string | null;
  readonly discrepancy?: CitationDiscrepancy | null;
  readonly onClose: (cell: CellAnchor | null) => void;
}

export function EvidenceViewer({
  open,
  citation,
  at,
  cell = null,
  heading,
  recordedValue,
  discrepancy = null,
  onClose,
}: EvidenceViewerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closingByProp = useRef(false);
  const headingId = useId();
  const [viewMode, setViewMode] = useState<"cited" | "revised">("cited");
  const [frameLoaded, setFrameLoaded] = useState(false);

  useEffect(() => {
    setViewMode("cited");
  }, [citation?.sha256, citation?.page, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && citation) {
      if (!dialog.open) {
        dialog.showModal();
        closeButtonRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    if (dialog.open) {
      closingByProp.current = true;
      dialog.close();
      closingByProp.current = false;
    }
  }, [open, citation]);

  const revisedCitation: Citation | null = discrepancy
    ? (discrepancy.revised.citation ?? {
        sha256: discrepancy.revised.sha256,
        label: discrepancy.revised.label,
        ...(discrepancy.revised.page !== undefined ? { page: discrepancy.revised.page } : {}),
        ...(discrepancy.revised.region !== undefined ? { region: discrepancy.revised.region } : {}),
        ...(discrepancy.revised.mediaType !== undefined
          ? { mediaType: discrepancy.revised.mediaType }
          : {}),
        ...(discrepancy.revised.supports !== undefined
          ? { supports: discrepancy.revised.supports }
          : {}),
      })
    : null;

  const active = viewMode === "revised" && revisedCitation ? revisedCitation : citation;
  const activeUrl = active ? inlineCitationUrl(active, at) : "";
  const openUrl = active ? citationUrl(active, at) : "";

  useEffect(() => {
    setFrameLoaded(false);
  }, [activeUrl, open]);
  const title = heading ?? active?.label ?? "Evidence";
  const closeLabel = cell ? "Return to cell" : "Close";

  const requestClose = () => {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else onClose(cell);
  };

  return (
    <dialog
      ref={dialogRef}
      data-evidence-viewer=""
      data-ground="page"
      aria-labelledby={headingId}
      {...{ closedby: "any" }}
      style={{ width: "min(44rem, 92vw)" }}
      className="fixed inset-y-0 right-0 m-0 ml-auto h-dvh max-h-none max-w-none flex-col border-l border-line bg-(--page) text-ink shadow-(--shadow-modal) overscroll-contain open:flex backdrop:overscroll-contain"
      onClose={(event) => {
        event.currentTarget.returnValue = "";
        if (!closingByProp.current) onClose(cell);
      }}
    >
      {active && (
        <>
          <header className="flex flex-col gap-1 border-b border-line p-gutter">
            <div className="flex items-center gap-2">
              <h1 id={headingId} className="min-w-0 flex-1 truncate text-title font-strong">
                {title}
              </h1>
              <a
                href={openUrl}
                target="_blank"
                rel="noopener"
                className="text-small text-ink-2 underline"
              >
                Open file
              </a>
              <button
                ref={closeButtonRef}
                type="button"
                autoFocus
                data-control="framed"
                aria-label={closeLabel}
                onClick={requestClose}
              >
                {closeLabel}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-small text-ink-2">
              {cell && (
                <span data-evidence-cell={`${cell.rowId}:${cell.columnKey}`}>
                  cell {cell.rowId} · {cell.columnKey}
                </span>
              )}
              {recordedValue && <span>recorded {recordedValue}</span>}
              <span>{active.label ?? "document"}</span>
              {active.page !== undefined && <span>page {active.page}</span>}
              {active.region && (
                <span>
                  region {pct(active.region.left)},{pct(active.region.top)}{" "}
                  {pct(active.region.width)}×{pct(active.region.height)}
                </span>
              )}
              <span>sha256 {active.sha256.slice(0, 12)}</span>
            </div>
            {active.supports && (
              <p className="text-small text-ink">
                <span className="text-ink-2">Supports: </span>
                {active.supports}
              </p>
            )}
          </header>

          {discrepancy && (
            <div
              role="status"
              data-discrepancy={discrepancy.kind}
              data-tone="caution"
              data-wash=""
              className="flex flex-col gap-1 border-b border-line p-gutter"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Chip tone="caution">{discrepancyLabel(discrepancy.kind)}</Chip>
                <span className="text-small text-ink">{discrepancy.summary}</span>
              </div>
              <dl
                style={{ gridTemplateColumns: "auto 1fr" }}
                className="grid gap-x-2 gap-y-0.5 text-small text-ink"
              >
                <dt className="text-ink-2">Cited basis</dt>
                <dd className="font-mono">{discrepancy.citedBasis}</dd>
                <dt className="text-ink-2">Revised source</dt>
                <dd className="font-mono">{discrepancy.revisedBasis}</dd>
              </dl>
              {revisedCitation && isInlineCitation(revisedCitation) && (
                <div className="flex items-center gap-1">
                  <Button
                    kind="quiet"
                    label="View cited source"
                    pressed={viewMode === "cited"}
                    onPress={() => setViewMode("cited")}
                  />
                  <Button
                    kind="quiet"
                    label="View revised source"
                    pressed={viewMode === "revised"}
                    onPress={() => setViewMode("revised")}
                  />
                </div>
              )}
            </div>
          )}

          <div
            data-evidence-stage=""
            data-ground="artifact"
            className="relative min-h-0 flex-1 overflow-auto p-gutter"
          >
            {isImageCitation(active) ? (
              <div className="relative inline-block max-w-full">
                <img
                  src={activeUrl}
                  alt={active.label ?? "Cited image"}
                  data-evidence-frame="image"
                  style={{ maxHeight: "75dvh" }}
                  className="block max-w-full object-contain"
                />
                {active.region && (
                  <RegionHighlight
                    region={active.region}
                    page={active.page}
                    supports={active.supports}
                    caution={discrepancy !== null}
                  />
                )}
              </div>
            ) : isInlineCitation(active) ? (
              <div className="relative size-full min-h-96">
                <iframe
                  key={activeUrl}
                  title={`${active.label ?? "Cited document"}${active.page ? `, page ${active.page}` : ""}`}
                  src={activeUrl}
                  data-evidence-frame={isPdfCitation(active) ? "pdf" : "text"}
                  data-frame-loaded={frameLoaded ? "true" : "false"}
                  onLoad={() => setFrameLoaded(true)}
                  className="size-full border-0 bg-(--page)"
                />
                {active.region && (
                  <RegionHighlight
                    region={active.region}
                    page={active.page}
                    supports={active.supports}
                    caution={discrepancy !== null}
                  />
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-2 p-gutter">
                <p className="text-small text-ink-2">
                  This file type opens as a download rather than inline.
                </p>
                <a href={activeUrl} target="_blank" rel="noopener" className="underline">
                  Download {active.label ?? active.sha256.slice(0, 12)}
                </a>
              </div>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
