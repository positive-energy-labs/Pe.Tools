/**
 * Live Parametric Orthographic Engineering Blueprint & Anatomy Schematic.
 * Dynamically computes cabinet proportions, openings, MEP connectors, clearance zones,
 * Mixing Box toggles (MagicAire HCB), and Discharge Hinge K–P positions (CAP AHU) directly
 * from the active family's live staged parameter values!
 *
 * House taste: nautical chart / engineering orthographic linework — monotone ink hairlines,
 * dashed strokes for ESTIMATED dimensions & clearance envelopes, alarm red ONLY on dangling
 * or unwired connector hazards (I2/I3).
 */
import { DISCHARGE_OPTIONS, type ToggleState } from "../state.ts";
import { parseInches } from "../fixtures/data.ts";
import type { AnatomySelection, FamilyModelFixture } from "../types.ts";

export interface AnatomySchematicProps {
  readonly family: FamilyModelFixture;
  readonly activeType: string;
  readonly getValue: (paramName: string) => string;
  readonly toggles: ToggleState;
  readonly selection: AnatomySelection | null;
  readonly onSelect: (sel: AnatomySelection) => void;
  readonly viewMode?: "tri-view" | "plan-only" | "compact";
}

export function AnatomySchematic({
  family,
  activeType,
  getValue,
  toggles,
  selection,
  onSelect,
  viewMode = "tri-view",
}: AnatomySchematicProps) {
  const isHcb = family.id === "magic-aire-hcb";

  // Live parametric geometry in inches from current staged values
  const L = parseInches(getValue("PE_G_Dim_Length1"), 60.6);
  const W = parseInches(getValue("PE_G_Dim_Width1"), 59.3);
  const H = parseInches(getValue("PE_G_Dim_Height1"), 34.0);
  const supW = parseInches(getValue("Supply Opening Width"), 13.4);
  const supH = parseInches(getValue("Supply Opening Height"), 16.3);
  const supSide = parseInches(getValue("Supply Opening Side Offset"), 22.4);
  const supTop = parseInches(getValue("Supply Opening Top Offset"), 8.0);
  const retW = parseInches(getValue("Return Opening Width"), 47.9);
  const retH = parseInches(getValue("Return Opening Height"), 32.2);
  const clrSide = parseInches(
    getValue(isHcb ? "Clearance Side Depth" : "Clearance Piping Side Depth"),
    36,
  );
  const mixL = parseInches(getValue("Mixing Box Length"), 31.0);
  const mixW = parseInches(getValue("Mixing Box Width"), 37.0);

  const activeDischarge =
    DISCHARGE_OPTIONS.find((d) => d.code === toggles.dischargeOption) ?? DISCHARGE_OPTIONS[2]!;

  const isSelected = (kind: AnatomySelection["kind"], id: string) =>
    selection?.kind === kind && selection.id === id;

  // Plan View scaling: fit (L + mixing box) × (W + 2*clrSide) into 420 × 210 box
  const totalL = isHcb && toggles.mixingBox ? L + mixL : L;
  const scalePlan = Math.min(260 / Math.max(totalL, 30), 110 / Math.max(W, 25));
  const cabLenPx = L * scalePlan;
  const cabWidPx = W * scalePlan;
  const mixLenPx = isHcb && toggles.mixingBox ? mixL * scalePlan : 0;
  const mixWidPx = isHcb && toggles.mixingBox ? mixW * scalePlan : 0;
  const clrPx = Math.min(38, clrSide * scalePlan * 0.68);
  const planOx = 72 + mixLenPx;
  const planOy = 64;

  // Front Supply Elevation scaling
  const scaleElev = Math.min(180 / Math.max(W, 25), 115 / Math.max(H, 20));
  const elevW = W * scaleElev;
  const elevH = H * scaleElev;
  const elevOx = 42;
  const elevOy = 28;

  // Side Elevation scaling (shows CAP discharge hinge K..P or HCB Mixing Box OA Top/Bottom)
  const scaleSide = Math.min(200 / Math.max(totalL, 30), 105 / Math.max(H, 20));
  const sideL = L * scaleSide;
  const sideH = H * scaleSide;
  const sideMixL = isHcb && toggles.mixingBox ? mixL * scaleSide : 0;
  const sideOx = 38 + sideMixL;
  const sideOy = 36;

  // Compute CAP discharge nozzle position on Side Elevation
  const dischargePos = (() => {
    const endX = sideOx + sideL;
    if (activeDischarge.code === 1)
      return { x: sideOx + sideL * 0.375, y: sideOy - 14, w: 28, h: 14, dir: "up" };
    if (activeDischarge.code === 2)
      return { x: sideOx + sideL * 0.67, y: sideOy - 14, w: 28, h: 14, dir: "up" };
    if (activeDischarge.code === 3) return { x: endX, y: sideOy + 8, w: 14, h: 28, dir: "right" };
    if (activeDischarge.code === 4)
      return { x: endX, y: sideOy + sideH - 36, w: 14, h: 28, dir: "right" };
    if (activeDischarge.code === 5)
      return { x: sideOx + sideL * 0.67, y: sideOy + sideH, w: 28, h: 14, dir: "down" };
    return { x: sideOx + sideL * 0.375, y: sideOy + sideH, w: 28, h: 14, dir: "down" };
  })();

  const oaDangling = isHcb && !toggles.mixingBox;

  const planSvg = (
    <svg
      viewBox="0 0 440 236"
      className="mx-auto block max-h-[285px] w-full select-none"
      aria-label={`Plan view blueprint of ${family.shortName} ${activeType}`}
    >
      {/* Subtle drafting coordinate grid */}
      <defs>
        <pattern id="pe-draft-grid" width="16" height="16" patternUnits="userSpaceOnUse">
          <path
            d="M 16 0 L 0 0 0 16"
            fill="none"
            stroke="var(--line)"
            strokeWidth="0.4"
            opacity="0.45"
          />
        </pattern>
      </defs>
      <rect x="0" y="0" width="440" height="236" fill="url(#pe-draft-grid)" />

      {/* Centerline datum refPlanes */}
      <line
        x1={24}
        y1={planOy + cabWidPx / 2}
        x2={420}
        y2={planOy + cabWidPx / 2}
        stroke="var(--ink-mute)"
        strokeWidth="0.7"
        strokeDasharray="10 3 2 3"
      />
      <text
        x={30}
        y={planOy + cabWidPx / 2 - 4}
        fontSize="8"
        fontFamily="var(--font-mono)"
        fill="var(--ink-mute)"
      >
        CL (L/R)
      </text>

      {/* Nested Clearance Zones (dashed envelopes) */}
      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "nested",
            id: isHcb ? "clearance-side-controls" : "clearance-piping-side",
            label: isHcb ? "Clearance — Controls / Piping Side" : "Clearance — Piping Side (1×W)",
            relatedParams: isHcb
              ? ["Clearance Side Depth", "PE_G_Dim_Length1", "PE_G_Dim_Height1"]
              : ["Clearance Piping Side Depth", "PE_G_Dim_Width1", "PE_G_Dim_Length1"],
          })
        }
      >
        <rect
          x={planOx}
          y={planOy - clrPx}
          width={cabLenPx}
          height={clrPx}
          fill={
            isSelected("nested", isHcb ? "clearance-side-controls" : "clearance-piping-side")
              ? "var(--select)"
              : "transparent"
          }
          stroke="var(--ink-2)"
          strokeWidth={1}
          strokeDasharray="4 3"
        />
        <text
          x={planOx + cabLenPx / 2}
          y={planOy - clrPx / 2 + 3}
          textAnchor="middle"
          fontSize="8.5"
          fontFamily="var(--font-mono)"
          fill="var(--ink-2)"
        >
          SERVICE CLR · {clrSide.toFixed(0)} in
        </text>
      </g>

      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "nested",
            id: "clearance-side-opposite",
            label: "Clearance — Opposite Side",
            relatedParams: isHcb
              ? ["Clearance Side Depth", "PE_G_Dim_Length1"]
              : ["Clearance Opposite Side Depth", "PE_G_Dim_Length1"],
          })
        }
      >
        <rect
          x={planOx}
          y={planOy + cabWidPx}
          width={cabLenPx}
          height={clrPx * 0.72}
          fill={isSelected("nested", "clearance-side-opposite") ? "var(--select)" : "transparent"}
          stroke="var(--ink-mute)"
          strokeWidth={0.9}
          strokeDasharray="4 3"
        />
        <text
          x={planOx + cabLenPx / 2}
          y={planOy + cabWidPx + clrPx * 0.42}
          textAnchor="middle"
          fontSize="8"
          fontFamily="var(--font-mono)"
          fill="var(--ink-mute)"
        >
          OPP CLR · {isHcb ? `${clrSide.toFixed(0)} in` : "24 in"}
        </text>
      </g>

      {/* Mixing Box form (MagicAire HCB toggleable) */}
      {isHcb && toggles.mixingBox && (
        <g
          className="cursor-pointer"
          onClick={() =>
            onSelect({
              kind: "form",
              id: "mixing-box",
              label: "Mixing Box Accessory (Toggleable)",
              relatedParams: [
                "Mixing Box",
                "Mixing Box OA Top",
                "Mixing Box Length",
                "Mixing Box Width",
                "Mixing Box Duct Width",
                "Mixing Box Duct Height",
              ],
            })
          }
        >
          <rect
            x={planOx - mixLenPx}
            y={planOy + (cabWidPx - mixWidPx) / 2}
            width={mixLenPx}
            height={mixWidPx}
            fill={isSelected("form", "mixing-box") ? "var(--select)" : "var(--artifact)"}
            stroke="var(--ink)"
            strokeWidth={1.2}
          />
          <text
            x={planOx - mixLenPx / 2}
            y={planOy + cabWidPx / 2 + 3}
            textAnchor="middle"
            fontSize="8.5"
            fontFamily="var(--font-mono)"
            fill="var(--ink)"
          >
            MIX BOX
          </text>
          {/* OA connector badge */}
          <rect
            x={planOx - mixLenPx * 0.7}
            y={planOy + (cabWidPx - mixWidPx) / 2 + 6}
            width={mixLenPx * 0.42}
            height={mixWidPx - 12}
            fill="none"
            stroke="var(--commit)"
            strokeWidth={1.2}
            strokeDasharray={toggles.mixingBoxOaTop ? undefined : "3 2"}
          />
        </g>
      )}

      {/* Dangling OA connectors alarm when Mixing Box = No */}
      {oaDangling && (
        <g
          className="cursor-pointer"
          onClick={() =>
            onSelect({
              kind: "connector",
              id: "duct-outsideair-bottom",
              label: "OA Connectors (Dangling when Mixing Box = No)",
              relatedParams: ["Mixing Box", "Mixing Box Duct Width", "Mixing Box Duct Height"],
            })
          }
        >
          <rect
            x={planOx - 32}
            y={planOy + cabWidPx / 2 - 14}
            width={24}
            height={28}
            fill="color-mix(in srgb, var(--alarm) 14%, transparent)"
            stroke="var(--alarm)"
            strokeWidth={1.5}
            strokeDasharray="3 2"
          />
          <text
            x={planOx - 20}
            y={planOy + cabWidPx / 2 + 3}
            textAnchor="middle"
            fontSize="7.5"
            fontWeight={700}
            fontFamily="var(--font-mono)"
            fill="var(--alarm)"
          >
            OA!
          </text>
        </g>
      )}

      {/* Main Cabinet Body */}
      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "form",
            id: "cabinet",
            label: `Main Cabinet (${L.toFixed(1)}" × ${W.toFixed(1)}" × ${H.toFixed(1)}")`,
            relatedParams: ["PE_G_Dim_Length1", "PE_G_Dim_Width1", "PE_G_Dim_Height1"],
          })
        }
      >
        <rect
          x={planOx}
          y={planOy}
          width={cabLenPx}
          height={cabWidPx}
          fill={isSelected("form", "cabinet") ? "var(--select)" : "var(--page)"}
          stroke="var(--ink)"
          strokeWidth={1.6}
        />
        {/* Airflow directional arrow */}
        <path
          d={`M ${planOx + cabLenPx * 0.28} ${planOy + cabWidPx * 0.5} L ${planOx + cabLenPx * 0.72} ${planOy + cabWidPx * 0.5} m -7 -5 l 7 5 l -7 5`}
          fill="none"
          stroke="var(--ink-2)"
          strokeWidth={1.2}
        />
        <text
          x={planOx + cabLenPx * 0.5}
          y={planOy + cabWidPx * 0.5 - 8}
          textAnchor="middle"
          fontSize="8.5"
          fontFamily="var(--font-mono)"
          fill="var(--ink-2)"
        >
          AIRFLOW →
        </text>
      </g>

      {/* Supply Duct Connector */}
      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "connector",
            id: "duct-supplyair",
            label: isHcb
              ? "duct-supplyair (Supply Collar Face)"
              : `duct-supplyair (line:line-1.end · ${activeDischarge.letter})`,
            relatedParams: [
              "Supply Opening Width",
              "Supply Opening Height",
              "Supply Opening Side Offset",
              "Supply Opening Top Offset",
              ...(isHcb
                ? []
                : [
                    "Discharge",
                    "Discharge Option",
                    "Supply Hinge Y",
                    "Supply Hinge Z",
                    "Supply Collar Depth",
                  ]),
            ],
          })
        }
      >
        <rect
          x={planOx + cabLenPx}
          y={planOy + Math.min(cabWidPx - 24, Math.max(4, supSide * scalePlan * 0.85))}
          width={14}
          height={Math.max(16, supW * scalePlan)}
          fill={isSelected("connector", "duct-supplyair") ? "var(--commit)" : "var(--artifact)"}
          stroke="var(--commit)"
          strokeWidth={1.5}
        />
        <text
          x={planOx + cabLenPx + 18}
          y={planOy + Math.min(cabWidPx - 12, Math.max(16, supSide * scalePlan * 0.85 + 10))}
          fontSize="8"
          fontWeight={600}
          fontFamily="var(--font-mono)"
          fill="var(--commit)"
        >
          SUP {supW.toFixed(1)}×{supH.toFixed(1)}
        </text>
      </g>

      {/* Return Duct Connector */}
      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "connector",
            id: "duct-returnair",
            label: "duct-returnair (Return Connection Face)",
            relatedParams: [
              "Return Opening Width",
              "Return Opening Height",
              "Return Opening Top Offset",
            ],
          })
        }
      >
        <rect
          x={planOx - mixLenPx - 10}
          y={planOy + (cabWidPx - Math.min(cabWidPx - 8, retW * scalePlan * 0.82)) / 2}
          width={10}
          height={Math.min(cabWidPx - 8, retW * scalePlan * 0.82)}
          fill={isSelected("connector", "duct-returnair") ? "var(--commit)" : "var(--artifact)"}
          stroke="var(--commit)"
          strokeWidth={1.3}
        />
        <text
          x={planOx - mixLenPx - 14}
          y={planOy + cabWidPx / 2 + 12}
          textAnchor="end"
          fontSize="8"
          fontFamily="var(--font-mono)"
          fill="var(--ink-2)"
        >
          RET
        </text>
      </g>

      {/* Electrical Control Box / Connector */}
      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "connector",
            id: "electrical-powerbalanced",
            label: "electrical-powerbalanced (Control Box)",
            relatedParams: [
              "PE_E___Voltage",
              "PE_E___MCA",
              "PE_E___NumberOfPoles",
              "PE_E___ApparentPower",
              ...(isHcb ? ["Control Box Width", "Control Box Height", "Control Box Depth"] : []),
            ],
          })
        }
      >
        <rect
          x={planOx + cabLenPx - 14}
          y={planOy + 4}
          width={18}
          height={18}
          fill={
            isSelected("connector", "electrical-powerbalanced")
              ? "var(--caution)"
              : "color-mix(in srgb, var(--caution) 18%, var(--page))"
          }
          stroke="var(--caution)"
          strokeWidth={1.4}
        />
        <text
          x={planOx + cabLenPx - 5}
          y={planOy + 16}
          textAnchor="middle"
          fontSize="9"
          fontWeight={700}
          fontFamily="var(--font-mono)"
          fill={isSelected("connector", "electrical-powerbalanced") ? "#fbf8f1" : "var(--caution)"}
        >
          ⚡
        </text>
      </g>

      {/* Pipe / Drain Connector */}
      <g
        className="cursor-pointer"
        onClick={() =>
          onSelect({
            kind: "connector",
            id: isHcb ? "pipe-drain" : "pipe-chw-supply",
            label: isHcb
              ? 'pipe-drain (3/4" FPT · offset ESTIMATED)'
              : "CHW / HW / Drain Pipe Stubs (6)",
            relatedParams: isHcb
              ? ["Drain Connection Size", "Drain Offset From Return", "Drain Elevation"]
              : ["CHW Pipe Size", "HW Pipe Size", "Drain Pipe Size"],
          })
        }
      >
        <circle
          cx={planOx + cabLenPx * 0.28}
          cy={planOy}
          r={5}
          fill={
            isSelected("connector", isHcb ? "pipe-drain" : "pipe-chw-supply")
              ? "var(--pea)"
              : "var(--page)"
          }
          stroke="var(--pea)"
          strokeWidth={1.5}
          strokeDasharray={isHcb ? "2 1.5" : undefined}
        />
        <text
          x={planOx + cabLenPx * 0.28 + 8}
          y={planOy - 4}
          fontSize="7.5"
          fontFamily="var(--font-mono)"
          fill="var(--ink-2)"
        >
          {isHcb ? "DRAIN (EST)" : "PIPING SIDE (6)"}
        </text>
      </g>

      {/* Dimension callout: Length A */}
      <line
        x1={planOx}
        y1={planOy + cabWidPx + clrPx * 0.72 + 12}
        x2={planOx + cabLenPx}
        y2={planOy + cabWidPx + clrPx * 0.72 + 12}
        stroke="var(--ink)"
        strokeWidth={0.9}
      />
      <text
        x={planOx + cabLenPx / 2}
        y={planOy + cabWidPx + clrPx * 0.72 + 23}
        textAnchor="middle"
        fontSize="9"
        fontWeight={600}
        fontFamily="var(--font-mono)"
        fill="var(--ink)"
      >
        L = {L.toFixed(1)} in {isHcb ? "(p.6·A)" : "(3230)"}
      </text>

      {/* Dimension callout: Width B */}
      <text
        x={planOx - mixLenPx - 8}
        y={planOy + 12}
        textAnchor="end"
        fontSize="8.5"
        fontFamily="var(--font-mono)"
        fill="var(--ink)"
      >
        W={W.toFixed(1)}&quot;
      </text>
      <text
        x={8}
        y={14}
        fontSize="9"
        fontWeight={600}
        fontFamily="var(--font-mono)"
        fill="var(--ink-2)"
      >
        PLAN · REF. LEVEL · {activeType}
      </text>
    </svg>
  );

  if (viewMode === "plan-only") return planSvg;

  const sideSvg = (
    <svg
      viewBox="0 0 320 175"
      className="block w-full select-none"
      aria-label={`Side elevation of ${family.shortName}`}
    >
      <rect x="0" y="0" width="320" height="175" fill="var(--artifact)" opacity="0.35" />
      <text
        x={8}
        y={14}
        fontSize="9"
        fontWeight={600}
        fontFamily="var(--font-mono)"
        fill="var(--ink-2)"
      >
        {isHcb
          ? `SIDE ELEV · MIX BOX ${toggles.mixingBox ? (toggles.mixingBoxOaTop ? "OA TOP" : "OA BTM") : "OFF"}`
          : `SIDE ELEV · DISCHARGE ${activeDischarge.letter} (${activeDischarge.provenance.toUpperCase()})`}
      </text>

      {/* Mixing box side view */}
      {isHcb && toggles.mixingBox && (
        <g>
          <rect
            x={sideOx - sideMixL}
            y={sideOy + 4}
            width={sideMixL}
            height={sideH - 4}
            fill="var(--artifact)"
            stroke="var(--ink)"
            strokeWidth={1.1}
          />
          {/* OA opening on Top or Bottom depending on toggle */}
          <rect
            x={sideOx - sideMixL + 6}
            y={toggles.mixingBoxOaTop ? sideOy - 4 : sideOy + sideH - 4}
            width={Math.max(16, sideMixL - 12)}
            height={8}
            fill="color-mix(in srgb, var(--commit) 25%, var(--page))"
            stroke="var(--commit)"
            strokeWidth={1.3}
          />
          <text
            x={sideOx - sideMixL / 2}
            y={toggles.mixingBoxOaTop ? sideOy - 7 : sideOy + sideH + 14}
            textAnchor="middle"
            fontSize="7.5"
            fontFamily="var(--font-mono)"
            fill="var(--commit)"
          >
            OA {toggles.mixingBoxOaTop ? "TOP" : "BTM"}
          </text>
        </g>
      )}

      {/* Main Cabinet Side Elevation */}
      <rect
        x={sideOx}
        y={sideOy}
        width={sideL}
        height={sideH}
        fill="var(--page)"
        stroke="var(--ink)"
        strokeWidth={1.5}
      />

      {/* CAP Discharge Hinge refLine `line-1` & moving nozzle */}
      {!isHcb && (
        <g
          className="cursor-pointer"
          onClick={() =>
            onSelect({
              kind: "toggle",
              id: "discharge-hinge",
              label: `Discharge Hinge · ${activeDischarge.label}`,
              relatedParams: [
                "Discharge",
                "Discharge Option",
                "Discharge Letter",
                "Supply Hinge Y",
                "Supply Hinge Z",
                "Supply Tip Y",
                "Supply Tip Z",
                "Supply Collar Depth",
              ],
            })
          }
        >
          {/* Coil/blower section split */}
          <line
            x1={sideOx + sideL * 0.42}
            y1={sideOy}
            x2={sideOx + sideL * 0.42}
            y2={sideOy + sideH}
            stroke="var(--line-2)"
            strokeDasharray="3 2"
          />
          <rect
            x={dischargePos.x}
            y={dischargePos.y}
            width={dischargePos.w}
            height={dischargePos.h}
            fill="color-mix(in srgb, var(--commit) 22%, var(--page))"
            stroke={activeDischarge.provenance === "estimated" ? "var(--caution)" : "var(--commit)"}
            strokeWidth={1.6}
            strokeDasharray={activeDischarge.provenance === "estimated" ? "3 2" : undefined}
          />
          <text
            x={sideOx + sideL / 2}
            y={sideOy + sideH + 24}
            textAnchor="middle"
            fontSize="8"
            fontFamily="var(--font-mono)"
            fill={activeDischarge.provenance === "estimated" ? "var(--caution)" : "var(--ink-2)"}
          >
            {activeDischarge.note}
          </text>
        </g>
      )}

      {/* Height dimension */}
      <text
        x={sideOx + sideL + 18}
        y={sideOy + sideH / 2 + 3}
        fontSize="8.5"
        fontFamily="var(--font-mono)"
        fill="var(--ink)"
      >
        H={H.toFixed(1)}&quot;
      </text>
    </svg>
  );

  const frontSvg = (
    <svg
      viewBox="0 0 260 175"
      className="block w-full select-none"
      aria-label={`Front supply elevation of ${family.shortName}`}
    >
      <rect x="0" y="0" width="260" height="175" fill="var(--artifact)" opacity="0.35" />
      <text
        x={8}
        y={14}
        fontSize="9"
        fontWeight={600}
        fontFamily="var(--font-mono)"
        fill="var(--ink-2)"
      >
        FRONT (SUPPLY FACE)
      </text>
      <rect
        x={elevOx}
        y={elevOy}
        width={elevW}
        height={elevH}
        fill="var(--page)"
        stroke="var(--ink)"
        strokeWidth={1.5}
      />
      {/* Supply opening */}
      <rect
        x={elevOx + Math.min(elevW - 22, supSide * scaleElev)}
        y={elevOy + Math.min(elevH - 18, supTop * scaleElev)}
        width={Math.max(16, supW * scaleElev)}
        height={Math.max(14, supH * scaleElev)}
        fill="color-mix(in srgb, var(--commit) 18%, var(--page))"
        stroke="var(--commit)"
        strokeWidth={1.5}
      />
      <text
        x={elevOx + Math.min(elevW - 22, supSide * scaleElev) + Math.max(16, supW * scaleElev) / 2}
        y={
          elevOy + Math.min(elevH - 18, supTop * scaleElev) + Math.max(14, supH * scaleElev) / 2 + 3
        }
        textAnchor="middle"
        fontSize="7.5"
        fontFamily="var(--font-mono)"
        fill="var(--commit)"
      >
        SUP
      </text>
      {/* Control box on front face */}
      {isHcb && (
        <rect
          x={elevOx + 2}
          y={elevOy + 4.2 * scaleElev}
          width={Math.max(12, 8.5 * scaleElev)}
          height={Math.max(16, 12.5 * scaleElev)}
          fill="color-mix(in srgb, var(--caution) 18%, var(--page))"
          stroke="var(--caution)"
          strokeWidth={1.2}
        />
      )}
      <text
        x={elevOx + elevW / 2}
        y={elevOy + elevH + 16}
        textAnchor="middle"
        fontSize="8.5"
        fontFamily="var(--font-mono)"
        fill="var(--ink-2)"
      >
        W={W.toFixed(1)}&quot; × H={H.toFixed(1)}&quot; · Ret {retW.toFixed(1)}×{retH.toFixed(1)}
      </text>
    </svg>
  );

  if (viewMode === "compact") {
    return (
      <div className="grid gap-2">
        <div className="border border-line bg-(--page)">{planSvg}</div>
        <div className="grid grid-cols-2 gap-2">
          <div className="border border-line bg-(--page)">{frontSvg}</div>
          <div className="border border-line bg-(--page)">{sideSvg}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-2">
      <div className="border border-line bg-(--page)">{planSvg}</div>
      <div className="grid grid-cols-2 gap-2">
        <div className="border border-line bg-(--page)">{frontSvg}</div>
        <div className="border border-line bg-(--page)">{sideSvg}</div>
      </div>
    </div>
  );
}
