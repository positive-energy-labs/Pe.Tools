/**
 * Variant B's clean-room grid core: the spreadsheet rules as pure functions over a small state.
 * No DOM here, so every rule (movement, range growth, row/column selection, TSV) is testable
 * and the React file only wires events to it.
 */
export interface Cell {
  row: number;
  col: number;
}
export interface Bounds {
  top: number;
  left: number;
  bottom: number;
  right: number;
}
export interface Size {
  rows: number;
  cols: number;
  pageSize: number;
}
export interface Draft {
  cell: Cell;
  text: string;
  /** Set when the host refused this text; the editor shows the reason beside it. */
  refused?: string;
}
export interface GridState {
  /** The cell with focus, or null before the grid is entered. */
  active: Cell | null;
  /** The range's start and far corner while more than the active cell is selected. */
  anchor: Cell | null;
  extent: Cell | null;
  draft: Draft | null;
}

export const initial: GridState = { active: null, anchor: null, extent: null, draft: null };
export const same = (a: Cell | null, b: Cell | null) =>
  !!a && !!b && a.row === b.row && a.col === b.col;
export const clamp = (cell: Cell, size: Size): Cell => ({
  row: Math.min(Math.max(cell.row, 0), size.rows - 1),
  col: Math.min(Math.max(cell.col, 0), size.cols - 1),
});

/** The selected rectangle: the range, else the active cell alone, else nothing. */
export function boundsOf(s: GridState): Bounds | null {
  const a = s.anchor ?? s.active;
  const e = s.extent ?? s.active;
  if (!a || !e) return null;
  return {
    top: Math.min(a.row, e.row),
    left: Math.min(a.col, e.col),
    bottom: Math.max(a.row, e.row),
    right: Math.max(a.col, e.col),
  };
}
export const inBounds = (b: Bounds | null, c: Cell) =>
  !!b && c.row >= b.top && c.row <= b.bottom && c.col >= b.left && c.col <= b.right;

/** Which sides of the range a selected cell sits on, for drawing its outline. */
export function edgesOf(b: Bounds, c: Cell): string | undefined {
  const edges = [
    c.row === b.top && "top",
    c.row === b.bottom && "bottom",
    c.col === b.left && "left",
    c.col === b.right && "right",
  ].filter(Boolean);
  return edges.length ? edges.join(" ") : undefined;
}

/** Where a navigation key takes `from`, or null when the key moves nothing. */
export function moved(key: string, mods: { ctrl: boolean }, from: Cell, size: Size): Cell | null {
  const last = { row: size.rows - 1, col: size.cols - 1 };
  switch (key) {
    case "ArrowUp":
      return { ...from, row: from.row - 1 };
    case "ArrowDown":
      return { ...from, row: from.row + 1 };
    case "ArrowLeft":
      return { ...from, col: from.col - 1 };
    case "ArrowRight":
      return { ...from, col: from.col + 1 };
    case "Home":
      return mods.ctrl ? { row: 0, col: 0 } : { ...from, col: 0 };
    case "End":
      return mods.ctrl ? last : { ...from, col: last.col };
    case "PageUp":
      return { ...from, row: from.row - size.pageSize };
    case "PageDown":
      return { ...from, row: from.row + size.pageSize };
    default:
      return null;
  }
}

export type Action =
  | { type: "focus"; cell: Cell; shift?: boolean }
  | { type: "key"; key: string; shift: boolean; ctrl: boolean; size: Size }
  | { type: "paint"; cell: Cell }
  | { type: "edit"; text?: string; refused?: string }
  | { type: "draft"; text: string }
  | { type: "settle" };

/** Every selection and focus rule in one place. Returns the same state when nothing applies. */
export function reduce(s: GridState, action: Action): GridState {
  switch (action.type) {
    case "focus":
      if (action.shift && s.active)
        return { ...s, anchor: s.anchor ?? s.active, extent: action.cell };
      return { ...s, active: action.cell, anchor: null, extent: null };
    case "paint":
      return s.active && !same(action.cell, s.extent ?? s.active)
        ? { ...s, anchor: s.anchor ?? s.active, extent: action.cell }
        : s;
    case "edit":
      return s.active
        ? { ...s, draft: { cell: s.active, text: action.text ?? "", refused: action.refused } }
        : s;
    case "draft":
      return s.draft ? { ...s, draft: { ...s.draft, text: action.text, refused: undefined } } : s;
    case "settle":
      return s.draft ? { ...s, draft: null } : s;
    case "key": {
      const { key, shift, ctrl, size } = action;
      if (!s.active) return s;
      if (key === "Escape") return s.anchor ? { ...s, anchor: null, extent: null } : s;
      if (key === " " && shift) {
        const b = boundsOf(s)!;
        return {
          ...s,
          anchor: { row: b.top, col: 0 },
          extent: { row: b.bottom, col: size.cols - 1 },
        };
      }
      if (key === " " && ctrl) {
        const b = boundsOf(s)!;
        return {
          ...s,
          anchor: { row: 0, col: b.left },
          extent: { row: size.rows - 1, col: b.right },
        };
      }
      if (key === "a" && ctrl)
        return {
          ...s,
          anchor: { row: 0, col: 0 },
          extent: { row: size.rows - 1, col: size.cols - 1 },
        };
      const from = shift ? (s.extent ?? s.active) : s.active;
      const to = moved(key, { ctrl }, from, size);
      if (!to) return s;
      const cell = clamp(to, size);
      if (shift) return { ...s, anchor: s.anchor ?? s.active, extent: cell };
      return same(cell, s.active) && !s.anchor
        ? s
        : { ...s, active: cell, anchor: null, extent: null };
    }
  }
}

/** Where focus goes after a commit: Enter walks a column, Tab walks a row, Shift reverses. */
export const afterCommit = (cell: Cell, key: "Enter" | "Tab", shift: boolean, size: Size): Cell =>
  clamp(
    key === "Enter"
      ? { ...cell, row: cell.row + (shift ? -1 : 1) }
      : { ...cell, col: cell.col + (shift ? -1 : 1) },
    size,
  );

export const isPrintable = (e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}) => e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;

/* ---------------------------------------------------------------- TSV */
const quote = (v: string) => (/[\t\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export const toTsv = (b: Bounds, read: (c: Cell) => string) =>
  Array.from({ length: b.bottom - b.top + 1 }, (_, r) =>
    Array.from({ length: b.right - b.left + 1 }, (_, c) =>
      quote(read({ row: b.top + r, col: b.left + c })),
    ).join("\t"),
  ).join("\n");

/** Spreadsheet clipboard text back into rows, unwrapping quoted cells. */
export function fromTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') ((cell += '"'), i++);
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === "\t") (row.push(cell), (cell = ""));
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      (row.push(cell), rows.push(row), (row = []), (cell = ""));
    } else cell += ch;
  }
  if (cell !== "" || row.length) (row.push(cell), rows.push(row));
  return rows;
}
