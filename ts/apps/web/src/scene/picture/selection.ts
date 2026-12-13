import * as Atom from "effect/reactivity/Atom";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { PicturePage } from "@pe/host-contracts/agent";
import {
  hovered as hoveredRef,
  setHovered,
  useMembers,
  type Members,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { elementUniqueId, type ElementIndex } from "@pe/web-kernel/element-index";
import {
  useElementAttention,
  useHoveredIssue,
  useIssueHover,
} from "@pe/web-kernel/scene/attention";
import type { PictureContent, PictureStrand } from "@pe/web-kernel/scene/picture/content";
import type { IssueTarget, SceneMeshes } from "@pe/web-kernel/scene/types";
import { useContext, useEffect, useMemo, useState } from "react";

const NONE: ReadonlySet<string> = new Set();
const NO_IDS: ReadonlySet<number> = new Set();

export function leavesOf(
  members: Members,
  key: SubjectKey,
  seen = new Set<SubjectKey>(),
): SubjectKey[] {
  if (seen.has(key)) return [];
  seen.add(key);
  const children = members.get(key);
  return children ? children.flatMap((child) => leavesOf(members, child, seen)) : [key];
}

function hoverGroupsOf(members: Members, admits: (group: SubjectKey) => boolean) {
  const best = new Map<SubjectKey, readonly SubjectKey[]>();
  for (const group of members.keys()) {
    if (!admits(group)) continue;
    const own = leavesOf(members, group);
    for (const leaf of own)
      if ((best.get(leaf)?.length ?? Infinity) > own.length) best.set(leaf, own);
  }
  return best;
}

export function membersWithStrands(members: Members, strands: readonly PictureStrand[]): Members {
  const missing = strands.filter((strand) => !members.has(strand.key));
  return missing.length
    ? new Map([...members, ...missing.map((strand) => [strand.key, strand.path] as const)])
    : members;
}

const markPick = (target: IssueTarget, elements: ElementIndex) =>
  target.subject
    ? { selected: target.key, issue: "" }
    : { selected: elements.keyOf(target.elementId) ?? "", issue: target.key };

export function jumpSubject(key: SubjectKey, members: Members, elements: ElementIndex) {
  const id = elements.idOf(key);
  if (Number.isFinite(id) && id > 0) return { selected: key as string, ids: new Set([id]) };
  const ids = leavesOf(members, key).map((k) => elements.idOf(k));
  return { selected: key as string, ids: new Set(ids.filter((n) => Number.isFinite(n) && n > 0)) };
}

/**
 * Attention's selection as element ids, lifted only when its content changes. Attention also
 * carries hover, which moves with the pointer: this leaf re-renders for it so the picture never does.
 */
export function SelectionProbe({
  onChange,
}: {
  onChange: (ids: ReadonlySet<number>) => void;
}): null {
  const { selected } = useElementAttention();
  const content = [...selected].join();
  useEffect(() => onChange(selected), [content]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

export function usePictureSelection<L extends string, F extends string>(opts: {
  doc: string;
  elements: ElementIndex;
  meshes: SceneMeshes | null;
  members: Members;
  strands: readonly PictureStrand[];
  page: PicturePage<L, F>;
  setPage: (next: Partial<PicturePage<L, F>>) => void;
  content: Pick<
    PictureContent<L, F>,
    "members" | "hoverGroups" | "widen" | "onPick" | "onIssuePick"
  >;
  onClearAbsent: () => void;
}) {
  const { doc, elements, meshes, members, strands, page, setPage, content, onClearAbsent } = opts;
  const registry = useContext(RegistryContext);
  useMembers(doc, members);

  // Hover moves with the pointer, so nothing here subscribes to it: the selection arrives through
  // `SelectionProbe`, and the hover-lit set is read by the leaves that draw it.
  const [attentionSelected, setAttentionSelected] = useState(NO_IDS);
  const hoveredIssue = useHoveredIssue();
  const onIssueHover = useIssueHover();

  // A derived atom changes only when the hovered strand does, not with every hovered element.
  const hoveredStrandAtom = useMemo(() => {
    const keys = new Set<string>(strands.map((strand) => strand.key));
    return Atom.make((get) => {
      const over = get(hoveredRef);
      return over?.doc === doc && keys.has(over.key) ? over.key : null;
    });
  }, [strands, doc]);
  const hoveredStrand = useAtomValue(hoveredStrandAtom);

  const selectedKeys = useMemo(
    () =>
      new Set(
        page.selected
          ? page.selected.split(",").filter((id): id is SubjectKey => id.includes(":"))
          : [],
      ),
    [page.selected],
  );
  const selectedStrand = strands.find((strand) => selectedKeys.has(strand.key))?.key ?? "";

  const pickedElement = elements.idOf(page.selected);
  const pickedId = Number.isFinite(pickedElement) ? pickedElement : null;
  const pickedKey: SubjectKey | null = page.selected.includes(":")
    ? (page.selected as SubjectKey)
    : null;
  const widen = content.widen;
  const selectedSig = [...attentionSelected].join();
  const selected = useMemo(() => {
    if (pickedId == null) return new Set(attentionSelected);
    const key = elements.keyOf(pickedId);
    return new Set([
      pickedId,
      ...(key && widen ? widen(key) : []).map((k) => elements.idOf(k)).filter(Number.isFinite),
    ]);
  }, [selectedSig, pickedId, widen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Hovering an element lights its smallest admitted group (a section), as element ids.
  const hoverGroup = useMemo(() => {
    if (!content.hoverGroups || !content.members) return undefined;
    const groups = new Map<SubjectKey, readonly number[]>();
    for (const [leaf, group] of hoverGroupsOf(content.members, content.hoverGroups))
      if (elementUniqueId(leaf) !== null)
        groups.set(leaf, group.map((k) => elements.idOf(k)).filter(Number.isFinite));
    return (hovered: SubjectKey) => groups.get(hovered);
  }, [content.members, content.hoverGroups, elements]);

  const keysOf = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const i of meshes?.instances ?? [])
      if (i.revitId !== null) out.set(i.revitId, [...(out.get(i.revitId) ?? []), i.key]);
    return out;
  }, [meshes]);
  const selectedMeshKeys = useMemo(
    () => (selected.size ? new Set([...selected].flatMap((id) => keysOf.get(id) ?? [])) : NONE),
    [selected, keysOf],
  );

  const pick = (id: number | null) => {
    onClearAbsent();
    const key = id == null ? null : elements.keyOf(id);
    if (id == null || key) content.onPick?.(key);
    setPage({ selected: key ?? "", issue: "" });
  };
  const clearPick = () => {
    if (page.selected || page.issue) pick(null);
  };
  const pickIssue =
    content.onIssuePick ?? ((target: IssueTarget) => setPage(markPick(target, elements)));
  const pickMark = (target: IssueTarget) => {
    if (!target.subject) return pickIssue(target);
    content.onPick?.(target.key as SubjectKey);
    setPage(markPick(target, elements));
  };
  const hoverMark = (target: IssueTarget | null) =>
    target?.subject
      ? setHovered(registry, { doc, key: target.key as SubjectKey })
      : onIssueHover(target?.key ?? null);

  return {
    setAttentionSelected,
    pickedId,
    pickedKey,
    selected,
    selectedMeshKeys,
    hoverGroup,
    hoveredIssue,
    hoveredStrand,
    selectedStrand,
    pick,
    clearPick,
    pickMark,
    hoverMark,
  };
}
