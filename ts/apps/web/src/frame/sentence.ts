import type { RegisterRow } from "@pe/host-contracts/agent";

export type SlotName = "revit" | "document" | "tool" | "page" | "subject";
export type Slot = Readonly<{
  name: SlotName;
  state: "held" | "derived" | "unset" | "must" | "lost" | "none";
  word: string;
}>;
export type Mark = Readonly<
  | { name: "open" | "unwritten"; count: number; word: string }
  | { name: "damage" | "pea"; row: RegisterRow; seen: boolean; word: string }
>;
type Shed = 0 | 1 | 2;
export type Part = Readonly<
  | { kind: "join"; text: string; shed: Shed }
  | { kind: "slot"; slot: Slot; shed: Shed }
  | { kind: "mark"; mark: Mark; shed: Shed }
>;
type DocumentWord = Readonly<
  | { state: "none" | "must" | "lost"; word: string }
  | { state: "held" | "derived"; word: string; family: boolean; revit: string | null }
>;
type ToolWord = Readonly<{ name: string; page: string | null; subject: Slot | null }>;

const slot = (name: SlotName, state: Slot["state"], word: string, shed: Shed = 0): Part => ({
  kind: "slot",
  slot: { name, state, word },
  shed,
});
const join = (text: string, shed: Shed = 0): Part => ({ kind: "join", text, shed });
const mark = (value: Mark): Part => ({ kind: "mark", mark: value, shed: 0 });

export function sentenceOf({
  document,
  tool,
  open,
  unwritten,
  damage,
  pea,
}: {
  document: DocumentWord;
  tool: ToolWord | null;
  open: number;
  unwritten: number;
  damage: Extract<Mark, { row: RegisterRow }> | null;
  pea: Extract<Mark, { row: RegisterRow }> | null;
}) {
  const parts: Part[] = [];
  if (damage) parts.push(mark(damage), join(" "));
  if (document.state === "held" || document.state === "derived") {
    parts.push(join("In ", 2));
    if (document.family) parts.push(join("the family ", 1));
    parts.push(slot("document", document.state, document.word));
    if (document.revit) parts.push(join(" on ", 2), slot("revit", "derived", document.revit, 2));
    parts.push(join(", "));
  } else {
    parts.push(slot("document", document.state, document.word));
    if (document.state === "must") {
      if (tool) parts.push(join(" for "), slot("tool", "held", tool.name));
      if (open) parts.push(join(", "), mark({ name: "open", count: open, word: "open" }));
      if (!tool) parts.push(join(". "), slot("tool", "unset", "Which tool?"));
    } else {
      parts.push(
        join(document.state === "lost" ? " is closed. " : document.word.endsWith("?") ? " " : ". "),
      );
    }
  }
  if (document.state !== "must") {
    parts.push(tool ? slot("tool", "held", tool.name) : slot("tool", "unset", "Which tool?"));
    if (tool?.page) parts.push(join(" at "), slot("page", "held", tool.page));
    if (tool?.subject) {
      parts.push(join(" for "), { kind: "slot", slot: tool.subject, shed: 0 });
    }
  }
  if (tool && unwritten > 0)
    parts.push(join(", "), mark({ name: "unwritten", count: unwritten, word: "not written" }));
  const last = parts.at(-1);
  if (!(last?.kind === "slot" && last.slot.word.endsWith("?"))) parts.push(join("."));
  if (pea) parts.push(join(" "), mark(pea), join("."));
  return { parts };
}
