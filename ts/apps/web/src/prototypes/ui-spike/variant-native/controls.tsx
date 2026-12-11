/**
 * Variant B's hand-built controls on Chromium 158+ platform features: a searchable picker
 * popover, a dual-thumb range slider, a cascading native-popover menu and a pointer-physics
 * reorder list. Each is the smallest honest version of the behavior, not a library.
 */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

/* --------------------------------------------------------------- picker */

export interface PickOption {
  value: string;
  label: string;
  group: string;
}
export function Picker({
  id,
  options,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  options: PickOption[];
  value: string | null;
  onChange: (v: string | null) => void;
  placeholder: string;
}) {
  const [query, setQuery] = useState("");
  const [hi, setHi] = useState(0);
  const pop = useRef<HTMLDivElement>(null);
  const shown = options.filter((o) => o.label.toLowerCase().includes(query.toLowerCase()));
  const chosen = options.find((o) => o.value === value);
  const choose = (v: string | null) => {
    onChange(v);
    setQuery("");
    pop.current?.hidePopover();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const open = pop.current?.matches(":popover-open");
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return pop.current?.showPopover();
      setHi(
        (h) => (h + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(shown.length, 1),
      );
    } else if (e.key === "Enter" && open && shown[hi]) choose(shown[hi].value);
    else if (e.key === "Backspace" && query === "" && value) onChange(null);
  };
  const groups = [...new Set(shown.map((o) => o.group))];
  return (
    <>
      <label className={`spike-field nat-anchor-${id}`} htmlFor={`${id}-input`}>
        <input
          id={`${id}-input`}
          role="combobox"
          aria-controls={`${id}-pop`}
          aria-expanded={pop.current?.matches(":popover-open") ?? false}
          aria-autocomplete="list"
          placeholder={chosen ? chosen.label : placeholder}
          value={query}
          onChange={(e) => (setQuery(e.target.value), setHi(0), pop.current?.showPopover())}
          onFocus={() => pop.current?.showPopover()}
          onKeyDown={onKey}
        />
        {value ? (
          <button
            type="button"
            className="nat-icon-btn"
            aria-label="Clear filter"
            onClick={() => choose(null)}
          >
            ×
          </button>
        ) : null}
        <button
          type="button"
          className="nat-icon-btn"
          aria-label="Show filters"
          popoverTarget={`${id}-pop`}
        >
          ▾
        </button>
      </label>
      <div
        ref={pop}
        id={`${id}-pop`}
        popover="auto"
        role="listbox"
        className={`nat-pop nat-pop-list nat-pop-${id}`}
      >
        {shown.length === 0 ? (
          <p className="spike-empty nat-empty">No system or family matches.</p>
        ) : null}
        <ul className="spike-list">
          {groups.map((group) => (
            <li key={group}>
              <div className="spike-group-label">{group}</div>
              <ul className="nat-plain">
                {shown
                  .filter((o) => o.group === group)
                  .map((o) => (
                    <li
                      key={o.value}
                      role="option"
                      aria-selected={o.value === value}
                      data-highlighted={shown[hi]?.value === o.value ? "" : undefined}
                      className="spike-option"
                      onPointerMove={() => setHi(shown.indexOf(o))}
                      onPointerDown={(e) => (e.preventDefault(), choose(o.value))}
                    >
                      {o.label}
                      <small>{group.toLowerCase().replace(/s$/, "")}</small>
                    </li>
                  ))}
              </ul>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

/* --------------------------------------------------------------- slider */

export function RangeSlider({
  value,
  min,
  max,
  step,
  onChange,
  onCommit,
  label,
}: {
  value: [number, number];
  min: number;
  max: number;
  step: number;
  onChange: (v: [number, number]) => void;
  onCommit: (v: [number, number]) => void;
  label: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const snap = (n: number) => Math.min(max, Math.max(min, Math.round(n / step) * step));
  const set = (i: 0 | 1, n: number, commit = false) => {
    const next: [number, number] = [...value];
    next[i] = snap(i === 0 ? Math.min(n, value[1] - step) : Math.max(n, value[0] + step));
    onChange(next);
    if (commit) onCommit(next);
  };
  const fromX = (x: number) => {
    const r = track.current!.getBoundingClientRect();
    return min + ((x - r.left) / r.width) * (max - min);
  };
  const drag = (i: 0 | 1) => (e: PointerEvent<HTMLElement>) => {
    const thumb = e.currentTarget;
    thumb.setPointerCapture(e.pointerId);
    thumb.dataset.dragging = "";
    let latest = value;
    const move = (ev: globalThis.PointerEvent) => {
      const n = snap(fromX(ev.clientX));
      latest = [...value];
      latest[i] = i === 0 ? Math.min(n, value[1] - step) : Math.max(n, value[0] + step);
      set(i, n);
    };
    const up = () => {
      delete thumb.dataset.dragging;
      thumb.removeEventListener("pointermove", move);
      onCommit(latest);
    };
    thumb.addEventListener("pointermove", move);
    thumb.addEventListener("pointerup", up, { once: true });
  };
  const key = (i: 0 | 1) => (e: KeyboardEvent) => {
    const big = step * 8;
    const d = {
      ArrowLeft: -step,
      ArrowDown: -step,
      ArrowRight: step,
      ArrowUp: step,
      PageDown: -big,
      PageUp: big,
    }[e.key];
    if (d !== undefined) return (e.preventDefault(), set(i, value[i] + d, true));
    if (e.key === "Home") return (e.preventDefault(), set(i, min, true));
    if (e.key === "End") return (e.preventDefault(), set(i, max, true));
  };
  const pct = (n: number) => `${((n - min) / (max - min)) * 100}%`;
  return (
    <div className="nat-slider" aria-label={label}>
      <div
        ref={track}
        className="nat-slider-track"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("[role=slider]")) return;
          const n = fromX(e.clientX);
          set(Math.abs(n - value[0]) <= Math.abs(n - value[1]) ? 0 : 1, n, true);
        }}
      >
        <div
          className="nat-slider-fill"
          style={{ left: pct(value[0]), right: `calc(100% - ${pct(value[1])})` }}
        />
        {([0, 1] as const).map((i) => (
          <div
            key={i}
            role="slider"
            tabIndex={0}
            aria-label={i === 0 ? "Minimum velocity" : "Maximum velocity"}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={value[i]}
            className="nat-slider-thumb"
            style={{ left: pct(value[i]) }}
            onPointerDown={drag(i)}
            onKeyDown={key(i)}
          />
        ))}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- menu */

export interface MenuEntry {
  value: string;
  label: string;
  children?: MenuEntry[];
}
/** A `popover="auto"` menu; a submenu is another anchored popover its item opens on hover or ArrowRight. */
export function CascadingMenu({
  id,
  entries,
  onAction,
  children,
}: {
  id: string;
  entries: MenuEntry[];
  onAction: (v: string) => void;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const focusItem = (root: HTMLElement | null, dir: 1 | -1 | "first" | "last") => {
    const items = [...(root?.querySelectorAll<HTMLElement>(":scope > [role=menuitem]") ?? [])];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      dir === "first"
        ? 0
        : dir === "last"
          ? items.length - 1
          : (at + dir + items.length) % items.length;
    items[next]!.focus();
  };
  const level = (entries: MenuEntry[], popId: string, parent: HTMLElement | null) => (
    <div
      id={popId}
      popover="auto"
      role="menu"
      className={`nat-pop nat-menu nat-pop-${popId}`}
      ref={popId === `${id}-menu` ? menu : undefined}
      onToggle={(e) =>
        e.newState === "open" && requestAnimationFrame(() => focusItem(e.currentTarget, "first"))
      }
      onKeyDown={(e) => {
        const here = e.currentTarget;
        if (e.key === "ArrowDown") return (e.preventDefault(), focusItem(here, 1));
        if (e.key === "ArrowUp") return (e.preventDefault(), focusItem(here, -1));
        if (e.key === "Home") return (e.preventDefault(), focusItem(here, "first"));
        if (e.key === "End") return (e.preventDefault(), focusItem(here, "last"));
        if (e.key === "ArrowLeft" && parent)
          return (e.preventDefault(), e.stopPropagation(), here.hidePopover(), parent.focus());
      }}
    >
      {entries.map((entry) => {
        const subId = `${popId}-${entry.value}`;
        return entry.children ? (
          <div key={entry.value} className="nat-sub">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              className={`nat-menu-item nat-anchor-${subId}`}
              popoverTarget={subId}
              data-sub-trigger={entry.value}
              onPointerEnter={(e) =>
                document.getElementById(subId)?.showPopover({ source: e.currentTarget })
              }
              onKeyDown={(e) => {
                if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  document.getElementById(subId)?.showPopover({ source: e.currentTarget });
                }
              }}
            >
              {entry.label} <span aria-hidden>›</span>
            </button>
            {level(entry.children, subId, null)}
          </div>
        ) : (
          <button
            key={entry.value}
            type="button"
            role="menuitem"
            className="nat-menu-item"
            onClick={() => {
              onAction(entry.value);
              menu.current?.hidePopover();
            }}
          >
            {entry.label}
          </button>
        );
      })}
    </div>
  );
  return (
    <>
      <button
        type="button"
        className={`spike-btn nat-anchor-${id}-menu`}
        popoverTarget={`${id}-menu`}
        aria-haspopup="menu"
        data-actions-menu
      >
        {children}
      </button>
      {level(entries, `${id}-menu`, null)}
    </>
  );
}

/* -------------------------------------------------------------- reorder */

export function ReorderList({
  order,
  onOrder,
  render,
  label,
}: {
  order: string[];
  onOrder: (o: string[]) => void;
  render: (id: string, rank: number) => ReactNode;
  label: string;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [lifted, setLifted] = useState<string | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
  const shown = draft ?? order;
  const move = (from: number, to: number, src: string[]) => {
    const next = src.slice();
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item!);
    return next;
  };
  const drag = (id: string) => (e: PointerEvent<HTMLLIElement>) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    const items = [...list.current!.querySelectorAll<HTMLLIElement>("li")];
    const startY = e.clientY;
    const startIndex = order.indexOf(id);
    const mids = items.map((li) => {
      const r = li.getBoundingClientRect();
      return r.top + r.height / 2;
    });
    let current = order;
    let moved = false;
    el.setPointerCapture(e.pointerId);
    const onMove = (ev: globalThis.PointerEvent) => {
      const dy = ev.clientY - startY;
      if (!moved && Math.abs(dy) < 3) return;
      if (!moved) ((moved = true), setLifted(id));
      el.style.translate = `0 ${dy}px`;
      const y = mids[startIndex]! + dy;
      let to = mids.findIndex((m) => y < m);
      if (to < 0) to = mids.length - 1;
      const next = move(startIndex, to, order);
      if (next.join() !== current.join()) {
        current = next;
        setDraft(next);
        // Siblings slide into their new slots; the lifted item itself follows the pointer.
        items.forEach((li, i) => {
          if (li === el) return;
          const at = next.indexOf(order[i]!);
          li.style.translate = `0 ${(at - i) * (li.offsetHeight + 4)}px`;
        });
      }
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      items.forEach((li) => (li.style.translate = ""));
      setLifted(null);
      setDraft(null);
      if (moved && current !== order) onOrder(current);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp, { once: true });
    el.addEventListener("pointercancel", onUp, { once: true });
  };
  const key = (id: string) => (e: KeyboardEvent<HTMLLIElement>) => {
    const i = shown.indexOf(id);
    const items = [...list.current!.querySelectorAll<HTMLLIElement>("li")];
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (lifted === id) {
        if (draft) onOrder(draft);
        (setLifted(null), setDraft(null));
      } else (setLifted(id), setDraft(order));
      return;
    }
    if (e.key === "Escape" && lifted)
      return (e.preventDefault(), e.stopPropagation(), setLifted(null), setDraft(null));
    const d =
      e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowUp"
          ? -1
          : e.key === "Home"
            ? -i
            : e.key === "End"
              ? shown.length - 1 - i
              : 0;
    if (!d) return;
    e.preventDefault();
    const to = Math.min(Math.max(i + d, 0), shown.length - 1);
    if (lifted === id) setDraft(move(i, to, shown));
    else items[to]?.focus();
  };
  useEffect(() => {
    if (lifted) list.current?.querySelector<HTMLElement>(`[data-rule="${lifted}"]`)?.focus();
  }, [lifted, draft]);
  return (
    <ul
      ref={list}
      role="listbox"
      aria-label={label}
      aria-roledescription="sortable list"
      className="spike-rules"
    >
      {shown.map((id, i) => (
        <li
          key={id}
          role="option"
          aria-roledescription="sortable item"
          aria-selected={lifted === id}
          tabIndex={i === 0 ? 0 : -1}
          data-rule={id}
          data-lifted={lifted === id ? "" : undefined}
          className="spike-rule nat-rule"
          onPointerDown={drag(id)}
          onKeyDown={key(id)}
        >
          {render(id, i + 1)}
        </li>
      ))}
    </ul>
  );
}
