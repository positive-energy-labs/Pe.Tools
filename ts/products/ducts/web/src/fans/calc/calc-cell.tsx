import { useHint } from "@pe/ui/overlay";
import { Cell } from "@pe/ui/write";
import type { Outcome } from "@pe/ui/write";

export const settled = async (out: void | Promise<unknown>): Promise<Outcome | null> => {
  const result = await out;
  return result && typeof result === "object" && "message" in result
    ? { kind: "refused", text: String(result.message) }
    : null;
};

export function CalcCell({
  label,
  value,
  unit,
  digits,
  source,
  sourceTitle,
  sourceWrap = false,
  refusal,
  positive = false,
  clearable = false,
  placeholder,
  className = "contents",
  onValue,
  onDraft,
}: {
  label: string;
  value: number | null;
  unit: string;
  digits: number;
  source: string | null;
  sourceTitle?: string;
  sourceWrap?: boolean;
  refusal: string | null;
  positive?: boolean;
  clearable?: boolean;
  placeholder?: string;
  className?: string;
  onValue: (value: number | null) => void | Promise<unknown>;
  onDraft?: (value: number | null | undefined) => void;
}) {
  const number = (typed: string) => {
    const n = Number(typed.trim());
    return typed.trim() && Number.isFinite(n) && n >= 0 && !(positive && n <= 0) ? n : null;
  };
  return (
    <span
      className={className}
      data-sheet-cell={label}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={onDraft && ((event) => void (event.key === "Escape" && onDraft(undefined)))}
    >
      <Cell
        label={label}
        value={value == null ? null : Number(value.toFixed(digits))}
        unit={unit}
        placeholder={placeholder}
        locked={refusal}
        onDraft={onDraft && ((typed) => onDraft(number(typed)))}
        parse={(typed) => {
          if (!typed.trim()) {
            if (clearable) return null;
            throw Error("Type a number");
          }
          const n = number(typed);
          if (n == null)
            throw Error(positive ? "Type a number above zero" : "Type a number of zero or more");
          return n;
        }}
        commit={(n) => (n === value ? null : settled(onValue(n as number | null)))}
      />
      {source != null && (
        <span
          {...useHint(sourceTitle)}
          className={`text-small min-w-0 text-ink-2 ${sourceWrap ? "whitespace-normal" : "truncate"}`}
          data-input-source={source}
          data-tone={source === "none" ? "alarm" : undefined}
        >
          {source}
        </span>
      )}
    </span>
  );
}
