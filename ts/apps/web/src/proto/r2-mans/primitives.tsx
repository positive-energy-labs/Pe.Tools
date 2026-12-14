import { useState, type ReactNode } from "react";
import { Button, Switcher } from "@pe/ui/write";
import { Compass, Users } from "lucide-react";
import { fmtNum, fmtRatio } from "./domain";
import type { EvaluatedUnit } from "./types";

export function FactLine({
  label,
  children,
  tone,
}: {
  label: ReactNode;
  children: ReactNode;
  tone?: "alarm" | "caution" | "done" | "pea";
}) {
  return (
    <div className="r2m-fact">
      <span className="r2m-fact-label">{label}</span>
      <span className="r2m-fact-val r2m-mono" data-tone={tone}>
        {children}
      </span>
    </div>
  );
}

/**
 * Astra A's Braun/Tufte tick-marked ratio ruler (0 — [low–high] — max×)
 */
export function RatioRuler({
  value,
  low = 0.95,
  high = 1.15,
  max = 2,
  invalidated = false,
}: {
  value: number | null;
  low?: number;
  high?: number;
  max?: number;
  invalidated?: boolean;
}) {
  const pct = (n: number) => `${Math.max(0, Math.min(100, (n * 100) / max))}%`;
  const valid = value !== null && Number.isFinite(value);
  const tone = invalidated
    ? "alarm"
    : !valid
      ? undefined
      : value < low
        ? "alarm"
        : value > 1.25
          ? "caution"
          : "done";

  return (
    <div className="r2m-meter" data-invalid={invalidated ? "true" : undefined} aria-hidden="true">
      <div
        className="r2m-meter-band"
        style={{ left: pct(low), width: pct(Math.min(max, high) - low) }}
      />
      {valid && (
        <i
          className="r2m-meter-needle"
          data-tone={tone}
          style={{ left: `clamp(4px, ${pct(value)}, calc(100% - 4px))` }}
        />
      )}
      {valid && value > max && (
        <span className="r2m-meter-over" data-tone={tone}>
          ›
        </span>
      )}
    </div>
  );
}

/**
 * Neon D's 2D Manual S Thermal Sizing Envelope minimap
 * Clicking any unit bubble selects that unit in the canonical design state.
 */
export function EnvelopeMinimap({
  evaluated,
  selectedTag,
  onSelect,
}: {
  evaluated: EvaluatedUnit[];
  selectedTag: string;
  onSelect: (tag: string) => void;
}) {
  const [yAxis, setYAxis] = useState<"heat" | "net">("heat");
  const [showParty, setShowParty] = useState(true);

  const W = 380;
  const H = 250;
  const pad = { top: 18, right: 16, bottom: 32, left: 38 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const xMin = 0.5;
  const xMax = 2.4;
  const yMin = 0.4;
  const yMax = 2.6;

  const sx = (v: number) =>
    pad.left + ((Math.max(xMin, Math.min(xMax, v)) - xMin) / (xMax - xMin)) * innerW;
  const sy = (v: number) =>
    pad.top + (1 - (Math.max(yMin, Math.min(yMax, v)) - yMin) / (yMax - yMin)) * innerH;

  const plotUnits = evaluated.filter(
    (e) =>
      !e.isParent &&
      e.sensRatio !== null &&
      (yAxis === "heat" ? e.heatRatio !== null : e.netRatio !== null),
  );

  return (
    <section className="r2m-card">
      <div className="r2m-card-head">
        <span className="r2m-kicker">
          <Compass size={13} /> Thermal Sizing Envelope
        </span>
        <div className="r2m-row">
          <Switcher<"heat" | "net">
            label="Envelope Y axis"
            value={yAxis}
            onChange={setYAxis}
            options={[
              { value: "heat", label: "Heat" },
              { value: "net", label: "Net" },
            ]}
          />
          <Button
            kind={showParty ? "framed" : "quiet"}
            pressed={showParty}
            icon={<Users size={12} />}
            label="Party"
            onPress={() => setShowParty((v) => !v)}
          />
        </div>
      </div>

      <div className="r2m-minimap-wrap">
        <svg
          className="r2m-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label="2D Thermal Sizing Envelope minimap — click any bubble to select unit"
        >
          <defs>
            <pattern
              id="r2m-hatch"
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line
                x1="0"
                y1="0"
                x2="0"
                y2="6"
                stroke="var(--done)"
                strokeOpacity="0.28"
                strokeWidth="1.2"
              />
            </pattern>
            <marker
              id="r2m-party-arrow"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="4.5"
              markerHeight="4.5"
              orient="auto"
            >
              <path d="M0,1 L7,4 L0,7 Z" fill="var(--commit)" />
            </marker>
          </defs>

          {/* Undersized danger regions (< 0.95) */}
          <rect
            x={pad.left}
            y={pad.top}
            width={sx(0.95) - pad.left}
            height={innerH}
            fill="var(--alarm)"
            fillOpacity="0.06"
          />
          <rect
            x={pad.left}
            y={sy(0.95)}
            width={innerW}
            height={pad.top + innerH - sy(0.95)}
            fill="var(--alarm)"
            fillOpacity="0.06"
          />

          {/* Cross-hatched 0.95–1.25× target box */}
          <rect
            x={sx(0.95)}
            y={sy(1.25)}
            width={sx(1.25) - sx(0.95)}
            height={sy(0.95) - sy(1.25)}
            fill="url(#r2m-hatch)"
            stroke="var(--done)"
            strokeWidth="1.1"
          />
          <text x={sx(0.96)} y={sy(1.27)} fontSize="8" fontWeight="600" fill="var(--done)">
            0.95–1.25× TARGET
          </text>

          {/* Gridlines */}
          {[0.75, 0.95, 1.25, 1.5, 2.0].map((t) => (
            <g key={`gx-${t}`}>
              <line
                x1={sx(t)}
                y1={pad.top}
                x2={sx(t)}
                y2={pad.top + innerH}
                stroke="var(--line)"
                strokeDasharray={t === 0.95 || t === 1.25 ? undefined : "2 3"}
              />
              <text
                x={sx(t)}
                y={pad.top + innerH + 12}
                textAnchor="middle"
                fontSize="9"
                fill="var(--ink-2)"
                className="r2m-mono"
              >
                {t.toFixed(2)}
              </text>
            </g>
          ))}
          {[0.5, 0.95, 1.25, 1.75, 2.5].map((t) => (
            <g key={`gy-${t}`}>
              <line
                x1={pad.left}
                y1={sy(t)}
                x2={pad.left + innerW}
                y2={sy(t)}
                stroke="var(--line)"
                strokeDasharray={t === 0.95 || t === 1.25 ? undefined : "2 3"}
              />
              <text
                x={pad.left - 5}
                y={sy(t) + 3}
                textAnchor="end"
                fontSize="9"
                fill="var(--ink-2)"
                className="r2m-mono"
              >
                {t.toFixed(2)}
              </text>
            </g>
          ))}

          {/* Frame & axis labels */}
          <rect
            x={pad.left}
            y={pad.top}
            width={innerW}
            height={innerH}
            fill="none"
            stroke="var(--line-2)"
          />
          <text
            x={pad.left + innerW / 2}
            y={H - 5}
            textAnchor="middle"
            fontSize="9.5"
            fill="var(--ink-2)"
            fontWeight="600"
          >
            Sensible Cap ÷ Load →
          </text>
          <text
            x={10}
            y={pad.top + innerH / 2}
            textAnchor="middle"
            fontSize="9.5"
            fill="var(--ink-2)"
            fontWeight="600"
            transform={`rotate(-90 10 ${pad.top + innerH / 2})`}
          >
            {yAxis === "heat" ? "Heating × →" : "Net Cool × →"}
          </text>

          {/* Dashed Party Load displacement vectors */}
          {showParty &&
            plotUnits.map((ev) => {
              if (!ev.partySensRatio || !ev.sensRatio) return null;
              const yVal = yAxis === "heat" ? ev.heatRatio! : ev.netRatio!;
              const yParty = yAxis === "heat" ? ev.heatRatio! : (ev.partyNetRatio ?? ev.netRatio!);
              return (
                <line
                  key={`pv-${ev.unit.tag}`}
                  x1={sx(ev.sensRatio)}
                  y1={sy(yVal)}
                  x2={sx(ev.partySensRatio)}
                  y2={sy(yParty)}
                  stroke="var(--commit)"
                  strokeWidth="1.2"
                  strokeDasharray="3 2"
                  markerEnd="url(#r2m-party-arrow)"
                />
              );
            })}

          {/* Clickable Unit Bubbles */}
          {plotUnits.map((ev) => {
            const xVal = ev.sensRatio!;
            const yVal = yAxis === "heat" ? ev.heatRatio! : ev.netRatio!;
            const cx = sx(xVal);
            const cy = sy(yVal);
            const r = Math.max(4.5, Math.min(11, 3.8 + Math.sqrt(ev.netLoad / 320)));
            const isSel = ev.unit.tag === selectedTag;
            const tone =
              ev.status === "alarm"
                ? "var(--alarm)"
                : ev.overrideCount > 0
                  ? "var(--caution)"
                  : xVal >= 0.95 && xVal <= 1.25
                    ? "var(--done)"
                    : "var(--ink-2)";

            return (
              <g
                key={ev.unit.tag}
                data-minimap-unit={ev.unit.tag}
                style={{ cursor: "pointer" }}
                onClick={() => onSelect(ev.unit.tag)}
              >
                <title>
                  {`${ev.unit.tag} · ${ev.areaServed} — Sens ${fmtRatio(ev.sensRatio)}, Net ${fmtRatio(ev.netRatio)}, Heat ${fmtRatio(ev.heatRatio)} (${fmtNum(ev.netLoad)} Btu/h)`}
                </title>
                {isSel && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={r + 4}
                    fill="none"
                    stroke="var(--ink)"
                    strokeWidth="1.5"
                  />
                )}
                <circle
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill={tone}
                  fillOpacity={isSel ? 0.34 : 0.18}
                  stroke={tone}
                  strokeWidth={isSel ? 1.8 : 1.2}
                  strokeDasharray={ev.overrideCount > 0 ? "2.5 2" : undefined}
                />
                {(isSel || plotUnits.length <= 14 || ev.status === "alarm") && (
                  <text
                    x={cx}
                    y={cy - r - 3}
                    textAnchor="middle"
                    fontSize={isSel ? "9.5" : "8"}
                    fontWeight={isSel ? "700" : "500"}
                    fill={isSel ? "var(--ink)" : "var(--ink-2)"}
                    className="r2m-mono"
                  >
                    {ev.unit.tag}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="r2m-card-foot">
        <span>
          Click bubble to select · dashed arrow = Party shift · {plotUnits.length} plotted
        </span>
      </div>
    </section>
  );
}
