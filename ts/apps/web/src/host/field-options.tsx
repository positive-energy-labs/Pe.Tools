import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { Command, type CommandItem } from "@pe/kit/lang/command";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { previousOf, type FieldOptionsData } from "#/host/resource-state";
import type { Reading } from "@pe/agent-contracts";

export type FieldOption = {
  value: string;
  label: string;
  description?: string | null;
  metadata?: Record<string, string> | null;
};

export type FieldOptionStatus = "ready" | "pending" | "failed";

/** A field-options Reading as a picker draws it: pending and failed are states of the list, never an empty list (R7). */
export function pickerOptions(reading: Reading<FieldOptionsData>) {
  const items: FieldOption[] = previousOf(reading)?.items ?? [];
  const status: FieldOptionStatus =
    reading.state === "ready" ? "ready" : reading.state === "failed" ? "failed" : "pending";
  return { items, status };
}

function ValueChips({ labels, none }: { labels: readonly ReactNode[]; none: ReactNode }) {
  if (!labels.length) return <span className="truncate text-ink-2">{none}</span>;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1 py-0.5">
      {labels.map((label, index) => (
        <span key={index} className="rounded-sm bg-ink-2/10 px-1 whitespace-nowrap">
          {label}
        </span>
      ))}
    </span>
  );
}

const statusHeader = (status?: FieldOptionStatus) =>
  status === "pending" ? (
    <OutcomeLine kind="busy" label="Reading live values…" />
  ) : status === "failed" ? (
    <OutcomeLine kind="error" label="Could not read live values" />
  ) : null;

export function FieldOptionSelect({
  items,
  value,
  fallbackLabel,
  placeholder,
  disabled,
  status,
  onChange,
}: {
  items: FieldOption[];
  value?: string;
  fallbackLabel?: string;
  placeholder: string;
  disabled?: boolean;
  status?: FieldOptionStatus;
  onChange: (option: FieldOption) => void;
}) {
  const [open, setOpen] = useState(false);
  // A value the live document no longer offers stays visible, stated stale, never silently lost.
  const choices = useMemo(() => {
    if (!value || items.some((item) => item.value === value)) return items;
    return [
      {
        value,
        label: fallbackLabel ? `${fallbackLabel} (unavailable)` : `${value} (unavailable)`,
        stale: true,
      },
      ...items,
    ];
  }, [fallbackLabel, items, value]);
  const selected = choices.find((item) => item.value === value);

  type OptionItem = CommandItem & { option: FieldOption & { stale?: boolean } };
  const commandItems: OptionItem[] = choices.map((option) => {
    const desc = "description" in option ? option.description : undefined;
    return {
      value: option.value,
      label: option.label,
      sub: desc ?? undefined,
      lines: desc ? 2 : 1,
      refusal: "stale" in option && option.stale ? "not in the model now" : null,
      selected: option.value === value,
      option,
    };
  });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        kind="framed"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-label={placeholder}
        className="w-full justify-between"
      >
        <span className="min-w-0 truncate">
          {selected?.label ?? <span className="text-ink-2">{placeholder}</span>}
        </span>
        <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
      </PopoverTrigger>
      <PopoverContent
        aria-label={placeholder}
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<OptionItem>
          label={placeholder}
          searchable={choices.length > 8}
          autoFocus
          header={statusHeader(status)}
          groups={[{ key: "options", label: "", items: commandItems }]}
          empty={
            choices.length === 0
              ? "the live document offers no values"
              : "no matching live document values"
          }
          onEscape={() => setOpen(false)}
          onPick={({ option }) => {
            if (status === undefined || status === "ready") onChange(option);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export function FieldOptionPicker({
  items,
  values,
  disabled,
  status,
  onChange,
}: {
  items: FieldOption[];
  values: string[];
  disabled?: boolean;
  status?: FieldOptionStatus;
  onChange: (values: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const choices = useMemo(() => {
    const missing = values
      .filter((value) => !items.some((item) => item.value === value))
      .map((value) => ({ value, label: `${value} (unavailable)`, stale: true }));
    return [...missing, ...items];
  }, [items, values]);
  const labels = choices.filter((item) => values.includes(item.value)).map((item) => item.label);

  type OptionItem = CommandItem & { optionValue: string };
  const commandItems: OptionItem[] = choices.map((option) => ({
    value: option.value,
    label: option.label,
    sub: "description" in option ? (option.description ?? undefined) : undefined,
    lines: "description" in option && option.description ? 2 : 1,
    refusal: "stale" in option && option.stale ? "not in the model now" : null,
    selected: values.includes(option.value),
    optionValue: option.value,
  }));

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        kind="framed"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-label="Source elements"
        className="w-full justify-between"
      >
        <ValueChips labels={labels} none="All elements in the category" />
        <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
      </PopoverTrigger>
      <PopoverContent
        aria-label="Source elements"
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<OptionItem>
          label="Source elements"
          autoFocus
          header={statusHeader(status)}
          groups={[{ key: "elements", label: "", items: commandItems }]}
          empty={
            choices.length === 0
              ? "the live document has no elements in the category"
              : "no matching live document elements"
          }
          footer={
            <span className="t-small text-ink-2">
              {values.length === 0
                ? "All elements in the category"
                : `${values.length} specific element(s)`}
            </span>
          }
          onEscape={() => setOpen(false)}
          onPick={({ optionValue }) => {
            if (status !== undefined && status !== "ready") return;
            const next = values.includes(optionValue)
              ? values.filter((v) => v !== optionValue)
              : [...values, optionValue];
            onChange(next);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
