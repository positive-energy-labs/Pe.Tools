/**
 * The sheet's one editable number: write's `Cell`, its unit drawn inside the frame and its source
 * word beside it. Every sheet edit is a sheet `edits` request (the host writes Work and reprices), so
 * the cell commits a number, or null to clear when `clearable`; a refusal (busy, no fan) locks the
 * cell and says why.
 */
import { useHint } from "@pe/ui/overlay";
import { Cell } from "@pe/ui/write";
import type { Outcome } from "@pe/ui/write";

/** A refused write (`{message}`) is the cell's refused outcome: the cell keeps the draft and says why. */
/** overlay's hint, or nothing when there is no text (useHint takes none; see tracer-gaps). */
export const hintOf = (text?: string | null) => (text ? useHint(text) : {});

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
  /** The resolved value; null draws an empty box. */
  value: number | null;
  unit: string;
  digits: number;
  /** Where the value came from (firm, seed, typed, suggested, revit, none); null draws no word. */
  source: string | null;
  /** The source word's hint, when the word is short for something longer (a derived flow's provenance). */
  sourceTitle?: string;
  sourceWrap?: boolean;
  refusal: string | null;
  positive?: boolean;
  /** Emptying the box commits null (clear the typed value) instead of refusing. */
  clearable?: boolean;
  placeholder?: string;
  /**
   * The wrapper: `contents` (default) hands the box and the source word to the caller's grid as
   * two columns, so a list of cells aligns; a caller with no grid passes its own two-column grid.
   */
  className?: string;
  /** A promise holds the cell busy until the write lands, so a blur after Enter never commits twice. */
  onValue: (value: number | null) => void | Promise<unknown>;
  /**
   * The number in the box as it is typed, before Enter or leaving the box commits it: null for an
   * empty or unreadable box, undefined when the edit is abandoned (Escape). A verb beside the cell
   * reads it so it is live while the person types, not only after the commit.
   */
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
          {...hintOf(sourceTitle)}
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
