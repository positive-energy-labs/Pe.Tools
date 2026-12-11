import {
  createChange,
  createReorder,
  createRovingFocus,
  definePrimitive,
  type ReorderDraft,
} from "@ui-sdk/core";
import { createParts } from "@ui-sdk/react/primitive";
import type { ReactNode } from "react";

interface SortableOptions {
  value: string[];
  onValueChange?: (value: string[]) => void;
}
interface SortableState {
  /** The caller's order (controlled). */
  value: string[];
  /** The roving Tab stop. */
  focused: string | null;
  /** The move in progress; the list renders the draft's order until it drops or cancels. */
  moving: ReorderDraft | null;
}

/**
 * The SDK's reorder + roving focus behaviors as one primitive. The order is controlled: a drop
 * asks the caller through `onValueChange` and the draft stays on screen until the new `value`
 * arrives, so there is one displacement per move and no second copy of the order to drift.
 */
const sortable = definePrimitive({
  name: "sortable",
  options: { value: "list", onValueChange: "callback" },
  controlled: ["value"],
  state: (options: SortableOptions): SortableState => ({
    value: options.value,
    focused: null,
    moving: null,
  }),
  sync: (options: SortableOptions) => ({ value: options.value }),
  api: (context) => {
    const change = createChange(context);
    return {
      roving: createRovingFocus<SortableState>(context, { slot: "item", key: "focused" }),
      reorder: createReorder<SortableState>(context, {
        slot: "item",
        key: "value",
        draft: "moving",
        set: (value, details) => change("value", value, details),
      }),
    };
  },
  slots: (slot) => ({
    root: slot<{}, { order: string[] }>({
      role: "listbox",
      keys: { none: "Items handle their keys." },
      state: (state, { api }) => ({ order: api.reorder.order(state) }),
      attrs: () => ({ "aria-roledescription": "sortable list", "aria-orientation": "vertical" }),
    }),
    item: slot<{ value: string }, { moving: boolean; dragging: boolean }>({
      props: { value: "string" },
      role: "option",
      focus: "roving",
      keys: ["ArrowUp", "ArrowDown", "Home", "End", " ", "Enter", "Escape"],
      press: { none: "Space and Enter pick the item up and drop it in keydown." },
      state: (state, { api, key }) => ({
        moving: api.reorder.moving(state, key),
        dragging: api.reorder.dragging(state, key),
      }),
      attrs: (state, { api, key, props }) => ({
        "aria-roledescription": "sortable item",
        "aria-selected": String(api.reorder.moving(state, key)),
        tabindex: api.roving.tabIndex(state, { key, props }),
        "data-moving": api.reorder.moving(state, key) ? "" : undefined,
        "data-dragging": api.reorder.dragging(state, key) ? "" : undefined,
      }),
      on: {
        // Reorder first: once an item is picked up it owns every key; until then arrows rove.
        keydown: (event, { el, api, key }) =>
          api.reorder.keydown(event as KeyboardEvent, key) ||
          api.roving.keydown(event as KeyboardEvent, el!),
        pointerdown: (event, { api, key }) => api.reorder.pointerdown(event as PointerEvent, key),
      },
      bind: (el, part) => {
        const cleanups = [part.api.roving.bind(el, part), part.api.reorder.bind(el, part)];
        return () => cleanups.forEach((cleanup) => cleanup());
      },
    }),
  }),
});

const Parts = createParts(sortable, { root: "ul", item: "li" });

/**
 * A list a person puts in order. Drag a row (it lifts and follows the pointer while the others
 * make room), or focus one, press Space or Enter to pick it up, move it with the arrows, Home or
 * End, and press Space or Enter to drop; Escape puts it back. Arrows move focus between rows
 * until one is picked up. `children` draws one row from its id and its current position.
 */
export function Sortable(p: {
  /** The accessible name of the list. */
  label: string;
  /** Row ids in order. */
  value: readonly string[];
  /** Called once per finished move with the new order. */
  onValueChange: (value: string[]) => void;
  children: (id: string, index: number) => ReactNode;
  className?: string;
}) {
  return (
    <Parts.Root
      aria-label={p.label}
      className={p.className ? `pe-sortable ${p.className}` : "pe-sortable"}
      value={[...p.value]}
      onValueChange={p.onValueChange}
    >
      {({ order }) =>
        order.map((id, index) => (
          <Parts.Item key={id} value={id} className="pe-sortable-row">
            <span className="pe-sortable-grip" aria-hidden>
              ⋮⋮
            </span>
            {p.children(id, index)}
          </Parts.Item>
        ))
      }
    </Parts.Root>
  );
}
