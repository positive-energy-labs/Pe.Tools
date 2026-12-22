import { scopeOf } from "@pe/ducts-domain/system-scope";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import type { Members, SubjectKey } from "@pe/web-kernel/attention";
import type { ElementIndex } from "@pe/web-kernel/element-index";
import { z } from "zod";
import type { CellRef } from "@pe/ducts-domain/stage-issue";

const CELL_FOCUS_SEGMENTS = [
  "roles",
  "componentDrops",
  "equipmentFlows",
  "flows",
  "terminalDrops",
  "esp",
] as const;

const address = z.tuple([
  z.literal("cell"),
  z.enum(CELL_FOCUS_SEGMENTS),
  z.coerce.number().int().positive(),
  z.enum(["inputs", "this", "all"]),
]);

export function cellFocusSubject(
  snapshot: DuctSnapshot,
  systems: readonly string[],
  cell: CellRef,
) {
  const pane =
    cell.segment === "componentDrops"
      ? scopeOf(snapshot, systems)?.members.has(cell.id)
        ? "this"
        : "all"
      : "inputs";
  return `cell:${cell.segment}:${cell.id}:${pane}`;
}

export function cellFocusOf(subject: string) {
  const decoded = address.safeParse(subject.split(":"));
  return decoded.success
    ? { segment: decoded.data[1], id: decoded.data[2], pane: decoded.data[3], key: subject }
    : null;
}

export const selectedKeys = (ids: readonly string[]): SubjectKey[] =>
  ids.filter((id): id is SubjectKey => id.includes(":"));

export function focusedElement(subject: string, elements: ElementIndex): number | null {
  const id = cellFocusOf(subject)?.id ?? elements.idOf(subject);
  return Number.isFinite(id) ? id : null;
}

export const issueSubject = (key: string): SubjectKey => `issue:${key}`;
export const issueOf = (selected: string) =>
  selected.startsWith("issue:") ? selected.slice(6) : "";

export const cellMembers = (selected: readonly SubjectKey[], elements: ElementIndex): Members =>
  new Map(
    selected.flatMap((key) => {
      const cell = cellFocusOf(key);
      const element = cell ? elements.keyOf(cell.id) : null;
      return element ? [[key, [element]] as const] : [];
    }),
  );
