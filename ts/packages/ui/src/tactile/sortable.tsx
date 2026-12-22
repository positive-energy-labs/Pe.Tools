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
  value: string[];
  focused: string | null;
  moving: ReorderDraft | null;
}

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

export function Sortable(p: {
  label: string;
  value: readonly string[];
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
