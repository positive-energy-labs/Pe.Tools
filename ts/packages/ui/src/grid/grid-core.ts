export interface GridCellCoord {
  readonly row: number;
  readonly col: number;
}

export interface GridBounds {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

export interface GridSize {
  readonly rows: number;
  readonly cols: number;
  readonly pageSize: number;
}

export interface GridDraft {
  readonly cell: GridCellCoord;
  readonly rowId: string;
  readonly columnKey: string;
  readonly originalValue?: string;
  readonly text: string;
  readonly refused?: string;
}

export interface GridState {
  readonly active: GridCellCoord | null;
  readonly anchor: GridCellCoord | null;
  readonly extent: GridCellCoord | null;
  readonly draft: GridDraft | null;
}

export const initialGridState: GridState = {
  active: null,
  anchor: null,
  extent: null,
  draft: null,
};

export function sameCell(a: GridCellCoord | null, b: GridCellCoord | null): boolean {
  return a !== null && b !== null && a.row === b.row && a.col === b.col;
}

export function clampCell(cell: GridCellCoord, size: GridSize): GridCellCoord {
  if (size.rows <= 0 || size.cols <= 0) {
    return { row: 0, col: 0 };
  }
  return {
    row: Math.min(Math.max(cell.row, 0), size.rows - 1),
    col: Math.min(Math.max(cell.col, 0), size.cols - 1),
  };
}

export function boundsOf(state: GridState): GridBounds | null {
  const start = state.anchor ?? state.active;
  const end = state.extent ?? state.active;
  if (!start || !end) return null;
  return {
    top: Math.min(start.row, end.row),
    left: Math.min(start.col, end.col),
    bottom: Math.max(start.row, end.row),
    right: Math.max(start.col, end.col),
  };
}

export function inBounds(bounds: GridBounds | null, cell: GridCellCoord): boolean {
  return (
    bounds !== null &&
    cell.row >= bounds.top &&
    cell.row <= bounds.bottom &&
    cell.col >= bounds.left &&
    cell.col <= bounds.right
  );
}

export function edgesOf(bounds: GridBounds, cell: GridCellCoord): string | undefined {
  const edges: string[] = [];
  if (cell.row === bounds.top) edges.push("top");
  if (cell.row === bounds.bottom) edges.push("bottom");
  if (cell.col === bounds.left) edges.push("left");
  if (cell.col === bounds.right) edges.push("right");
  return edges.length > 0 ? edges.join(" ") : undefined;
}

function movedCell(
  key: string,
  mods: { readonly ctrl: boolean; readonly shift: boolean },
  from: GridCellCoord,
  size: GridSize,
): GridCellCoord | null {
  if (size.rows <= 0 || size.cols <= 0) return null;
  const lastRow = size.rows - 1;
  const lastCol = size.cols - 1;
  switch (key) {
    case "ArrowUp":
      return { row: from.row - 1, col: from.col };
    case "ArrowDown":
      return { row: from.row + 1, col: from.col };
    case "ArrowLeft":
      return { row: from.row, col: from.col - 1 };
    case "ArrowRight":
      return { row: from.row, col: from.col + 1 };
    case "Tab":
      return { row: from.row, col: from.col + (mods.shift ? -1 : 1) };
    case "Home":
      return mods.ctrl ? { row: 0, col: 0 } : { row: from.row, col: 0 };
    case "End":
      return mods.ctrl ? { row: lastRow, col: lastCol } : { row: from.row, col: lastCol };
    case "PageUp":
      return { row: from.row - size.pageSize, col: from.col };
    case "PageDown":
      return { row: from.row + size.pageSize, col: from.col };
    default:
      return null;
  }
}

export type GridAction =
  | { readonly type: "focus"; readonly cell: GridCellCoord; readonly shift?: boolean }
  | {
      readonly type: "key";
      readonly key: string;
      readonly shift: boolean;
      readonly ctrl: boolean;
      readonly size: GridSize;
    }
  | { readonly type: "paint"; readonly cell: GridCellCoord }
  | {
      readonly type: "edit";
      readonly text?: string;
      readonly refused?: string;
      readonly rowId: string;
      readonly columnKey: string;
      readonly originalValue?: string;
    }
  | { readonly type: "draft"; readonly text: string }
  | { readonly type: "settle" }
  | { readonly type: "clamp"; readonly size: GridSize }
  | {
      readonly type: "reconcile";
      readonly active: GridCellCoord | null;
      readonly anchor: GridCellCoord | null;
      readonly extent: GridCellCoord | null;
      readonly draft: GridDraft | null;
    };

export function reduceGrid(state: GridState, action: GridAction): GridState {
  switch (action.type) {
    case "focus": {
      if (action.shift && state.active) {
        return {
          ...state,
          anchor: state.anchor ?? state.active,
          extent: action.cell,
        };
      }
      if (sameCell(state.active, action.cell) && state.anchor === null && state.extent === null) {
        return state;
      }
      return {
        ...state,
        active: action.cell,
        anchor: null,
        extent: null,
      };
    }

    case "paint": {
      if (!state.active || sameCell(action.cell, state.extent ?? state.active)) {
        return state;
      }
      return {
        ...state,
        anchor: state.anchor ?? state.active,
        extent: action.cell,
      };
    }

    case "edit": {
      if (!state.active) return state;
      const draft: GridDraft = {
        cell: state.active,
        rowId: action.rowId,
        columnKey: action.columnKey,
        ...(action.originalValue !== undefined ? { originalValue: action.originalValue } : {}),
        text: action.text ?? "",
        refused: action.refused,
      };
      return {
        ...state,
        draft,
      };
    }

    case "draft": {
      if (!state.draft) return state;
      return {
        ...state,
        draft: {
          ...state.draft,
          text: action.text,
          refused: undefined,
        },
      };
    }

    case "settle": {
      return state.draft ? { ...state, draft: null } : state;
    }

    case "clamp": {
      if (action.size.rows <= 0 || action.size.cols <= 0) {
        return state.active || state.anchor || state.extent || state.draft
          ? initialGridState
          : state;
      }
      const active = state.active ? clampCell(state.active, action.size) : null;
      const anchor = state.anchor ? clampCell(state.anchor, action.size) : null;
      const extent = state.extent ? clampCell(state.extent, action.size) : null;
      const draft = state.draft
        ? { ...state.draft, cell: clampCell(state.draft.cell, action.size) }
        : null;
      if (
        sameCell(active, state.active) &&
        sameCell(anchor, state.anchor) &&
        sameCell(extent, state.extent) &&
        (!state.draft || (draft !== null && sameCell(draft.cell, state.draft.cell)))
      ) {
        return state;
      }
      return { active, anchor, extent, draft };
    }

    case "reconcile": {
      if (
        (action.active === state.active || sameCell(action.active, state.active)) &&
        (action.anchor === state.anchor || sameCell(action.anchor, state.anchor)) &&
        (action.extent === state.extent || sameCell(action.extent, state.extent)) &&
        action.draft === state.draft
      ) {
        return state;
      }
      return {
        active: action.active,
        anchor: action.anchor,
        extent: action.extent,
        draft: action.draft,
      };
    }

    case "key": {
      const { key, shift, ctrl, size } = action;
      if (!state.active || size.rows <= 0 || size.cols <= 0) return state;

      if (key === "Escape") {
        return state.anchor ? { ...state, anchor: null, extent: null } : state;
      }

      if (key === " " && shift) {
        const b = boundsOf(state);
        if (!b) return state;
        return {
          ...state,
          anchor: { row: b.top, col: 0 },
          extent: { row: b.bottom, col: size.cols - 1 },
        };
      }

      if (key === " " && ctrl) {
        const b = boundsOf(state);
        if (!b) return state;
        return {
          ...state,
          anchor: { row: 0, col: b.left },
          extent: { row: size.rows - 1, col: b.right },
        };
      }

      if ((key === "a" || key === "A") && ctrl) {
        return {
          ...state,
          anchor: { row: 0, col: 0 },
          extent: { row: size.rows - 1, col: size.cols - 1 },
        };
      }

      if (key === "Tab") {
        const to = movedCell(key, { ctrl, shift }, state.active, size);
        if (!to) return state;
        const cell = clampCell(to, size);
        return sameCell(cell, state.active) && !state.anchor
          ? state
          : { ...state, active: cell, anchor: null, extent: null };
      }

      const from = shift ? (state.extent ?? state.active) : state.active;
      const to = movedCell(key, { ctrl, shift }, from, size);
      if (!to) return state;
      const cell = clampCell(to, size);
      if (shift) {
        return sameCell(cell, state.extent ?? state.active) && state.anchor !== null
          ? state
          : { ...state, anchor: state.anchor ?? state.active, extent: cell };
      }
      return sameCell(cell, state.active) && !state.anchor
        ? state
        : { ...state, active: cell, anchor: null, extent: null };
    }
  }
}

export function afterCommit(
  cell: GridCellCoord,
  key: "Enter" | "Tab",
  shift: boolean,
  size: GridSize,
): GridCellCoord {
  return clampCell(
    key === "Enter"
      ? { row: cell.row + (shift ? -1 : 1), col: cell.col }
      : { row: cell.row, col: cell.col + (shift ? -1 : 1) },
    size,
  );
}

export function isPrintableKey(e: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}): boolean {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}

function quoteTsvField(value: string): string {
  return /[\t\r\n"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toTsv(bounds: GridBounds, read: (cell: GridCellCoord) => string): string {
  const rowCount = bounds.bottom - bounds.top + 1;
  const colCount = bounds.right - bounds.left + 1;
  return Array.from({ length: rowCount }, (_, r) =>
    Array.from({ length: colCount }, (_, c) =>
      quoteTsvField(read({ row: bounds.top + r, col: bounds.left + c })),
    ).join("\t"),
  ).join("\n");
}

export type GridEditIntent = "value" | "clear" | "drop-draft";

export interface GridPasteCell {
  readonly coord: GridCellCoord;
  readonly value: string;
}

export interface GridPastePlan {
  readonly cells: readonly GridPasteCell[];
  readonly locked: readonly GridCellCoord[];
}

export interface PlanPasteArgs {
  readonly bounds: GridBounds;
  readonly matrix: readonly (readonly string[])[];
  readonly size: GridSize;
  readonly isLocked?: (coord: GridCellCoord) => boolean;
  readonly skipEmpty?: boolean;
}

export interface GridCellAddress {
  readonly rowId: string;
  readonly columnKey: string;
}

export interface GridRevealTarget {
  readonly rowId: string;
  readonly columnKey?: string;
  readonly focus?: boolean;
}

export interface GridRevealPlan {
  readonly row: number;
  readonly col?: number;
  readonly focus: boolean;
  readonly focusCoord: GridCellCoord | null;
}

export function clearIntentOf(
  staged: boolean,
  explicitClear: boolean,
): Exclude<GridEditIntent, "value"> {
  return explicitClear || !staged ? "clear" : "drop-draft";
}

export function canTriggerGridUndo(args: {
  readonly hasHandler: boolean;
  readonly editing: boolean;
  readonly shiftKey: boolean;
  readonly inTextControl: boolean;
}): boolean {
  return args.hasHandler && !args.editing && !args.shiftKey && !args.inTextControl;
}

export function resolveGridSelection(
  target: GridCellAddress | null | undefined,
  rowIndexById: ReadonlyMap<string, number>,
  colIndexByKey: ReadonlyMap<string, number>,
): GridCellCoord | null {
  if (!target) return null;
  const row = rowIndexById.get(target.rowId);
  const col = colIndexByKey.get(target.columnKey);
  if (row === undefined || col === undefined) return null;
  return { row, col };
}

export function planGridReveal(
  target: GridRevealTarget | null | undefined,
  rowIndexById: ReadonlyMap<string, number>,
  colIndexByKey: ReadonlyMap<string, number>,
  activeCol: number | null = null,
): GridRevealPlan | null {
  if (!target) return null;
  const row = rowIndexById.get(target.rowId);
  if (row === undefined) return null;
  const col = target.columnKey !== undefined ? colIndexByKey.get(target.columnKey) : undefined;
  if (target.columnKey !== undefined && col === undefined) return null;
  const focus = target.focus === true;
  return {
    row,
    ...(col !== undefined ? { col } : {}),
    focus,
    focusCoord: focus ? { row, col: col ?? activeCol ?? 0 } : null,
  };
}

export function planFill(b: GridBounds, dir: "down" | "right", read: (c: GridCellCoord) => string) {
  const d = dir === "down";
  const src = (d ? b.top : b.left) - ((d ? b.bottom > b.top : b.right > b.left) ? 0 : 1);
  if (src < 0) return null;
  const target: GridBounds = { ...b, [d ? "top" : "left"]: src + 1 };
  const matrix = Array.from({ length: target.bottom - target.top + 1 }, (_, r) =>
    Array.from({ length: target.right - target.left + 1 }, (_, c) =>
      read(d ? { row: src, col: target.left + c } : { row: target.top + r, col: src }),
    ),
  );
  return { target, matrix };
}

export function planPaste(args: PlanPasteArgs): GridPastePlan {
  const { bounds, matrix, size, isLocked, skipEmpty } = args;
  if (matrix.length === 0 || size.rows <= 0 || size.cols <= 0) {
    return { cells: [], locked: [] };
  }
  const cells: GridPasteCell[] = [];
  const locked: GridCellCoord[] = [];
  const push = (coord: GridCellCoord, value: string) => {
    if (skipEmpty && value === "") return;
    cells.push({ coord, value });
    if (isLocked?.(coord)) locked.push(coord);
  };
  const single = matrix.length === 1 && matrix[0]!.length === 1;
  if (single) {
    const value = matrix[0]![0]!;
    const top = Math.max(0, bounds.top);
    const bottom = Math.min(size.rows - 1, bounds.bottom);
    const left = Math.max(0, bounds.left);
    const right = Math.min(size.cols - 1, bounds.right);
    for (let row = top; row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        push({ row, col }, value);
      }
    }
    return { cells, locked };
  }
  for (let dr = 0; dr < matrix.length; dr++) {
    const line = matrix[dr]!;
    for (let dc = 0; dc < line.length; dc++) {
      const row = bounds.top + dr;
      const col = bounds.left + dc;
      if (row < 0 || row >= size.rows || col < 0 || col >= size.cols) continue;
      push({ row, col }, line[dc]!);
    }
  }
  return { cells, locked };
}

export function fromTsv(text: string): string[][] {
  if (text.length === 0) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let atFieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
      atFieldStart = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      atFieldStart = true;
    } else {
      cell += ch;
      atFieldStart = false;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
