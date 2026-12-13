import { useLayoutEffect, useRef, useState } from "react";
import { setTheme, useTheme, type Theme } from "@pe/ui/ground";
import { Surface } from "@pe/ui/pane";
import { Chip, OutcomeLine, Switcher } from "@pe/ui/write";
import { VariantSwitcher, VARIANTS, type VariantId } from "./components/VariantSwitcher";
import { useScheduleStore } from "./state/use-schedule-store";
import { VariantA } from "./variants/VariantA";
import { VariantB } from "./variants/VariantB";
import { VariantC } from "./variants/VariantC";
import { VariantD } from "./variants/VariantD";
import "./styles.css";

interface SchedulesProtoMountProps {
  readonly variant: VariantId;
  readonly onVariantChange: (next: VariantId) => void;
}

/**
 * Cleanroom Schedules protoui host.
 * Guards against R4Frame mounting unregistered routes inside both the hidden desk sheet
 * and the visible dock, so only the visible instance renders full-viewport with live hotkeys.
 */
export function SchedulesProtoMount({ variant, onVariantChange }: SchedulesProtoMountProps) {
  const probeRef = useRef<HTMLDivElement>(null);
  const [hiddenMount, setHiddenMount] = useState(false);

  useLayoutEffect(() => {
    const el = probeRef.current;
    if (!el) return;
    if (el.closest("[data-desk-sheet]")) {
      setHiddenMount(true);
    }
  }, []);

  if (hiddenMount) {
    return <div ref={probeRef} className="hidden" />;
  }

  return (
    <div ref={probeRef} className="contents">
      <SchedulesProtoStage variant={variant} onVariantChange={onVariantChange} />
    </div>
  );
}

function SchedulesProtoStage({ variant, onVariantChange }: SchedulesProtoMountProps) {
  const store = useScheduleStore();
  const theme = useTheme();
  const meta = VARIANTS.find((v) => v.id === variant) ?? VARIANTS[0]!;

  return (
    <div className="sn-root" data-proto="schedules-neon" data-variant={variant}>
      {/* Compact House Context Line */}
      <header
        data-ground="recess"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-line-2 px-3 py-1"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-strong">Schedules</span>
          <span className="text-ink-mute">·</span>
          <span className="truncate font-mono text-ink-2">Northgate-Medical-MEP.rvt</span>
          <Chip dashed hint="Stand-in fixture data seeded from real PE firm schedule JSONs">
            fixture
          </Chip>
          <span className="text-ink-mute">·</span>
          <span className="truncate text-ink-2">
            {meta.code} — {meta.name}
          </span>
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-3">
          <div className="flex max-w-md min-w-0 flex-1 justify-end">
            <OutcomeLine {...store.lastOutcome} />
          </div>
          <Switcher<Theme>
            label="Color theme"
            value={theme}
            onChange={setTheme}
            options={[
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
              { value: "auto", label: "Auto" },
            ]}
          />
        </div>
      </header>

      {/* Main Variant Surface */}
      <Surface>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col p-(--spacing-gutter)">
          {variant === "a" && <VariantA store={store} />}
          {variant === "b" && <VariantB store={store} />}
          {variant === "c" && <VariantC store={store} />}
          {variant === "d" && <VariantD store={store} />}
        </div>
      </Surface>

      {/* Fixed Bottom-Center Protoui Switcher Pill (gated out of prod builds) */}
      <VariantSwitcher value={variant} onChange={onVariantChange} />
    </div>
  );
}
