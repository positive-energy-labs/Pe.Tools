import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Ban, EyeOff, Fan, Link, Pencil } from "lucide-react";
import type { DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import type { LossesWork } from "../../work.ts";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { List, Scroll, useCollection, type Node, type Query } from "@pe/ui/list";
import { Select, footnotes } from "@pe/ui/teach";
import { Button, Chip, Empty } from "@pe/ui/write";
import { useShowInRevit } from "@pe/web-kernel/revit/element-menu";
import {
  prepareElements,
  showElementsMessage,
  type ShowElementsResult,
} from "@pe/web-kernel/revit/element-target";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { rulingPatches, verdictPatches } from "./assumptions.tsx";
import { encounterPatches } from "@pe/ducts-contract/duct-systems/ducts";
import {
  compactStatus,
  inboxDamage,
  INBOX_LABELS,
  INBOX_ORDER,
  type CellRef,
  type InboxGroup,
  type InboxItem,
  type RowVerb,
} from "@pe/ducts-domain/duct-systems/inbox-rows";
import { writeRow, type WriteVerbs, type RulingRow } from "./inbox-write.tsx";
import { RuleAssignment } from "./rule-assignment.tsx";
import { Subjects, revit, useParts } from "./words.tsx";

type InboxWork = {
  doc: DuctsDesign | null;
  revision: number | null;
  write: LossesWork["write"];
  /** The model's store: its rulings are the base a verdict or role press stages against. */
  store: DuctSnapshot["store"];
};

/** A scope command's control for a row; `compact` draws it as the row's icon. */
export interface FanVerbs {
  render(row: unknown, compact?: boolean): ReactNode;
}
const scopeRow = (verb: Extract<RowVerb, { kind: "command" }>) =>
  verb.on.verb === "fan"
    ? { kind: "assign-fan", unitId: verb.on.unitId, systemId: verb.on.systemId }
    : { kind: verb.on.verb, group: verb.on.group };
const ICON = { size: 14 };
const VERDICT_ICON = {
  capped: <Ban {...ICON} />,
  connect: <Link {...ICON} />,
  ignore: <EyeOff {...ICON} />,
};
/** Group heads are rows of the one collection, keyed by their label. */
type Line = RulingRow | { head: string; key: string };

export function Inbox({
  groups,
  work,
  onFocusCell,
  write,
  heal,
  fan,
  selected,
  focused,
  onPick,
  address,
  cells,
}: {
  groups: Record<Exclude<InboxGroup, "write">, readonly InboxItem[]>;
  work: InboxWork;
  /** Select the element and focus its cell on the tree. */
  onFocusCell: (cell: CellRef) => void;
  write: WriteVerbs;
  heal: FanVerbs;
  fan: FanVerbs;
  /** The page's selected element: the first row naming it opens. */
  selected: number | null;
  /** The inbox row a review named (`focusRow`): it opens, wears selected and lands once. */
  focused: string | null;
  /** A row's identity selects every subject it carries. */
  onPick: (key: string) => void;
  /** The Page's search address for this list. */
  address?: { search: Query; onSearch: (search: Query) => void };
  cells: (row: { segment: string; key: string }) => ReactNode;
}) {
  const showInRevit = useShowInRevit();
  const observation = useNativeObservation();
  const parts = useParts();
  const [nativeResult, setNativeResult] = useState<ShowElementsResult | null>(null);
  const [selecting, setSelecting] = useState(false);
  /** One verb as a button: the compact icon in the closed row, or the worded one in the detail. */
  const verbButton = useCallback(
    (verb: RowVerb, i: number, worded: boolean): ReactNode => {
      const make = (
        key: string,
        icon: ReactNode,
        label: string,
        says: string,
        run: () => void,
        extra: { pressed?: boolean; refusal?: string | null; busy?: boolean } = {},
      ) => (
        <Button
          key={key}
          kind={worded ? "framed" : "quiet"}
          icon={worded && verb.kind !== "select" ? undefined : icon}
          iconOnly={!worded}
          label={worded ? label : says}
          hint={worded ? says : undefined}
          {...extra}
          onPress={run}
        />
      );
      switch (verb.kind) {
        case "encounter":
          return make(
            `e${i}`,
            <Link {...ICON} />,
            verb.label,
            verb.label,
            () => void work.write(encounterPatches(verb.issue, verb.choice, work.doc)),
          );
        case "price-as":
          return worded ? (
            <RuleAssignment key={`rule${i}`} family={verb.family} work={work} />
          ) : null;
        case "verdict":
          return make(
            `v${i}`,
            VERDICT_ICON[verb.verdict],
            verb.label,
            verb.says,
            () =>
              void work.write(
                verdictPatches(work.doc, verb.key, verb.on ? "unset" : verb.verdict, work.store),
              ),
            { pressed: verb.on },
          );
        case "role":
          return make(
            `r${i}`,
            <Fan {...ICON} />,
            verb.label,
            verb.says,
            () =>
              void work.write(rulingPatches(work.doc, work.store, "roles", verb.key, verb.role)),
          );
        case "airflow":
          return worded ? (
            <a key={`a${i}`} href="/fans">
              Choose {verb.of === "unit" ? "fanFlow" : "terminalFlow"} slot in Fans settings
            </a>
          ) : null;
        case "focus":
          return make(`f${i}`, <Pencil {...ICON} />, verb.label, verb.says, () =>
            onFocusCell(verb.cell),
          );
        case "command":
          // A Heal row draws its scope command as the closed row's icon; a fan's names the unit and
          // the system, so it draws worded in the detail only.
          if (verb.on.verb !== "fan")
            return worded ? null : <span key={`p${i}`}>{heal.render(scopeRow(verb), true)}</span>;
          return worded ? <span key={`n${i}`}>{fan.render(scopeRow(verb))}</span> : null;
        case "stage":
          return <span key={`s${i}`}>{cells({ segment: verb.segment, key: verb.key })}</span>;
        case "select": {
          const target = observedElements(observation, verb.ids);
          const prepared = prepareElements(target, true);
          return make(
            `x${i}`,
            <Select />,
            "Select in Revit",
            "Select in Revit",
            () => {
              setNativeResult(null);
              setSelecting(true);
              void showInRevit(target, true)
                .then(setNativeResult)
                .finally(() => setSelecting(false));
            },
            { refusal: prepared.kind === "refused" ? prepared.message : null, busy: selecting },
          );
        }
      }
    },
    [work, heal, fan, onFocusCell, cells, observation, selecting],
  );
  const verbsOf = useCallback(
    (item: InboxItem, worded: boolean) => item.verbs.map((verb, i) => verbButton(verb, i, worded)),
    [verbButton],
  );

  const spec = useCallback(
    (item: InboxItem): RulingRow => {
      const damage = inboxDamage(item);
      const status = compactStatus(item.status);
      const head = parts(item.titleParts ?? [item.title]);
      const said = parts(item.parts ?? [item.note ?? item.title], item.parts ? [] : item.ids);
      // The heading and its description number their subjects as one text.
      const notes = footnotes(head, said);
      return {
        key: item.key,
        text: [item.title, item.status, item.kind, item.note].filter(Boolean).join(" "),
        kind: item.kind,
        group: item.group,
        statusText: item.status,
        label: (
          <span {...revit(observedElements(observation, item.ids))}>
            <Subjects parts={head} notes={notes} />
          </span>
        ),
        title: item.title,
        lead: item.kind === "suggestion" ? <span data-tone="pea">pea</span> : undefined,
        // The closed row keeps the status in its compact words; damage words it when it blocks.
        damage,
        meta: damage ?? status,
        actions: () => verbsOf(item, false),
        detail: () => (
          <>
            {status !== item.status && <p data-inbox-status="">{item.status}</p>}
            <p>
              <Subjects parts={said} notes={notes} />
            </p>
            <div className="flex flex-wrap items-center gap-1" data-inbox-verbs="">
              {verbsOf(item, true)}
            </div>
          </>
        ),
      };
    },
    [observation, parts, verbsOf],
  );

  const rows = useMemo(
    () => [
      ...groups.fix.map(spec),
      ...groups.set.map(spec),
      ...groups.check.map(spec),
      writeRow(write),
      ...groups.diagnostics.map(spec),
    ],
    [groups, spec, write],
  );
  const nodes = useMemo(
    () =>
      INBOX_ORDER.flatMap((group): Node<Line>[] => {
        const children = rows.filter((row) => row.group === group);
        const head = INBOX_LABELS[group];
        return children.length
          ? [
              {
                key: head,
                item: { head, key: head },
                children: children.map((item) => ({ key: item.key, item })),
              },
            ]
          : [];
      }),
    [rows],
  );
  // A review's row opens; else the first row naming the selected element. Revealing never picks.
  const desired =
    focused ??
    [...groups.fix, ...groups.set, ...groups.check, ...groups.diagnostics].find(
      (item) => selected != null && item.ids.includes(selected),
    )?.key ??
    null;
  const [open, setOpen] = useState(desired);
  const of = useCollection<Line>({
    nodes,
    text: (line) => ("head" in line ? line.head : line.text),
    closed: [INBOX_LABELS.diagnostics],
    query: address?.search,
    onQuery: address && ((search) => address.onSearch(search)),
    selected: useMemo(() => new Set(focused ? [focused] : []), [focused]),
    subject: (line) => ("head" in line ? "" : `issue:${line.key}`),
    marks: (line) => ({ damage: "head" in line ? null : line.damage }),
    onPick: (key) => {
      if (rows.some((row) => row.key === key)) onPick(key);
      setOpen((was) => (was === key ? null : key));
    },
  });
  useEffect(() => {
    if (!desired) return;
    setOpen(desired);
    of.reveal(desired);
  }, [desired]); // eslint-disable-line react-hooks/exhaustive-deps -- `of` is remade each render
  const detail = rows.find((row) => row.key === open)?.detail;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Scroll className="min-h-0 flex-1">
        <List
          of={of}
          label="rulings"
          search={{ label: "Search rulings" }}
          empty={
            <Empty story="scope" exit="Stage a change or ask Pea">
              Nothing to rule on
            </Empty>
          }
          row={(line) =>
            "head" in line
              ? { title: line.head }
              : { lead: line.lead, title: line.label, meta: line.meta, trail: line.actions?.() }
          }
        />
      </Scroll>
      {detail && (
        <section
          aria-label="ruling detail"
          data-inbox-detail={open}
          className="flex max-h-80 flex-none flex-col gap-1.5 overflow-auto border-t border-line px-gutter py-1"
        >
          {detail()}
        </section>
      )}
      {nativeResult && (
        <div role="status" className="px-2 py-1">
          <Chip hint="what revit.context.show-elements answered">
            {showElementsMessage(nativeResult)}
          </Chip>
        </div>
      )}
    </div>
  );
}
