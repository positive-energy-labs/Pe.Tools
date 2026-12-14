import type { ReactNode } from "react";
import type { Part, Slot } from "./sentence";
import {
  DocumentSlot,
  LineActions,
  Dropped,
  LineMark,
  LineShell,
  RevitSlot,
  SubjectSlot,
  ToolSlot,
  useLine,
} from "./line-slots";

const SLOTS: Partial<Record<Slot["name"], (props: { slot: Slot }) => ReactNode>> = {
  revit: RevitSlot,
  document: DocumentSlot,
  tool: ToolSlot,
  subject: SubjectSlot,
};

export function SentenceLine() {
  const line = useLine();
  const sentence = line?.sentence;
  // A join's key is its words and how many times they were said before it, so a part inserted
  // ahead of it does not remount it.
  const joins = new Map<string, number>();
  const keyOf = (part: Part) => {
    if (part.kind === "slot") return `slot:${part.slot.name}`;
    if (part.kind === "mark") return `mark:${part.mark.name}`;
    const n = joins.get(part.text) ?? 0;
    joins.set(part.text, n + 1);
    return `join:${part.text}:${n}`;
  };
  return (
    <LineShell>
      <span data-sentence="">
        {sentence ? (
          sentence.parts.map((part) => {
            const key = keyOf(part);
            if (part.kind === "join")
              return (
                <Dropped key={key} data-join="" data-shed={part.shed || undefined}>
                  {part.text}
                </Dropped>
              );
            if (part.kind === "mark")
              return (
                <span
                  key={key}
                  data-part={part.mark.name === "pea" ? "pea-summary" : "mark"}
                  data-shed={part.shed || undefined}
                >
                  <LineMark mark={part.mark} />
                </span>
              );
            const Picker = SLOTS[part.slot.name];
            if (!Picker) return null;
            return (
              <span key={key} data-cap={part.slot.name} data-shed={part.shed || undefined}>
                <Picker slot={part.slot} />
              </span>
            );
          })
        ) : (
          <span data-join="">Reading documents…</span>
        )}
      </span>
      <span className="flex-1" />
      <LineActions />
    </LineShell>
  );
}
