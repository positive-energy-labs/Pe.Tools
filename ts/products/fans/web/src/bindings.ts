import type { ExecutionTarget, Immutable, ReadingState } from "@pe/host-contracts/agent";
import type { PictureScope } from "@pe/host-contracts/agent/slots";
import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { valueOf } from "@pe/ducts-web/context";
import { cellMembers, selectedKeys } from "@pe/ducts-web/cell-focus";
import { ductElements } from "@pe/ducts-web/identity";
import type { FansCalcData } from "./context.ts";

export function bindings({
  calc,
  selected: selectedIds,
  target,
}: {
  readonly calc: ReadingState<FansCalcData>;
  readonly selected: readonly string[];
  readonly target: ExecutionTarget | null;
}) {
  const snapshot = valueOf(calc)?.calcSnapshot;
  const elements = ductElements(snapshot);
  const selected = selectedKeys(selectedIds);
  return {
    selected,
    members: cellMembers(selected, elements),
    observation: {
      scope: {
        document: target?.kind === "document" ? target.key : null,
        source: "native" as const,
      },
      references:
        !snapshot || "kind" in snapshot
          ? []
          : [...snapshot.nodes, ...snapshot.segments].map(({ id, uniqueId }) => ({
              elementId: id,
              uniqueId,
            })),
    },
  };
}

/** The picture's scope (ADR 0035 rule 2): the open fans' walk, as each walked element and fan unit the snapshot names. */
export function fanScope(value: Immutable<FansCalcData> | undefined): PictureScope {
  const snapshot = value?.calcSnapshot;
  if (!value || !snapshot || "kind" in snapshot) return { kind: "subjects", refs: [] };
  const walked = new Set(
    (value.opened ?? []).flatMap((sheet) => [
      ...(sheet.elements?.walkedElementIds ?? []),
      ...(sheet.overview.fan ? [sheet.overview.fan.unitId] : []),
    ]),
  );
  return {
    kind: "subjects",
    refs: [...snapshot.nodes, ...snapshot.segments].flatMap((element) =>
      walked.has(element.id) && element.uniqueId
        ? [subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(element.uniqueId) })]
        : [],
    ),
  };
}
