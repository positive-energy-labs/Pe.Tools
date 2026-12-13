import { workElementId } from "@pe/ducts-domain/work-subject";
import { ductElements, linkSearch } from "@pe/ducts-web/identity";
import { useRevitSubjectProps } from "@pe/web-kernel/revit/element-menu";
import { useAdmittedSubject } from "@pe/web-kernel/shell/subject";

import type { FansCalcEdits } from "@pe/fans-contract/product";
import type {
  ExecutionTarget,
  Immutable,
  ListSearch,
  Many,
  ReadingState,
  SubjectRefCode,
} from "@pe/host-contracts/agent";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import type { SubjectKey } from "@pe/web-kernel/attention";
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { useMemo, type ReactNode, type RefObject } from "react";
import type { FansCalcData } from "./context.ts";
import { valueOf, type WorkPatchError } from "@pe/ducts-web/context";
import { issueOf, issueSubject } from "@pe/ducts-web/cell-focus";
import { ductsLink } from "@pe/ducts-web/identity";
import { subjectNamer } from "@pe/ducts-web/subject-text";
import {
  describeCloser,
  DUCTS_FIXES,
  type Closer,
  type CloserAction,
  type CloserLink,
} from "./calc/closer.ts";
import { fittingGroups } from "./calc/fitting-groups.ts";
import { FittingReadouts } from "./calc/fitting-readouts.tsx";
import { editLabel, type EditMeta } from "@pe/ducts-web/calc/input-history.neutral";
import { rosterOrder, stableFanKey, type FanPort } from "./calc/model.ts";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { calcSystems } from "@pe/ducts-web/calc/scoped-snapshot";
import { EMPTY_CALC_STATE } from "./calc/state.ts";
import { Ledger, Roster } from "./calc/view.tsx";
export interface FansRosterProps {
  readonly roster: ReadingState<FansCalcData>;
  readonly calc: ReadingState<FansCalcData>;
  readonly target: ExecutionTarget | null;
  readonly search?: Readonly<Record<string, unknown>>;
  readonly fan: Many<string>;
  readonly rosterSearch: ListSearch;
  readonly rosterSort: "" | "name";
  readonly onQuery: (search: ListSearch, sort: "" | "name") => void;
  readonly onSelect: (id: string) => void;
}

export interface FansLedgerProps {
  readonly calc: ReadingState<FansCalcData>;
  readonly target: ExecutionTarget | null;
  readonly search?: Readonly<Record<string, unknown>>;
  readonly selected: readonly string[];
  readonly onSelect: (id: string) => void;
  readonly onEdit: (edits: FansCalcEdits, history?: EditMeta) => Promise<WorkPatchError>;
}

export function useCalcData(
  {
    calc,
    selected: selectedIds,
    onEdit,
  }: {
    readonly calc: ReadingState<FansCalcData>;
    readonly selected: readonly string[];
    readonly onEdit?: (edits: FansCalcEdits, history?: EditMeta) => Promise<WorkPatchError>;
  },
  snapshot: DuctSnapshot,
) {
  const value = valueOf(calc);
  const sheet = value?.open ?? null;
  const fans = value?.fans;
  // One array per reading: a fresh sort on every render would pass a new roster down the picture.
  const rows = value?.rows ?? fans?.rows;
  const roster = useMemo(() => rosterOrder(rows ?? []), [rows]);
  const nameOf = useMemo(() => subjectNamer(snapshot), [snapshot]);
  const selected = selectedIds.join(",");
  const changeInputs = async (
    edits: FansCalcEdits,
    history: EditMeta = { label: editLabel(edits, (key) => nameOf(workElementId(snapshot, key))) },
  ) => {
    if (!onEdit) return undefined;
    return onEdit(edits, history).then((result) => result ?? undefined);
  };
  return {
    snapshot,
    reading: calc,
    value,
    sheet,
    fans,
    roster,
    nameOf,
    selected,
    /** The focused blocker: the selection's `issue:<key>` place, bare. */
    issue: issueOf(selected),
    state: value?.calcView ?? EMPTY_CALC_STATE,
    fanKey: stableFanKey,
    changeInputs,
    busy: calc.state === "refreshing",
  };
}

export function RosterBody({
  roster: rosterRead,
  calc,
  target,
  search: placeSearch,
  fan,
  rosterSearch,
  rosterSort,
  onQuery,
  onSelect,
}: FansRosterProps) {
  // This pane's read is the roster; the open sheet is a second reading, and it wins where it is held.
  const held = valueOf(calc) ?? valueOf(rosterRead);
  const source = held?.calcSnapshot;
  const snapshot = useMemo(() => calcSnapshot(source), [source]);
  const fans = held?.fans;
  const rows = held?.rows ?? fans?.rows;
  const roster = useMemo(() => rosterOrder(rows ?? []), [rows]);
  const busy = calc.state === "reading" || calc.state === "refreshing";
  const nameOf = useMemo(
    () => ("kind" in snapshot ? (id: number) => String(id) : subjectNamer(snapshot)),
    [snapshot],
  );
  const systems = useMemo(() => ("kind" in snapshot ? [] : calcSystems(snapshot)), [snapshot]);
  const subject = useAdmittedSubject();
  const open = (row: FanPort) => subject?.toggle(stableFanKey(row));
  const pickedFans = fan.kind === "all" ? [] : fan.ids;
  const search = linkSearch(target, placeSearch);
  const ownPane = (
    <>
      <Roster
        props={{
          address: {
            search: rosterSearch,
            sort: rosterSort,
            onChange: onQuery,
          },
          nameOf,
          roster: roster,
          picked: pickedFans,
          open: open,
          busy: busy,
          loading: busy,
        }}
      />
      {systems.map((name) => (
        <a key={name} href={ductsLink([name], search)}>
          {name}
        </a>
      ))}
    </>
  );
  return (
    <CalcFrame target={target} onSelect={onSelect} snapshot={snapshot} nameOf={nameOf}>
      {ownPane}
    </CalcFrame>
  );
}

export function CalcEmpty({ value }: { value: ReadingState<FansCalcData> }) {
  return value.state === "refreshing" ? (
    <p role="status">computing</p>
  ) : (
    <p>Open a fan from the roster.</p>
  );
}

export function LedgerBody(props: FansLedgerProps) {
  const source = valueOf(props.calc)?.calcSnapshot;
  const snapshot = useMemo(() => calcSnapshot(source), [source]);
  return "kind" in snapshot ? (
    <CalcEmpty value={props.calc} />
  ) : (
    <LedgerContent {...props} snapshot={snapshot} />
  );
}

function LedgerContent({
  calc,
  target,
  search: placeSearch,
  selected: selectedIds,
  onSelect,
  onEdit,
  snapshot,
}: FansLedgerProps & { snapshot: DuctSnapshot }) {
  const nativeElement = (id: number) => {
    const e = [...snapshot.nodes, ...snapshot.segments].find((e) => e.id === id);
    if (!e) throw Error(`Element ${id} is unavailable`);
    return e;
  };
  const { reading, value, sheet, roster, nameOf, selected, changeInputs, busy } = useCalcData(
    { calc, selected: selectedIds, onEdit },
    snapshot,
  );
  const fan = sheet?.overview.fan;
  const port =
    fan &&
    roster.find(({ unitId, portIndex }) => unitId === fan.unitId && portIndex === fan.portIndex);
  const state = value?.calcView ?? EMPTY_CALC_STATE;
  const search = linkSearch(target, placeSearch);
  const closerOf = (
    blocker: import("./calc/tiers.ts").CalcBlocker,
    typed: number | null,
  ): Closer => {
    const closer = describeCloser(blocker, typed, {
      terminalDrop: state.inputs?.criteria.terminalDropInWg ?? null,
      // A terminal of this walk is a row of the resolved inputs; the blocker's prose is never read.
      terminal: (id) => Object.hasOwn(state.inputs?.terminals ?? {}, String(id)),
      fix: (blocker) => blocker.typedCloser ?? null,
      nameOf,
      wait: busy
        ? "Wait for the current read"
        : sheet?.inputs && reading.state === "ready"
          ? null
          : "Reading inputs detail",
      fan: sheet?.overview.fan
        ? {
            unitId: sheet.overview.fan.unitId,
            name: sheet.overview.fan.mark || nameOf(sheet.overview.fan.unitId),
          }
        : null,
      receiving: ({ elementId, connector }) => {
        const fan = sheet?.inputs?.ends.find(
          (end) =>
            end.kind !== "terminal" &&
            end.elementId === elementId &&
            (end.connector ?? null) === (connector ?? null),
        )?.fan;
        if (!fan || fan.unitId === sheet?.overview.fan?.unitId) return null;
        const mark = roster.find((row) => row.unitId === fan.unitId)?.mark;
        return { unitId: fan.unitId, name: mark || nameOf(fan.unitId) };
      },
      fittingOf: (key) => sheet?.inputs?.fittings.find((f) => f.key === key) ?? null,
      tableTitles: sheet?.inputs?.tableTitles ?? {},
    });
    const labelled = (verb: string) => verb;
    // No cross-route write (ruling 2026-11-10): a fix whose Work is /ducts' is a link that opens /ducts
    // on the blocker's element, named by what it fixes; only Fans' own fixes stage here.
    const linkTo = (action: CloserAction | null | undefined): CloserLink | null => {
      if (!action || !DUCTS_FIXES.has(action.kind)) return null;
      const name = nameOf(blocker.elementId);
      const what =
        action.kind === "encounter"
          ? `encounter ${name}`
          : action.kind === "rule"
            ? `join ${name}`
            : action.kind === "cap"
              ? `end ${name}`
              : action.kind === "price"
                ? `assignment ${action.family}`
                : action.kind === "table"
                  ? `table ${action.rule}`
                  : `fitting ${name}`;
      // Never a fallback to a write or an ElementId (slice 5): the blocker's producer stamps its
      // UniqueId SubjectRef; /ducts resolves the open fan's port walk, not the model's whole roster.
      return {
        says: `Fix in /duct-systems: ${what} ›`,
        href: ductsLink(
          port ?? null,
          search,
          // The contract admitted it as an element UniqueId code (`elementSubjectSchema`).
          blocker.subject
            ? { kind: "subject", code: blocker.subject as SubjectRefCode }
            : { kind: "route" },
        ),
      };
    };
    const own = (link: CloserLink | null, action: CloserAction | null) => (link ? null : action);
    const link = linkTo(closer.action) ?? linkTo(closer.choices?.[0]?.action);
    return {
      ...closer,
      link,
      action: own(link, closer.action),
      input: link ? null : closer.input,
      refusal: link ? null : closer.refusal,
      verb: link ? link.says : labelled(closer.verb),
      secondary:
        closer.secondary &&
        (() => {
          const l = linkTo(closer.secondary.action);
          return {
            ...closer.secondary,
            link: l,
            action: own(l, closer.secondary.action),
            refusal: l ? null : closer.secondary.refusal,
            verb: l ? l.says : labelled(closer.secondary.verb),
          };
        })(),
      crossing:
        closer.crossing &&
        (() => {
          const l = linkTo(closer.crossing.action);
          return {
            ...closer.crossing,
            link: l,
            action: own(l, closer.crossing.action),
            refusal: l ? null : closer.crossing.refusal,
            verb: l ? l.says : labelled(closer.crossing.verb),
          };
        })(),
      choices: link
        ? null
        : closer.choices?.map((choice) => ({
            ...choice,
            verb: labelled(choice.verb),
          })),
    };
  };
  const editsFor = (closers: readonly Closer[]) =>
    closers.reduce<FansCalcEdits>((edits, closer) => {
      if (closer.refusal || !closer.action) return edits;
      const action = closer.action;
      switch (action.kind) {
        case "drop": {
          const segment = action.terminal ? "terminalDrops" : "componentDrops",
            key = elementSubject(nativeElement(action.elementId));
          return {
            ...edits,
            [segment]: { ...edits[segment], [key]: { inWg: action.value } },
            // An offered default cites where it came from on the cell's own ref; the host stamps who took it.
            ...(action.ref
              ? {
                  refs: {
                    ...edits.refs,
                    [segment]: { ...edits.refs?.[segment], [key]: action.ref },
                  },
                }
              : {}),
          };
        }
        case "cfm":
          return {
            ...edits,
            flows: {
              ...edits.flows,
              [elementSubject(nativeElement(action.elementId))]: action.value,
            },
          };
        case "unitCfm":
          return {
            ...edits,
            equipmentFlows: {
              ...edits.equipmentFlows,
              [elementSubject(nativeElement(action.unitId))]: action.value,
            },
          };
        // /ducts' fixes never reach here: `closerOf` made each a link (DUCTS_FIXES).
        default:
          return edits;
      }
    }, {});
  const ownPane = (
    <Ledger
      props={{
        sheet: sheet,
        blockers: state.blockers,
        taken: state.taken,
        inputs: state.inputs,
        busy: busy,
        loading: calc.state === "refreshing",
        error: null,
        changeInputs: changeInputs,
        subjectFor: (id) => elementSubject(nativeElement(id)),
        closerOf: closerOf,
        close: (closer: Closer) => changeInputs(editsFor([closer]), { label: closer.verb }),
        closeMany: (closers: readonly Closer[]) => changeInputs(editsFor(closers)),
        focusedBlocker: issueOf(selected) || null,
        focusBlocker: (issue: string | null) => {
          onSelect(issue ? issueSubject(issue) : "");
        },
      }}
    />
  );
  // The per-fitting loss readouts explain this fan's ESP; their tables are chosen on /ducts.
  const groups = fittingGroups(
    sheet?.inputs?.fittings ?? [],
    state.inputs,
    sheet?.inputs?.tableTitles ?? {},
  );
  return (
    <CalcFrame target={target} onSelect={onSelect} snapshot={snapshot} nameOf={nameOf}>
      {ownPane}
      <FittingReadouts
        groups={groups}
        ductsHref={ductsLink(port ?? null, search)}
        waiting={!sheet ? "Open a fan first" : state.inputs ? null : "Wait for inputs"}
      />
    </CalcFrame>
  );
}
/** Drawing consumers own a mutable clone; the kernel retains immutable evidence. */
export function calcSnapshot(
  value: Immutable<DuctSnapshot | { kind: "absent" }> | undefined,
): (DuctSnapshot & { sourceVersion?: string }) | { kind: "absent" } {
  return structuredClone(value ?? { kind: "absent" }) as
    | (DuctSnapshot & { sourceVersion?: string })
    | { kind: "absent" };
}
export function CalcFrame({
  target,
  onSelect,
  snapshot,
  nameOf,
  jump,
  children,
}: {
  target: ExecutionTarget | null;
  onSelect: (id: string) => void;
  snapshot: DuctSnapshot | { kind: "absent" };
  nameOf: ReturnType<typeof subjectNamer>;
  jump?: RefObject<((key: SubjectKey) => void) | null>;
  children: ReactNode;
}) {
  const document = target?.kind === "document" ? target.key : null;
  const attentionDoc = document ?? "fans:unbound";
  const refProps = useRevitSubjectProps();
  const elements = useMemo(() => ductElements(snapshot), [snapshot]);
  const go = (id: number) => {
    const key = elements.keyOf(id);
    if (!key) return;
    return jump?.current ? jump.current(key) : onSelect(key);
  };
  return (
    <>
      <SubjectTextContext.Provider
        value={{ doc: attentionDoc, nameOf, uniqueIdOf: elements.uniqueIdOf, go, refProps }}
      >
        {children}
      </SubjectTextContext.Provider>
    </>
  );
}
