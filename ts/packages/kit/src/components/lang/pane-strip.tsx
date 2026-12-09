import { useMemo } from "react";
import { useScopeKeys, type Chord, type ScopeKey } from "@pe/kit/keys";
import { Button } from "./button";
import { ButtonGroup } from "./button-group";
import type { FloaterSpec } from "./floater";
import { KeyHint } from "./key-hint";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

export interface StripOption {
  key: string;
  label: string;
  chord?: Chord;
  says?: string;
  busy?: boolean;
}

export interface PaneStripProps {
  modes?: {
    value: string;
    options: readonly StripOption[];
    onChange(key: string): void;
    label?: string;
  };
  floaters?: readonly FloaterSpec[];
  layers?: {
    value: readonly string[];
    options: readonly StripOption[];
    onToggle(key: string): void;
  };
}

type ToggleItem = {
  key: string;
  label: string;
  active: boolean;
  busy?: boolean;
  says?: string;
  chord?: Chord;
  onToggle: () => void;
};

function ToggleGroup({
  group,
  count,
  items,
}: {
  group: "floaters" | "layers";
  count: number;
  items: readonly ToggleItem[];
}) {
  const trigger = `${group} ${count}/${items.length}`;
  return (
    <div className="flex items-center">
      <span data-strip-inline={group} className="flex items-center">
        <ButtonGroup label={group}>
          {items.map((item) => (
            <Button
              key={item.key}
              kind="quiet"
              pressed={item.active}
              busy={item.busy}
              label={item.label}
              reason={item.says}
              onPress={item.onToggle}
            >
              {item.label}
            </Button>
          ))}
        </ButtonGroup>
      </span>
      <span data-strip-folded={group} className="hidden items-center">
        <Popover>
          <PopoverTrigger
            render={
              <Button kind="quiet" label={trigger}>
                {trigger}
              </Button>
            }
          />
          <PopoverContent side="bottom" align="end" className="p-1">
            <div className="flex flex-col gap-0.5">
              {items.map((item) => (
                <Button
                  key={item.key}
                  kind="quiet"
                  pressed={item.active}
                  busy={item.busy}
                  label={item.label}
                  reason={item.says}
                  onPress={item.onToggle}
                >
                  <span className="flex flex-1 items-center justify-between gap-2">
                    <span>{item.label}</span>
                    {item.chord ? <KeyHint hotkey={item.chord} /> : null}
                  </span>
                </Button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      </span>
    </div>
  );
}

/** Header strip for pane modes, floaters, and layers with container-query folding. */
export function PaneStrip({ modes, floaters, layers }: PaneStripProps) {
  const keys = useMemo<ScopeKey[]>(
    () => [
      ...(modes?.options ?? []).flatMap((o) =>
        o.chord
          ? [
              {
                hotkey: o.chord,
                label: o.label,
                says: o.says,
                callback: () => modes?.onChange(o.key),
              },
            ]
          : [],
      ),
      ...(floaters ?? []).flatMap((f) =>
        f.chord
          ? [
              {
                hotkey: f.chord,
                label: f.label,
                says: f.says,
                callback: () => f.onOpenChange(!f.open),
              },
            ]
          : [],
      ),
      ...(layers?.options ?? []).flatMap((o) =>
        o.chord
          ? [
              {
                hotkey: o.chord,
                label: o.label,
                says: o.says,
                callback: () => layers?.onToggle(o.key),
              },
            ]
          : [],
      ),
    ],
    [modes, floaters, layers],
  );
  useScopeKeys(keys);

  const hasModes = (modes?.options.length ?? 0) > 0;
  const hasFloaters = (floaters?.length ?? 0) > 0;
  const hasLayers = (layers?.options.length ?? 0) > 0;
  if (!hasModes && !hasFloaters && !hasLayers) return null;

  const activeLayers = new Set(layers?.value ?? []);
  return (
    <div
      data-slot="pane-strip"
      className="flex shrink-0 items-center gap-2 [&>*+*]:border-l [&>*+*]:border-line [&>*+*]:pl-2"
    >
      {hasModes && modes ? (
        <ButtonGroup label={modes.label ?? "mode"}>
          {modes.options.map((opt) => (
            <Button
              key={opt.key}
              kind="quiet"
              pressed={modes.value === opt.key}
              busy={opt.busy}
              label={opt.label}
              reason={opt.says}
              onPress={() => modes.onChange(opt.key)}
            >
              <span data-slot="strip-full">{opt.label}</span>
              <span data-slot="strip-abbr" aria-hidden="true" className="hidden">
                {opt.label.slice(0, 1)}
              </span>
            </Button>
          ))}
        </ButtonGroup>
      ) : null}
      {hasFloaters && floaters ? (
        <ToggleGroup
          group="floaters"
          count={floaters.filter((f) => f.open).length}
          items={floaters.map((f) => ({
            key: f.key,
            label: f.label,
            active: f.open,
            says: f.says,
            chord: f.chord,
            onToggle: () => f.onOpenChange(!f.open),
          }))}
        />
      ) : null}
      {hasLayers && layers ? (
        <ToggleGroup
          group="layers"
          count={layers.value.length}
          items={layers.options.map((o) => ({
            key: o.key,
            label: o.label,
            active: activeLayers.has(o.key),
            busy: o.busy,
            says: o.says,
            chord: o.chord,
            onToggle: () => layers.onToggle(o.key),
          }))}
        />
      ) : null}
    </div>
  );
}
