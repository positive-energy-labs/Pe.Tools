/**
 * Variant A's spreadsheet behavior: one UI SDK primitive composed from the SDK's grid focus,
 * cell range, inline edit and virtualizer behaviors. It owns focus, selection, editing state
 * and which rows render; every value comes from and goes to the host through `options`.
 */
import {
  byCell,
  byCellRange,
  createCellRange,
  createGridFocus,
  createInlineEdit,
  createVirtualizer,
  definePrimitive,
  selects,
  textToCells,
  type CellRange,
  type GridCell,
  type VirtualItem,
} from "@ui-sdk/core";

export interface SheetOptions {
  rowCount: number;
  colCount: number;
  /** The text a cell shows now. */
  read: (row: number, col: number) => string;
  /** Hands one edit to the host. Returns false to keep the editor open (an empty draft, say). */
  commit: (row: number, col: number, text: string) => boolean;
  /** Hands a pasted block to the host, starting at `start`. */
  commitMany: (start: GridCell, block: string[][]) => void;
  /** A stable key per row, so measured sizes follow rows through filtering. */
  rowKey: (row: number) => string;
  onActiveChange?: (row: number | null) => void;
}

export interface SheetState {
  active: GridCell | null;
  range: CellRange | null;
  editing: string | null;
  items: VirtualItem[];
  size: number;
}

export const HEADER_HEIGHT = 28;
export const ROW_HEIGHT = 26;
export const cellId = (row: number, col: number) => `${row}:${col}`;
const parseId = (id: string): GridCell => {
  const [row, col] = id.split(":").map(Number);
  return { row: row!, col: col! };
};

export const sheet = definePrimitive({
  name: "sheet",
  options: {
    rowCount: "number",
    colCount: "number",
    read: "action",
    commit: "action",
    commitMany: "action",
    rowKey: "action",
    onActiveChange: "callback",
  },
  state: (_options: SheetOptions): SheetState => ({
    active: null,
    range: null,
    editing: null,
    items: [],
    size: 0,
  }),
  api: (context) => {
    const { store, options } = context;
    const virtual = createVirtualizer({
      count: () => options().rowCount,
      estimate: () => ROW_HEIGHT,
      key: (index) => options().rowKey(index),
      overscan: 6,
      scrollMargin: HEADER_HEIGHT,
      keep: () => {
        const active = store.get().active;
        return active ? [active.row] : [];
      },
    });
    context.onDestroy(
      virtual.subscribe(() => store.set({ items: virtual.items(), size: virtual.size() })),
    );
    let rowCount = options().rowCount;
    context.onOptions((next) => {
      if (next.rowCount === rowCount) return;
      rowCount = next.rowCount;
      const active = store.get().active;
      if (active && active.row >= rowCount) store.set({ active: null, range: null });
      virtual.refresh();
    });

    const reveal = (cell: GridCell) => virtual.scrollToIndex(cell.row);
    const grid = createGridFocus<SheetState>(context, {
      key: "active",
      rows: () => options().rowCount,
      cols: () => options().colCount,
      pageSize: () => 16,
      reveal,
      onMove: (cell) => options().onActiveChange?.(cell.row),
    });
    const range = createCellRange<SheetState>(context, {
      key: "range",
      grid,
      rows: () => options().rowCount,
      cols: () => options().colCount,
      reveal,
    });
    const edit = createInlineEdit<SheetState>(context, {
      key: "editing",
      value: (id) => {
        const { row, col } = parseId(id);
        return options().read(row, col);
      },
      commit: (id, text) => {
        const { row, col } = parseId(id);
        return options().commit(row, col, text);
      },
    });

    const step = (dRow: number, dCol: number) => {
      const active = grid.active();
      if (!active) return;
      const next = {
        row: Math.min(Math.max(active.row + dRow, 0), options().rowCount - 1),
        col: Math.min(Math.max(active.col + dCol, 0), options().colCount - 1),
      };
      // The editor's own cleanup returns focus to the cell it left once the input unmounts;
      // moving after that frame keeps the move from being undone.
      requestAnimationFrame(() => grid.focus(next, { reason: "imperative" }));
    };

    return {
      grid,
      range,
      edit,
      virtual,
      /** A key on a resting cell: editing first, then selection and movement. */
      cellKeydown(event: KeyboardEvent, id: string) {
        if (store.get().editing) return;
        if (edit.keydown(event, id)) return;
        if (
          (event.key === "Delete" || event.key === "Backspace") &&
          !event.ctrlKey &&
          !event.metaKey
        ) {
          const bounds = range.bounds(store.get());
          if (!bounds) return;
          event.preventDefault();
          const block = Array.from({ length: bounds.bottom - bounds.top + 1 }, () =>
            Array.from({ length: bounds.right - bounds.left + 1 }, () => ""),
          );
          options().commitMany({ row: bounds.top, col: bounds.left }, block);
          return;
        }
        range.keydown(event);
      },
      /** A key in the editor: Enter saves and moves down, Tab saves and moves right, Shift reverses. */
      inputKeydown(event: KeyboardEvent) {
        const { key, shiftKey } = event;
        if (!edit.inputKeydown(event)) return;
        if (key === "Enter") step(shiftKey ? -1 : 1, 0);
        else if (key === "Tab") step(0, shiftKey ? -1 : 1);
      },
      copy(event: ClipboardEvent) {
        const state = store.get();
        if (state.editing) return;
        const text = range.text(state, ({ row, col }) => options().read(row, col));
        event.preventDefault();
        event.clipboardData?.setData("text/plain", text);
        (globalThis as { __spikeCopy?: string }).__spikeCopy = text;
      },
      paste(event: ClipboardEvent) {
        const state = store.get();
        if (state.editing) return;
        const bounds = range.bounds(state);
        const text = event.clipboardData?.getData("text/plain") ?? "";
        if (!bounds || !text) return;
        event.preventDefault();
        options().commitMany({ row: bounds.top, col: bounds.left }, textToCells(text));
      },
    };
  },
  slots: (slot) => ({
    root: slot<{}, { items: VirtualItem[]; size: number; editing: string | null }>({
      role: "grid",
      keys: { none: "Focus stays on a cell, whose keydown handles them." },
      state: (state) => ({ items: state.items, size: state.size, editing: state.editing }),
      attrs: (_state, { api }) => ({
        "aria-rowcount": String(api.virtual.items().length),
        "aria-multiselectable": "true",
      }),
      on: {
        copy: (event, { api }) => api.copy(event as ClipboardEvent),
        paste: (event, { api }) => api.paste(event as ClipboardEvent),
      },
    }),
    scroller: slot({
      bind: (el, { api }) => api.virtual.connect(el),
    }),
    body: slot({}),
    row: slot<{ index: number }>({
      props: { index: "number" },
      role: "row",
      attrs: (_state, { props }) => ({ "aria-rowindex": String(props.index + 2) }),
    }),
    cell: slot<{ id: string; row: number; col: number }>({
      props: { id: "string", row: "number", col: "number" },
      role: "gridcell",
      focus: "roving",
      selects: selects({ active: byCell, range: byCellRange }),
      keys: [
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
        "mod+Home",
        "mod+End",
        "PageUp",
        "PageDown",
        "shift+ArrowUp",
        "shift+ArrowDown",
        "shift+ArrowLeft",
        "shift+ArrowRight",
        "shift+Home",
        "shift+End",
        "shift+ ",
        "mod+ ",
        "mod+a",
        "Escape",
        "Enter",
        "F2",
        "Delete",
        "Backspace",
      ],
      attrs: (state, { props, api }) => ({
        tabindex: api.grid.tabIndex(state, props),
        "aria-colindex": String(props.col + 1),
        "data-active": api.grid.isActive(state, props) ? "" : undefined,
        ...api.range.cellAttrs(state, props),
      }),
      on: {
        keydown: (event, { api, props }) => api.cellKeydown(event as KeyboardEvent, props.id),
        pointerdown: (event, { api, props }) => api.range.pointerdown(event as PointerEvent, props),
        dblclick: (event, { api, props }) => api.edit.dblclick(event as MouseEvent, props.id),
      },
      bind: (el, { api, props }) => api.range.bind(el, props),
    }),
    input: slot({
      attrs: () => ({ "aria-label": "Cell value" }),
      on: {
        keydown: (event, { api }) => api.inputKeydown(event as KeyboardEvent),
        focusout: (event, { api }) => api.edit.end("focus-out", event),
      },
      bind: (el, { api }) => api.edit.bindInput(el as HTMLInputElement),
    }),
  }),
});
