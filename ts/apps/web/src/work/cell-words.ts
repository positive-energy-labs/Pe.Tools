import { PARAMETER_VALUES_ROUTE } from "@pe/host-contracts/agent";
import { diffCell, plainKind, spaced, type CellChange } from "@pe/host-contracts/agent/cell-kind";
import { decode, subjectName } from "@pe/host-contracts/agent/subject-ref";
import { productCells } from "@pe/product-catalog/contracts";
import { fieldsOf, parameterWords, type CellWords, type NameOf } from "@pe/ui/parameters";
export { proposals, type CellWords } from "@pe/ui/parameters";
type Path = readonly (string | number)[];
export function cellWords(route: string, nameOf: NameOf = () => null): CellWords {
  const formatParts = (parts: Path, tail: readonly string[]) => {
    const mapped = parts.map((p) => {
      const code = String(p);
      return decode(code).ok ? (nameOf(code) ?? subjectName(code)) : spaced(code);
    });
    const [first = "", ...more] = [...mapped, ...tail].filter(Boolean);
    return [first.charAt(0).toUpperCase() + first.slice(1), ...more].join(" · ");
  };
  if (route === PARAMETER_VALUES_ROUTE) return parameterWords(nameOf);
  const cellOf = ([head]: Path) => productCells(route)?.[String(head)];
  return {
    kind: (path) => cellOf(path)?.kind ?? plainKind,
    label: (path, row = []) => {
      const [head, ...rest] = path[0] === "fields" && path.length > 1 ? path.slice(1) : path;
      return formatParts(rest, [
        cellOf(path)?.label ?? spaced(String(head ?? "This tool")),
        ...row,
      ]);
    },
  };
}

const isUnset = (value: unknown) =>
  value === undefined ||
  (typeof value === "object" && value !== null && !Object.keys(value).length);

export interface WorkRow extends Omit<CellChange, "path"> {
  readonly path: Path;
  readonly label: string;
  readonly status: "same" | "changed" | "left-only" | "right-only";
}
export function workRows(words: CellWords, left: unknown, right: unknown) {
  const index = (doc: unknown) =>
    new Map(fieldsOf(doc).map((field) => [JSON.stringify(field.path), field]));
  const was = index(left);
  const now = index(right);
  let unset = 0;
  const rows = [...new Set([...was.keys(), ...now.keys()])].flatMap((id): WorkRow[] => {
    const [a, b] = [was.get(id), now.get(id)];
    const field = (b ?? a)!;
    const { path } = field;
    const namePrefix = field.parameterName ? [field.parameterName] : [];
    const [before, after] = [a, b].map((item) => (isUnset(item?.value) ? undefined : item!.value));
    if (before === undefined && after === undefined) {
      unset++;
      return [];
    }
    const kind = words.kind(path);
    const changes = diffCell(kind, before, after);
    if (!changes.length) {
      const said = kind.display(before);
      return [
        {
          path,
          label: words.label(path, namePrefix),
          before: said,
          after: said,
          status: "same",
        },
      ];
    }
    return changes.map((change) => ({
      ...change,
      path: [...path, ...change.path],
      label: words.label(path, [...namePrefix, ...change.path]),
      status:
        change.before === undefined
          ? "right-only"
          : change.after === undefined
            ? "left-only"
            : "changed",
    }));
  });
  return { rows, unset };
}
