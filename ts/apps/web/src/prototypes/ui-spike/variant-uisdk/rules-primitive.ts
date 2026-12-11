/** Variant A's reorderable rule list: UI SDK's reorder + roving focus behaviors in one primitive. */
import { createReorder, createRovingFocus, definePrimitive, type ReorderDraft } from "@ui-sdk/core";

interface RulesOptions {
  value: string[];
  onValueChange?: (value: string[]) => void;
}
interface RulesState {
  value: string[];
  focused: string | null;
  moving: ReorderDraft | null;
}

export const rules = definePrimitive({
  name: "rules",
  options: { value: "list", onValueChange: "callback" },
  state: (options: RulesOptions): RulesState => ({
    value: options.value,
    focused: null,
    moving: null,
  }),
  sync: (options: RulesOptions) => ({ value: options.value }),
  api: (context) => ({
    roving: createRovingFocus<RulesState>(context, { slot: "item", key: "focused" }),
    reorder: createReorder<RulesState>(context, {
      slot: "item",
      key: "value",
      draft: "moving",
      set: (value) => {
        context.store.set({ value });
        context.options().onValueChange?.(value);
        return true;
      },
    }),
  }),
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
