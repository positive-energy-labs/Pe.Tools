import { useContext } from "react";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import type { NoRunBranch } from "@pe/ducts-domain/no-run-types";
import { SubjectText, type Mark, type Part, type Ref, type Word } from "@pe/ui/teach";
import { mention } from "@pe/web-kernel/attention";
import { elementKey } from "@pe/web-kernel/element-index";
import { SubjectTextContext } from "@pe/web-kernel/attention";

export type ElementPart = string | { id: number; connector?: number };

export function noRunParts(branch: NoRunBranch, snapshot: DuctSnapshot): ElementPart[] {
  const parts: ElementPart[] = [];
  for (const reason of branch.reasons) {
    if (parts.length) parts.push("; ");
    const element = [...snapshot.nodes, ...snapshot.segments].find((e) => e.id === reason.at);
    if (reason.kind === "open") {
      parts.push("Ends open at ", { id: reason.at, connector: reason.connector });
    } else if (reason.kind === "capped") parts.push("Ends capped at ", { id: reason.at });
    else if (reason.kind === "flowless-terminal")
      parts.push("Ends at ", { id: reason.at }, " with no design flow");
    else if (reason.kind === "foreign-terminal")
      parts.push("Ends at ", { id: reason.at }, ` on ${element?.systemName || "no system"}`);
    else parts.push(reason.text);
  }
  return parts;
}

export const subjectNamer = elementLabeler;

const PROSE_ID = /((?<![\w.:])(?<!\d,)\d{5,}(?::\d+)?(?![\w:]|[.,]\d))/;

export function ElementText(p: {
  text?: string | readonly ElementPart[];
  ids?: readonly number[];
}) {
  const s = useContext(SubjectTextContext);
  const ref = (id: number | string, connector?: unknown): Ref => ({
    id: String(id),
    connector: connector == null ? undefined : String(connector),
  });
  const parts: Part[] = [p.text ?? []].flat().flatMap((part) =>
    typeof part !== "string"
      ? [ref(part.id, part.connector)]
      : part.split(PROSE_ID).map((t, i) => {
          const [id, port] = t.split(":").map(Number);
          return i % 2 && s?.nameOf(id!) ? ref(id!, port) : t;
        }),
  );
  const named = new Set(parts.flatMap((x) => (typeof x === "string" ? [] : [x.id])));
  for (const id of new Set(p.ids?.map(String))) {
    if (named.has(id)) continue;
    parts.push(named.size ? ", " : " · ", ref(id));
    named.add(id);
  }
  const word = ({ id, connector }: Ref): Word => {
    const [n, u] = [Number(id), s?.uniqueIdOf(Number(id))];
    const name = s?.nameOf(n) ?? null;
    return {
      mark: (s && u ? mention({ doc: s.doc, key: elementKey(u) }) : {}) as Mark,
      revit: s?.refProps?.(n),
      name: connector ? `${name ?? "element"} port ${connector}` : name,
      kind: "element",
      onGo: s?.go && (() => s.go!(n)),
    };
  };
  return <SubjectText parts={parts} word={word} />;
}
