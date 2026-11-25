import { useRef, type KeyboardEvent, type ReactNode } from "react";

import { reachProps } from "./reach";
import { TooltipHint } from "./tooltip";
import "./index-tabs.css";

export type IndexTab<K extends string> = Readonly<{
  key: K;
  label: string;
  /** One count the tab carries: mono and regular for what a machine counted, strong (700) only
   *  for what is not saved. */
  count?: { value: number; unsaved?: boolean; says: string } | null;
  /** Why the page cannot open, said on hover; the tab stays in the order and is reachable. */
  refusal?: string;
}>;

/**
 * Index tabs: the page words of a stack of sheets, cut into the top edge of the
 * sheet they open. The pressed tab is the sheet's own material with no bottom edge, so tab and
 * sheet read as one piece of paper; the others sit lower, on a darker ground. Selection is a
 * fill, never a hue and never weight. A `tablist` with roving focus: Left and Right move and
 * open, Home and End jump. The caller owns which page is open and how it moves (`move`).
 */
export function IndexTabs<K extends string>({
  label,
  tabs,
  value,
  onChange,
  panel,
  end,
}: {
  label: string;
  tabs: readonly IndexTab<K>[];
  value: K;
  onChange: (next: K) => void;
  /** The id of the element the tabs control, for `aria-controls`. */
  panel?: string;
  /** What sits at the row's far end (a way back), outside the tablist. */
  end?: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const open = (i: number) => {
    const tab = tabs[(i + tabs.length) % tabs.length];
    if (!tab) return;
    list.current?.querySelector<HTMLElement>(`[data-index-tab="${tab.key}"]`)?.focus();
    if (!tab.refusal) onChange(tab.key);
  };
  const at = tabs.findIndex((tab) => tab.key === value);
  const onKey = (event: KeyboardEvent) => {
    const step =
      event.key === "ArrowRight"
        ? at + 1
        : event.key === "ArrowLeft"
          ? at - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : null;
    if (step === null) return;
    event.preventDefault();
    open(step);
  };
  return (
    <div data-index-tabs="">
      <div ref={list} role="tablist" aria-label={label} data-index-tablist="" onKeyDown={onKey}>
        {tabs.map((tab) => {
          const on = tab.key === value;
          const button = (
            <button
              {...reachProps()}
              key={tab.key}
              type="button"
              role="tab"
              id={`index-tab-${tab.key}`}
              aria-selected={on}
              aria-controls={on ? panel : undefined}
              aria-disabled={tab.refusal ? true : undefined}
              tabIndex={on ? 0 : -1}
              data-index-tab={tab.key}
              onClick={() => !tab.refusal && onChange(tab.key)}
            >
              {tab.label}
              {tab.count && tab.count.value > 0 && (
                <span
                  data-index-count=""
                  data-unsaved={tab.count.unsaved || undefined}
                  aria-label={tab.count.says}
                >
                  {tab.count.value}
                </span>
              )}
            </button>
          );
          return tab.refusal ? (
            <TooltipHint key={tab.key} content={tab.refusal}>
              {button}
            </TooltipHint>
          ) : (
            button
          );
        })}
      </div>
      {end && <span data-index-end="">{end}</span>}
    </div>
  );
}
