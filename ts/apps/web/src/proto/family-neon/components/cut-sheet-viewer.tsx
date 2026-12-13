/**
 * Interactive Cut-Sheet PDF OCR & BBox Provenance Viewer.
 * Renders real MagicAire HCB submittal page renders (`hcb-page-6.jpg`, `hcb-page-7.jpg`)
 * with SVG bounding-box overlays in LlamaParse's exact 595.32 × 841.92 PDF coordinate space,
 * plus an explicit Letter Collision Guard (`p.6 A = Depth` vs `p.7 A = Blower Clearance`).
 */
import { useState } from "react";
import { Button, Chip, Switcher } from "@pe/ui/write";
import {
  HCB_CITATIONS,
  HCB_PAGE_IMAGES,
  HCB_SUBMITTAL_META,
  LETTER_COLLISIONS,
} from "../fixtures/data.ts";
import type { PdfCitation } from "../types.ts";

export interface CutSheetViewerProps {
  readonly page: 6 | 7;
  readonly onPageChange: (page: 6 | 7) => void;
  readonly selectedCitationId: string | null;
  readonly onSelectCitation: (citation: PdfCitation) => void;
  readonly showCollisionBar?: boolean;
  readonly compact?: boolean;
  readonly highlightOnlyActive?: boolean;
}

export function CutSheetViewer({
  page,
  onPageChange,
  selectedCitationId,
  onSelectCitation,
  showCollisionBar = true,
  compact = false,
  highlightOnlyActive = false,
}: CutSheetViewerProps) {
  const [zoom, setZoom] = useState<number>(1);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const meta = HCB_PAGE_IMAGES[page];
  const pageCitations = HCB_CITATIONS.filter((c) => c.page === page);
  const activeCitation =
    HCB_CITATIONS.find((c) => c.id === (hoveredId ?? selectedCitationId)) ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Control Strip */}
      <div
        data-ground="recess"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-gutter py-1"
      >
        <div className="flex items-center gap-2">
          <Switcher
            label="Submittal page"
            value={String(page)}
            options={[
              { value: "6", label: "p.6 · Dimensions (A–M)" },
              { value: "7", label: "p.7 · Clearances (A–D)" },
            ]}
            onChange={(v) => onPageChange(v === "7" ? 7 : 6)}
          />
          {!compact && (
            <span className="font-mono text-ink-2">
              {HCB_SUBMITTAL_META.fileName} · {HCB_SUBMITTAL_META.totalPages}p
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            kind="quiet"
            label="Zoom out"
            onPress={() => setZoom((z) => Math.max(0.75, +(z - 0.25).toFixed(2)))}
          >
            −
          </Button>
          <span className="min-w-10 text-center font-mono text-ink-2">
            {Math.round(zoom * 100)}%
          </span>
          <Button
            kind="quiet"
            label="Zoom in"
            onPress={() => setZoom((z) => Math.min(2, +(z + 0.25).toFixed(2)))}
          >
            +
          </Button>
          {zoom !== 1 && (
            <Button kind="quiet" label="Reset zoom" onPress={() => setZoom(1)}>
              1:1
            </Button>
          )}
        </div>
      </div>

      {/* Letter Collision Guard */}
      {showCollisionBar && (
        <div
          data-ground="artifact"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-gutter py-1"
        >
          <span className="caps text-ink-2" data-tone="caution">
            Letter Reuse Guard
          </span>
          {LETTER_COLLISIONS.map((col) => {
            const p6Active = selectedCitationId === col.p6.id;
            const p7Active = selectedCitationId === col.p7.id;
            return (
              <span key={col.letter} className="inline-flex items-center gap-1">
                <span className="font-mono font-strong">{col.letter}:</span>
                <button
                  type="button"
                  onClick={() => {
                    onPageChange(6);
                    const hit = HCB_CITATIONS.find((c) => c.id === col.p6.id);
                    if (hit) onSelectCitation(hit);
                  }}
                  aria-pressed={p6Active}
                  className="cursor-pointer rounded-(--radius) border border-line px-1 font-mono hover:bg-(--hover)"
                >
                  p.6 {col.p6.meaning}
                </button>
                <span className="text-ink-mute">≠</span>
                <button
                  type="button"
                  onClick={() => {
                    onPageChange(7);
                    const hit = HCB_CITATIONS.find((c) => c.id === col.p7.id);
                    if (hit) onSelectCitation(hit);
                  }}
                  aria-pressed={p7Active}
                  className="cursor-pointer rounded-(--radius) border border-line px-1 font-mono hover:bg-(--hover)"
                >
                  p.7 {col.p7.meaning}
                </button>
              </span>
            );
          })}
        </div>
      )}

      {/* Active citation readout (fixed home, I4) */}
      <div className="flex min-h-7 items-center justify-between gap-2 border-b border-line px-gutter py-0.5">
        {activeCitation ? (
          <>
            <span className="min-w-0 truncate">
              <span className="font-mono font-strong">
                p.{activeCitation.page}
                {activeCitation.letter ? `·${activeCitation.letter}` : ""}
              </span>{" "}
              <span>{activeCitation.label}</span>
              {activeCitation.note && (
                <span className="ml-2 text-ink-2">— {activeCitation.note}</span>
              )}
            </span>
            {activeCitation.rawValue && <Chip>{activeCitation.rawValue}</Chip>}
          </>
        ) : (
          <span className="text-ink-2">
            Click any highlighted table column or drawing callout to jump to its family parameter.
          </span>
        )}
      </div>

      {/* Scrollable PDF canvas with exact LlamaParse SVG overlay */}
      <div data-scroll data-ground="recess" className="min-h-0 flex-1 overflow-auto p-gutter">
        <div
          className="relative mx-auto border border-line bg-white shadow-(--shadow-raised)"
          style={{
            width: `${Math.round(zoom * 100)}%`,
            maxWidth: `${Math.round(meta.width * 1.35 * zoom)}px`,
            aspectRatio: `${meta.width} / ${meta.height}`,
          }}
        >
          <img
            src={meta.url}
            alt={meta.title}
            className="block size-full select-none object-contain"
            draggable={false}
          />
          <svg
            viewBox={`0 0 ${meta.width} ${meta.height}`}
            className="pointer-events-none absolute inset-0 size-full"
            aria-label={`Bounding box overlays for ${meta.title}`}
          >
            {pageCitations.map((c) => {
              const isSelected = c.id === selectedCitationId;
              const isHovered = c.id === hoveredId;
              const active = isSelected || isHovered;
              if (highlightOnlyActive && !active) return null;

              const stroke = isSelected
                ? "var(--commit)"
                : isHovered
                  ? "var(--pea)"
                  : "color-mix(in srgb, var(--commit) 45%, transparent)";
              const fill = isSelected
                ? "color-mix(in srgb, var(--commit) 22%, transparent)"
                : isHovered
                  ? "color-mix(in srgb, var(--pea) 20%, transparent)"
                  : "color-mix(in srgb, var(--commit) 6%, transparent)";

              return (
                <g key={c.id} className="pointer-events-auto cursor-pointer">
                  <rect
                    x={c.bbox.x}
                    y={c.bbox.y}
                    width={c.bbox.w}
                    height={c.bbox.h}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={active ? 2 : 1}
                    rx={1.5}
                    onMouseEnter={() => setHoveredId(c.id)}
                    onMouseLeave={() => setHoveredId(null)}
                    onClick={() => onSelectCitation(c)}
                  />
                  {c.letter && (
                    <g
                      onMouseEnter={() => setHoveredId(c.id)}
                      onMouseLeave={() => setHoveredId(null)}
                      onClick={() => onSelectCitation(c)}
                    >
                      <rect
                        x={c.bbox.x}
                        y={c.bbox.y - 13}
                        width={14}
                        height={13}
                        rx={1.5}
                        fill={isSelected ? "var(--commit)" : "var(--ink)"}
                      />
                      <text
                        x={c.bbox.x + 7}
                        y={c.bbox.y - 3.5}
                        textAnchor="middle"
                        fontSize={9}
                        fontWeight={700}
                        fontFamily="var(--font-mono)"
                        fill="#fbf8f1"
                      >
                        {c.letter}
                      </text>
                    </g>
                  )}
                  {c.drawingBbox && (
                    <>
                      <rect
                        x={c.drawingBbox.x}
                        y={c.drawingBbox.y}
                        width={c.drawingBbox.w}
                        height={c.drawingBbox.h}
                        fill={active ? fill : "transparent"}
                        stroke={
                          active ? stroke : "color-mix(in srgb, var(--ink-2) 35%, transparent)"
                        }
                        strokeWidth={active ? 2 : 0.8}
                        strokeDasharray={active ? undefined : "3 2"}
                        rx={1.5}
                        onMouseEnter={() => setHoveredId(c.id)}
                        onMouseLeave={() => setHoveredId(null)}
                        onClick={() => onSelectCitation(c)}
                      />
                      {active && (
                        <line
                          x1={c.bbox.x + c.bbox.w / 2}
                          y1={c.bbox.y}
                          x2={c.drawingBbox.x + c.drawingBbox.w / 2}
                          y2={c.drawingBbox.y + c.drawingBbox.h}
                          stroke="var(--commit)"
                          strokeWidth={1}
                          strokeDasharray="4 3"
                          opacity={0.75}
                        />
                      )}
                    </>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {/* Compact interactive letter strip at bottom */}
      <div className="flex flex-wrap items-center gap-1 border-t border-line px-gutter py-1">
        <span className="caps mr-1 text-ink-2">Regions</span>
        {pageCitations.map((c) => {
          const active = c.id === selectedCitationId;
          return (
            <button
              key={c.id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelectCitation(c)}
              className="cursor-pointer rounded-(--radius) border border-line px-1.5 py-0.5 font-mono text-small hover:bg-(--hover)"
            >
              {c.letter ? `${c.letter} · ${c.rawValue}` : c.label.slice(0, 18)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
