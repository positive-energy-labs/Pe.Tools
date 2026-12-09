import { useContext } from "react";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import type { NoRunBranch } from "@pe/ducts-domain/no-run-types";
import { SubjectText, type Mark, type Part, type Ref, type Word } from "@pe/ui/teach";
import { mention } from "@pe/web-kernel/attention";
import { elementKey } from "@pe/web-kernel/element-index";
// Dated exception (ADR 0069, closes at ub-delete-kit): the surface's subject scope (names, go-to,
// Revit target) is still kit's context, shared with the unported duct-systems surface.
import { SubjectTextContext } from "@pe/web-kernel/attention";

/** A subject in element text: a native element id, and the connector that tells its places apart. */
export type ElementPart = string | { id: number; connector?: number };

/** No-run reasons already identify their subject; only compound/free explanations need parsing. */
export function noRunParts(branch: NoRunBranch, snapshot: DuctSnapshot): ElementPart[] {
  const parts: ElementPart[] = [];
  for (const reason of branch.reasons) {
    if (parts.length) parts.push("; ");
    const element = [...snapshot.nodes, ...snapshot.segments].find((e) => e.id === reason.at);
    if (reason.kind === "open") {
      // The reason's connector disambiguates multiple open ends on the same element.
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

/** Short element names; numbering, rather than an id or a long family path, distinguishes twins. */
export const subjectNamer = elementLabeler;

/** A 5+ digit id in prose; shorter numbers are quantities and tags, never subjects. */
const PROSE_ID = /((?<![\w.:])(?<!\d,)\d{5,}(?::\d+)?(?![\w:]|[.,]\d))/;

/**
 * Text naming elements, as teach's `SubjectText`: an id in prose becomes its subject when the
 * scope names it, and `ids` the text does not name follow it. Hover lights the element through
 * the kernel's attention; a press goes to it; right-click answers with Revit's verbs.
 */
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
      // The kernel's mark, plus the Revit target the element menu reads on right-click.
      mark: {
        ...(s && u ? mention({ doc: s.doc, key: elementKey(u) }) : {}),
        ...s?.refProps?.(n),
      } as Mark,
      name: connector ? `${name ?? "element"} port ${connector}` : name,
      kind: "element",
      onGo: s?.go && (() => s.go!(n)),
    };
  };
  return <SubjectText parts={parts} word={word} />;
}
