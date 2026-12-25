import { ductElements, linkSearch } from "../identity.ts";
import { useRevitSubjectProps, useShowInRevit } from "@pe/web-kernel/revit/element-menu";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import type { RecordInput } from "@pe/web-kernel/decisions";
import { joinDecision } from "@pe/ducts-domain/ruling-review";
import { useAdmittedSubject } from "@pe/web-kernel/shell/subject";

import type {
  CellWrite,
  ExecutionTarget,
  Immutable,
  ListSearch,
  Many,
  ReadingState,
  SubjectRefCode,
} from "@pe/host-contracts/agent";
import { cellTargetId, decisionKeyCode, routeAddress } from "@pe/host-contracts/agent";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import type { SubjectKey } from "@pe/web-kernel/attention";
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { useMemo, useState, type ReactNode, type RefObject } from "react";
import type { FansCalcData } from "./context.ts";
import { valueOf, type WorkPatchError } from "../context.ts";
import { issueOf, issueSubject } from "../cell-focus.ts";
import { ductsLink } from "../identity.ts";
import { subjectNamer } from "../subject-text.tsx";
import {
  describeCloser,
  DUCTS_FIXES,
  type Closer,
  type CloserAction,
  type CloserLink,
} from "./calc/closer.ts";
import { fittingGroups } from "./calc/fitting-groups.ts";
import { FittingReadouts } from "./calc/fitting-readouts.tsx";
import { rosterOrder, stableFanKey, type FanPort } from "./calc/model.ts";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { calcSystems } from "@pe/ducts-domain/calc/scoped-snapshot";
import { EMPTY_CALC_STATE } from "@pe/ducts-domain/fans/calc/state";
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
  readonly onEdit: (writes: readonly CellWrite[], label?: string) => Promise<WorkPatchError>;
  readonly onRecord: (input: RecordInput) => Promise<string | null>;
}

export function useCalcData(
  {
    calc,
    selected: selectedIds,
  }: {
    readonly calc: ReadingState<FansCalcData>;
    readonly selected: readonly string[];
  },
  snapshot: DuctSnapshot,
) {
  const value = valueOf(calc);
  const sheet = value?.open ?? null;
  const fans = value?.fans;
  const roster = rosterOrder(value?.rows ?? fans?.rows ?? []);
  const nameOf = useMemo(() => subjectNamer(snapshot), [snapshot]);
  const selected = selectedIds.join(",");
  return {
    snapshot,
    reading: calc,
    value,
    sheet,
    fans,
    roster,
    nameOf,
    selected,
    issue: issueOf(selected),
    state: value?.calcView ?? EMPTY_CALC_STATE,
    fanKey: stableFanKey,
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
  const held = valueOf(calc) ?? valueOf(rosterRead);
  const snapshot = calcSnapshot(held?.calcSnapshot);
  const fans = held?.fans;
  const roster = rosterOrder(held?.rows ?? fans?.rows ?? []);
  const busy = calc.state === "reading" || calc.state === "refreshing";
  const nameOf = useMemo(
    () => ("kind" in snapshot ? (id: number) => String(id) : subjectNamer(snapshot)),
    [snapshot],
  );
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
      {("kind" in snapshot ? [] : calcSystems(snapshot)).map((name) => (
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
  const snapshot = calcSnapshot(valueOf(props.calc)?.calcSnapshot);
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
  onRecord,
  snapshot,
}: FansLedgerProps & { snapshot: DuctSnapshot }) {
  const show = useShowInRevit();
  const observation = useNativeObservation();
  const [said, setSaid] = useState<string | null>(null);
  const nativeElement = (id: number) => {
    const e = [...snapshot.nodes, ...snapshot.segments].find((e) => e.id === id);
    if (!e) throw Error(`Element ${id} is unavailable`);
    return e;
  };
  const { reading, value, sheet, roster, nameOf, selected, busy } = useCalcData(
    { calc, selected: selectedIds },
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
      terminal: (id) => Object.hasOwn(state.inputs?.terminals ?? {}, String(id)),
      fix: (blocker) => blocker.typedCloser ?? null,
      nameOf,
      settings: {
        says: "Choose a parameter in Settings ›",
        href: routeAddress("settings").link({}, search),
      },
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
    const linkTo = (action: CloserAction | null | undefined): CloserLink | null => {
      if (!action || !DUCTS_FIXES.has(action.kind)) return null;
      const name = nameOf(blocker.elementId);
      const what =
        action.kind === "encounter"
          ? `encounter ${name}`
          : action.kind === "cap"
            ? `end ${name}`
            : action.kind === "price"
              ? `assignment ${action.family}`
              : action.kind === "table"
                ? `table ${action.rule}`
                : `fitting ${name}`;
      return {
        says: `Fix in /duct-systems: ${what} ›`,
        href: ductsLink(
          port ?? null,
          search,
          blocker.subject
            ? { kind: "subject", code: blocker.subject as SubjectRefCode }
            : { kind: "route" },
        ),
      };
    };
    const link = closer.link ?? linkTo(closer.action) ?? linkTo(closer.choices?.[0]?.action);
    const bind = <
      T extends {
        link?: CloserLink | null;
        action: CloserAction | null;
        refusal: string | null;
        verb: string;
      },
    >(
      part: T,
      l = part.link ?? linkTo(part.action),
    ) => ({
      ...part,
      link: l,
      action: l ? null : part.action,
      refusal: l ? null : part.refusal,
      verb: l ? l.says : part.verb,
    });
    return {
      ...bind(closer, link),
      input: link ? null : closer.input,
      secondary: closer.secondary && bind(closer.secondary),
      crossing: closer.crossing && bind(closer.crossing, linkTo(closer.crossing.action)),
      choices: link ? null : closer.choices,
    };
  };
  const at = (cell: string, id: number) => ({
    at: "cell" as const,
    product: "fans",
    cell,
    subject: elementSubject(nativeElement(id)),
  });
  const writeOf = ({ action, refusal }: Closer): CellWrite[] => {
    if (refusal || !action) return [];
    switch (action.kind) {
      case "drop": {
        const cell = action.terminal ? "terminalDrops" : "componentDrops";
        const value = { inWg: action.value, ...(action.ref && { source: action.ref }) };
        return [{ target: at(cell, action.elementId), value }];
      }
      case "cfm":
        return [{ target: at("flows", action.elementId), value: action.value }];
      case "unitCfm":
        return [{ target: at("equipmentFlows", action.unitId), value: action.value }];
      default:
        return [];
    }
  };
  const writesOf = (closers: readonly Closer[]) => [
    ...new Map(
      closers.flatMap(writeOf).map((write) => [cellTargetId(write.target), write]),
    ).values(),
  ];
  const ownPane = (
    <Ledger
      props={{
        sheet: sheet,
        blockers: state.blockers,
        taken: state.taken,
        inputs: state.inputs,
        busy: busy,
        loading: calc.state === "refreshing",
        error: said,
        setFlow: (id, cfm) => {
          const target = at("flows", id);
          return onEdit([cfm === null ? { target, clear: true } : { target, value: cfm }]);
        },
        closerOf: closerOf,
        close: async (closer: Closer) => {
          const { action } = closer;
          if (action?.kind === "select") {
            const shown = await show(observedElements(observation, [...action.ids]), true);
            return setSaid(shown.kind === "action" ? null : shown.message);
          }
          if (action?.kind !== "rule") return onEdit(writesOf([closer]), closer.verb);
          const decision = joinDecision(snapshot, action.pair, closer.says);
          setSaid(
            await onRecord({
              decision,
              saw: [...(value?.rulings.saw?.[decisionKeyCode(decision.key)] ?? [])],
            }),
          );
        },
        closeMany: (closers: readonly Closer[]) => onEdit(writesOf(closers)),
        focusedBlocker: issueOf(selected) || null,
        focusBlocker: (issue: string | null) => {
          onSelect(issue ? issueSubject(issue) : "");
        },
      }}
    />
  );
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
  const elements = ductElements(snapshot);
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
