/**
 * Shared provenance marks, validation helpers, and house keys for `/proto-r2-family`.
 */
import { Chip } from "@pe/ui/write";
import type { ParamDef } from "./model";
import { KIND_LABEL, type Evidence } from "./provenance";

export function ProvMark({
  e,
  quiet,
  onClick,
}: {
  readonly e: Evidence;
  readonly quiet?: boolean;
  readonly onClick?: () => void;
}) {
  const off = e.kind === "cited" && e.agrees === false;
  const tone = off
    ? "alarm"
    : e.kind === "ungrounded"
      ? e.mark === "revit"
        ? undefined
        : "alarm"
      : e.kind === "cited"
        ? "done"
        : e.kind === "estimated"
          ? "caution"
          : undefined;
  const chip = (
    <Chip tone={tone} dashed={e.kind === "estimated"} hint={`${KIND_LABEL[e.kind]} · ${e.basis}`}>
      {e.mark}
      {off ? " ≠" : ""}
    </Chip>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={(ev) => {
          ev.stopPropagation();
          onClick();
        }}
        className="r2f-mark cursor-pointer border-0 bg-transparent p-0"
      >
        {chip}
      </button>
    );
  }
  return (
    <span className={quiet ? "r2f-mark text-ink-2" : "r2f-mark"} data-prov={e.kind}>
      {chip}
    </span>
  );
}

/** Key of mark + word (Doctrine I6: no sentences). */
export function ProvKey() {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ink-2">
      {(
        [
          ["p.6 J", "CITED", false, "done"],
          ["fx", "DERIVED", false, undefined],
          ["est", "ESTIMATED", true, "caution"],
          ["?", "UNGROUNDED", false, "alarm"],
          ["p.6 J ≠", "SHEET DIFFERS", false, "alarm"],
        ] as const
      ).map(([mark, word, dashed, tone]) => (
        <span key={word} className="inline-flex items-center gap-1">
          <Chip dashed={dashed} tone={tone}>
            {mark}
          </Chip>
          <span className="caps text-small">{word}</span>
        </span>
      ))}
    </span>
  );
}

/** Validate a user cell edit against parameter type & formula lock before staging. */
export function acceptParamEdit(
  param: string,
  def: ParamDef | undefined,
  raw: string,
): { readonly value: string } | { readonly refusal: string } {
  const trimmed = raw.trim();
  if (!def) return { refusal: `${param} is not defined on this family` };
  if (def.formula) return { refusal: `Computed by formula: ${def.formula}` };
  if (trimmed === "") return { value: "" };
  const isLength = def.dataType === "Length" || def.sharedSpecId?.includes(":length");
  if (isLength) {
    const m = trimmed.match(/^(-?\d*\.?\d+)\s*(in|ft|"|')?$/i);
    if (!m) return { refusal: `Expected a length (e.g. 24in or 2ft), got "${trimmed}"` };
    const n = parseFloat(m[1]!);
    if (n < 0 && !/offset/i.test(param))
      return { refusal: `Length cannot be negative (${trimmed})` };
    return {
      value: m[2] ? `${n}${m[2].toLowerCase() === "ft" || m[2] === "'" ? "ft" : "in"}` : `${n}in`,
    };
  }
  if (def.dataType === "YesNo") {
    if (/^(yes|true|1)$/i.test(trimmed)) return { value: "Yes" };
    if (/^(no|false|0)$/i.test(trimmed)) return { value: "No" };
    return { refusal: `Expected Yes or No for ${param}` };
  }
  return { value: trimmed };
}
