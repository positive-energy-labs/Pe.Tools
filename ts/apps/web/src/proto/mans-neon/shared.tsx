import { Button, Chip, Switcher } from "@pe/ui/write";
import { RotateCcw } from "lucide-react";
import { calcBlowerDoorCfm50, formatRatio } from "./calc";
import { useMansWorkbench } from "./store";
import type { EvaluatedUnit, ProjectId } from "./types";

export function ratioTone(
  ratio: number | null,
  min = 0.95,
  warnMax = 1.35,
): "alarm" | "caution" | "done" | undefined {
  if (ratio === null) return undefined;
  if (ratio < min) return "alarm";
  if (ratio > warnMax) return "caution";
  return "done";
}

export function RatioBulletGauge({
  ratio,
  min = 0.95,
  targetMax = 1.25,
  warnMax = 1.35,
  label,
}: {
  ratio: number | null;
  min?: number;
  targetMax?: number;
  warnMax?: number;
  label?: string;
}) {
  if (ratio === null) {
    return <span className="mn-mono text-ink-mute">—</span>;
  }
  const scaleMin = 0.4;
  const scaleMax = 2.0;
  const toPct = (v: number) =>
    Math.max(0, Math.min(100, ((v - scaleMin) / (scaleMax - scaleMin)) * 100));
  const tone = ratioTone(ratio, min, warnMax);
  const bandLeft = toPct(min);
  const bandWidth = toPct(targetMax) - bandLeft;
  const tickPos = toPct(ratio);

  return (
    <span
      className="mn-gauge"
      title={label ? `${label}: ${ratio.toFixed(2)}× (target ${min}–${targetMax}×)` : undefined}
    >
      <span className="mn-gauge-track">
        <span className="mn-gauge-band" style={{ left: `${bandLeft}%`, width: `${bandWidth}%` }} />
        <span className="mn-gauge-tick" data-tone={tone} style={{ left: `${tickPos}%` }} />
      </span>
      <span className="mn-mono" data-tone={tone}>
        {formatRatio(ratio)}
      </span>
    </span>
  );
}

export function WorkbenchTopBar({ subtitle }: { subtitle: string }) {
  const wb = useMansWorkbench();
  const { conditions, scopes } = wb.fixture;
  const primaryScope = scopes[0];
  const cfm50 = primaryScope ? calcBlowerDoorCfm50(primaryScope.volumeCf, primaryScope.ach50) : 0;
  const alarmCount = wb.evaluated.filter((e) => e.status === "alarm").length;
  const overrideCount = wb.evaluated.reduce((s, e) => s + e.overrideCount, 0);

  return (
    <header className="mn-topbar">
      <div className="mn-brand">
        <h1 className="mn-title">Manual S</h1>
        <span className="text-ink-2 text-[11px] truncate max-w-[230px]" title={subtitle}>
          {subtitle}
        </span>
      </div>

      <Switcher<ProjectId>
        label="Active Project"
        value={wb.projectId}
        onChange={wb.switchProject}
        options={[
          {
            value: "chadds-ford",
            label: "Chadds Ford · 4A",
            hint: "Avondale, PA · 36 FC + Plant + Wine + UH",
          },
          { value: "osuri", label: "Osuri · 2A", hint: "Austin, TX · 6 OU / 8 IU DSB + Vent" },
        ]}
      />

      <div className="mn-cond-strip">
        <span className="mn-cond-item">
          <span className="mn-cond-label">Station</span>
          <span className="mn-mono">{conditions.station}</span>
        </span>
        <span className="mn-cond-item">
          <span className="mn-cond-label">Cool</span>
          <span className="mn-mono">
            {conditions.coolOdtDb}° → {conditions.coolIdtDb}/{conditions.coolIdtWb}°F
          </span>
        </span>
        <span className="mn-cond-item">
          <span className="mn-cond-label">Heat</span>
          <span className="mn-mono">
            {conditions.heatOdtWb ?? conditions.heatOdtDb}°{conditions.heatOdtWb ? "WB" : "DB"} →{" "}
            {conditions.heatIdt}°F
          </span>
        </span>
        <span className="mn-cond-item">
          <span className="mn-cond-label">Tightness</span>
          <span className="mn-mono">
            {primaryScope?.ach50 ?? 3} ACH50 · {cfm50.toLocaleString()} CFM50
          </span>
        </span>
      </div>

      <div className="mn-topbar-actions">
        {alarmCount > 0 && (
          <Chip tone="alarm" hint="Units under capacity or missing RHVAC/Revit binding">
            {alarmCount} alarm{alarmCount === 1 ? "" : "s"}
          </Chip>
        )}
        <Chip tone="caution" hint="Explicit auditable manual overrides">
          {overrideCount} overrides
        </Chip>
        <Chip
          tone={wb.stagedChangeCount > 0 ? "pea" : undefined}
          hint="Local staged edits ready for Revit sync"
        >
          {wb.stagedChangeCount} staged
        </Chip>
        <Button
          kind="quiet"
          label="Reset fixture"
          icon={<RotateCcw size={13} />}
          onPress={wb.resetProject}
        />
      </div>
    </header>
  );
}

export function unitKindLabel(kind: EvaluatedUnit["unit"]["kind"]): string {
  switch (kind) {
    case "plant-wwhp":
      return "WWHP Plant";
    case "plant-boiler":
      return "Boiler Plant";
    case "outdoor-vrf":
      return "VRF Outdoor";
    case "fan-coil":
      return "Fan Coil";
    case "indoor-vrf":
      return "VRF Indoor";
    case "wine":
      return "Wine Split";
    case "unit-heater":
      return "Unit Heater";
  }
}
