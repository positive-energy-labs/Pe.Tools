import type { QueryVocabulary } from "./model";
import { opSaid, type QueryClause } from "./view";

/** What a field can do, said once for every picker. */
export const fieldSaid = (field: { kind?: "text" | "number"; sort?: string }) =>
  [field.kind && `${field.kind} filter`, field.sort && "sortable"].filter(Boolean).join(" · ");

const SAYS = "A word of the query, ANDed with every other chip. Click to edit it in the box.";

export function chipOf(clause: QueryClause, { fields, rules, filters }: QueryVocabulary) {
  const filter = filters?.find((each) => each.clause === clause.text);
  if (filter)
    return {
      label: filter.label,
      detail: filter.default ? "default" : undefined,
      title: `${filter.description} Condition: ${filter.clause}.${filter.default ? " A default starting filter; remove it to widen the view." : ""}`,
    };
  const not = clause.not ? "not " : "";
  if (clause.kind === "field") {
    const field = fields.find((each) => each.label.toLowerCase() === clause.label.toLowerCase());
    if (field?.kind)
      return {
        label: `${not}${field.label}`,
        detail: opSaid(field.kind, clause.op, clause.value),
        title: SAYS,
      };
  } else if (clause.kind === "word") {
    const rule = rules.find((each) => each.word === clause.word.toLowerCase());
    return rule
      ? { label: `${not}${rule.word}`, title: `A word of the query: ${not}${rule.label}. ${SAYS}` }
      : { label: `${not}search: ${clause.word}`, title: SAYS };
  }
  return {
    label: `unknown: ${clause.text}`,
    caution: true,
    title: "A word of the query this table cannot read; it narrows nothing. Edit or remove it.",
  };
}
