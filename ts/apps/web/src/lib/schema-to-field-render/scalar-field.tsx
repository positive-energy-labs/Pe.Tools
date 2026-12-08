import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Input } from "@pe/kit/lang/input";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { Switch } from "@pe/kit/lang/switch";
import { FieldLabelRow, FieldMessages, FieldOptions } from "./field-metadata";
import {
  coercePrimitive,
  primitiveInputValue,
  type ResolvedFieldRendererProps,
  useFieldOptions,
  useSettingsField,
} from "./shared";

function SuggestionInput({
  id,
  value,
  onChange,
  suggestions,
  label,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  suggestions: readonly { value: string; label?: string }[];
  label: string;
  placeholder?: string;
}) {
  const [input, setInput] = useState<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const needle = value.trim().toLowerCase();
  const filtered = needle
    ? suggestions.filter(
        (s) =>
          s.value.toLowerCase().includes(needle) ||
          (s.label?.toLowerCase().includes(needle) ?? false),
      )
    : suggestions;
  type Item = CommandItem & { optionValue: string };
  const items: Item[] = filtered.map((s) => ({
    value: s.value,
    optionValue: s.value,
    label: <span className="face-mono">{s.value}</span>,
    meta: s.label && s.label !== s.value ? s.label : undefined,
  }));
  return (
    <>
      <input
        ref={setInput}
        id={id}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        autoComplete="off"
        className="dl-control w-full min-w-0 px-(--control-pad-x) t-small placeholder:text-ink-2 face-mono"
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
        }}
      />
      <Popover open={open && items.length > 0} onOpenChange={setOpen}>
        <PopoverContent
          anchor={input ?? undefined}
          initialFocus={false}
          finalFocus={false}
          aria-label={`${label} suggestions`}
          className="flex w-[min(28rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command<Item>
            label={`${label} suggestions`}
            owner={input}
            maxHeight="12rem"
            groups={[{ key: "suggestions", label: "", items }]}
            empty="no suggestions"
            onEscape={() => setOpen(false)}
            onPick={(item) => {
              onChange(item.optionValue);
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </>
  );
}

export function ScalarField({
  path,
  effectiveNodeRef,
  nodeType,
  label,
  isRequired,
  placeholder,
}: ResolvedFieldRendererProps) {
  const [selectOpen, setSelectOpen] = useState(false);
  const field = useSettingsField(path);
  const optionsState = useFieldOptions({
    node: effectiveNodeRef,
    fieldPath: path,
  });
  const { items, allowsCustomValue, mode } = optionsState;
  const sanitizedItems = items.filter((item) => item.value.trim().length > 0);
  const options = sanitizedItems.map((item) => item.value);
  const isBoolean = nodeType === "boolean";
  const isNumber = nodeType === "number" || nodeType === "integer";
  const shouldRenderSelect = options.length > 0 && (!allowsCustomValue || mode === "constraint");
  const description = effectiveNodeRef.description();
  const defaultValue = effectiveNodeRef.hasExplicitDefault()
    ? effectiveNodeRef.explicitDefault()
    : undefined;
  const currentText = primitiveInputValue(field.value);

  return (
    <div className="grid grid-cols-[minmax(9rem,0.7fr)_minmax(12rem,1.3fr)] items-start gap-x-3 gap-y-1">
      <FieldLabelRow
        label={label}
        htmlFor={path}
        required={isRequired}
        description={description}
        defaultValue={defaultValue}
        path={path}
      />
      <div className="min-w-0">
        {shouldRenderSelect ? (
          <Popover open={selectOpen} onOpenChange={setSelectOpen}>
            <PopoverTrigger
              kind="framed"
              aria-haspopup="listbox"
              aria-label={label}
              className="w-full justify-between"
            >
              <span className="min-w-0 truncate">
                {sanitizedItems.find((item) => item.value === currentText)?.label ?? (
                  <span className="text-ink-2">Select an option</span>
                )}
              </span>
              <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
            </PopoverTrigger>
            <PopoverContent
              aria-label={label}
              className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
            >
              <Command<CommandItem & { optionValue: string }>
                label={label}
                searchable={sanitizedItems.length > 8}
                autoFocus
                groups={[
                  {
                    key: "options",
                    label: "",
                    items: sanitizedItems.map((item) => ({
                      value: item.value,
                      label: item.label,
                      selected: item.value === currentText,
                      optionValue: item.value,
                    })),
                  },
                ]}
                empty="no options"
                onEscape={() => setSelectOpen(false)}
                onPick={(item) => {
                  field.change(item.optionValue);
                  setSelectOpen(false);
                }}
              />
            </PopoverContent>
          </Popover>
        ) : isBoolean ? (
          <div className="flex h-7 items-center gap-2">
            <Switch
              checked={Boolean(field.value)}
              id={path}
              size="sm"
              onCheckedChange={field.change}
            />
            <span className="face-mono text-ink-2">{field.value ? "Enabled" : "Disabled"}</span>
          </div>
        ) : options.length > 0 && allowsCustomValue ? (
          <SuggestionInput
            id={path}
            label={label}
            value={currentText}
            onChange={(text) => field.change(isNumber ? coercePrimitive(text, nodeType) : text)}
            suggestions={sanitizedItems}
            placeholder={placeholder}
          />
        ) : (
          <Input
            id={path}
            face="mono"
            type={isNumber ? "number" : "text"}
            value={currentText}
            onChange={(event) => {
              field.change(
                isNumber
                  ? coercePrimitive(event.currentTarget.value, nodeType)
                  : event.currentTarget.value,
              );
            }}
            placeholder={placeholder}
          />
        )}
      </div>
      <div className="col-start-2 empty:hidden">
        <FieldOptions options={optionsState} />
      </div>
      <div className="col-start-2 empty:hidden">
        <FieldMessages messages={field.errors} compact />
      </div>
    </div>
  );
}
