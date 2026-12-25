import { Eye, Settings } from "lucide-react";
import { encounterRows } from "../encounter-closer.ts";
import { List, Scroll, useCollection } from "@pe/ui/list";
import { Hint } from "@pe/ui/overlay";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Cell, Empty, type CommandName } from "@pe/ui/write";
import { fansLink } from "@pe/ducts-contract/fans/link";
import type { SubjectKey } from "@pe/web-kernel/attention";
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { ductElements, linkSearch } from "../../identity.ts";
import { subscribe as knobsChanged } from "@pe/web-kernel/knobs/knobs";
import { useRevitSubjectProps } from "@pe/web-kernel/revit/element-menu";
import { useAdmittedSubject } from "@pe/web-kernel/shell/subject";
import {
  cellPatches,
  subjectCode,
  type DecisionKey,
  type DecisionsReading,
  type ListSearch,
  type ReadingState,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { DUCT_UNIT_KINDS } from "@pe/host-contracts/generated";
import { neutralFansWork } from "@pe/ducts-contract/fans/fans";
import { stagedValues } from "@pe/ducts-contract/duct-systems/ducts";
import { catalogLinkKey } from "@pe/ducts-domain/catalog";
import { suggestKind } from "@pe/ducts-domain/roster";
import { kindMeaning, kindDisabledReason } from "../../calc/kind-meaning.ts";
import { DEFAULT_DESIGN_FRICTION_RATE } from "@pe/ducts-domain/duct-systems/equivalent-length";
import { neighboursOf, type Neighbour } from "@pe/ducts-domain/neighbours";
import { noRunBranches } from "@pe/ducts-domain/duct-systems/no-runs";
import { pendingCount } from "@pe/ducts-domain/staged";
import { runsOf } from "@pe/ducts-domain/calc-runs";
import { scopeOf, sectionsOf, systemScope } from "@pe/ducts-domain/system-scope";
import { systemSearch } from "@pe/ducts-domain/duct-systems/system-search";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { groupLabels } from "@pe/ducts-domain/words";
import * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { z } from "zod";
import type { DuctsPaneProps, DuctsRosterData } from "../context.ts";
import { refusalOf } from "../../context.ts";
import { airflowOptions } from "@pe/ducts-domain/airflow";
import {
  cellFocusOf,
  cellFocusSubject,
  focusedElement,
  issueOf,
  issueSubject,
  selectedKeys,
} from "../../cell-focus.ts";
import {
  annotatedFindings,
  focusRow,
  inboxRows,
  stageIssues,
  type InboxItem,
} from "@pe/ducts-domain/duct-systems/inbox-rows";
import { activeName, namesOf, systemCode } from "../../identity.ts";
import { DuctsOwner, ReadingAbsent, commands } from "../pane-context.tsx";
import { DUCTS_MULTI } from "../../selection.ts";
import type { EditMeta } from "../../calc/input-history.neutral.ts";
import { EMPTY_SNAPSHOT } from "@pe/ducts-domain/calc/scoped-snapshot";
import { noRunParts, subjectNamer } from "../../subject-text.tsx";
import {
  decidedRuling,
  pendingRulings,
  rulingDecision,
  withRecorded,
  type RulingDraft,
} from "@pe/ducts-domain/rulings";
import { Decisions, type RecordInput } from "@pe/web-kernel/decisions";
import type { systemList } from "@pe/ducts-domain/duct-systems/system-list";
import type { SystemNote } from "@pe/ducts-domain/duct-systems/system-list-search";
import { systemReadCoverage } from "@pe/ducts-domain/system-reads";
import type { TreeNode } from "../network/model.ts";
import { buildCalcTree, runNodesOf } from "../network/calc-model.ts";
import type { Priced } from "./priced.ts";
import { useGroupEncoding } from "../../encoding/use-encoding.ts";
import { BarRules, systemNoteCount, systemRowParts } from "./bar.tsx";
import { FanFacts, fanFacts, type FanFact } from "./fan-sections.tsx";
import { Inbox, type FanVerbs } from "./inbox.tsx";
import { ductEnds, endsOf } from "@pe/ducts-domain/ruling-review";
import type { RulingReview } from "@pe/ducts-contract/duct-systems/ducts-read";
import { RulingReviewLine } from "./ruling-review.tsx";
import { RoomAirflow } from "./room-airflow.tsx";
import { isRoomTerminals } from "@pe/ducts-domain/room-terminals";
import { useDrawing } from "./words.tsx";
import { grilleLabels } from "./labels.ts";
import { DuctsPicture } from "./picture.tsx";
import type { PictureParts } from "@pe/web-kernel/scene/picture/content";
import { RulesTree, ruleOfIds } from "./rules-pane.tsx";
import { SystemColours } from "./settings.tsx";
import { SystemTree } from "./tree-sidebar.tsx";
function useNetworkData(pane: DuctsPaneProps) {
  const { pricing, network: networkRead, target, work: workAccess } = pane;
  const held = "value" in pricing ? pricing.value : undefined;
  const workDoc = held?.design ?? null;
  const decisions = (held?.decisions ?? null) as DecisionsReading | null;
  const system = namesOf(pane.system);
  const fanScope = system !== "all" && !system.length ? pane.fan : null;
  const hasScope = system !== "all" && (system.length > 0 || fanScope !== null);
  const systems = useMemo(() => (system === "all" ? [] : system), [pane.system]);
  const active = activeName(pane.system, []);
  const selected = pane.selected.join(",");
  const doc = target?.kind === "document" ? target.key : null;
  const search = useMemo(() => linkSearch(target, pane.search), [target, pane.search]);
  const snapshot = ("value" in networkRead ? networkRead.value : null) as
    | import("@pe/ducts-contract/duct-systems/ducts-read").DuctsNetworkData
    | null;
  const pricingData = useDrawing(held);
  const priced = pricing.state === "ready" ? pricingData : undefined;
  const calcView = useMemo<Priced | null>(
    () => (priced ? { ...priced.survey, calcs: priced.calcs } : null),
    [priced],
  );
  const edit = useMemo(() => stagedValues(workDoc ?? null, workDoc ?? neutralFansWork), [workDoc]);
  const seen = held ? withRecorded(workDoc, decisions) : null;
  const attentionDoc = doc ?? "ducts:unbound";
  const selection = useMemo(
    () => Atom.make<ReadonlySet<SubjectKey>>(new Set(selectedKeys(pane.selected))),
    [pane.selected],
  );
  const select = pane.onSelect;
  const write = useCallback(
    async (patches: RouteStatePatch[], history?: EditMeta) => {
      return workAccess.patch(patches, history);
    },
    [workAccess],
  );
  const scope = useMemo(() => (snapshot ? scopeOf(snapshot, systems) : null), [snapshot, systems]);
  const subjectIds = scope?.groups
    .map((group) => edit.subject[group] ?? workDoc?.subject[group]?.edit?.value)
    .find((ids) => ids != null);
  const version = snapshot?.sourceVersion;
  const coverage = snapshot ? systemReadCoverage(snapshot, snapshot) : null;
  const stageScope = async (row: {
    kind?: string;
    group?: string;
    unitId?: number;
    systemId?: number;
  }) => {
    if (!snapshot) return { code: "scope", message: "Read the network first" };
    const group = (key: string) => subjectCode({ keyKind: "group", key });
    let intent: { groups: string[] } | { fan: { unitId: number; systemId: number } } | null = null;
    if (row.kind === "price") {
      const groups = active ? systemScope(snapshot, active).groups : [];
      if (groups.length) intent = { groups: groups.map(group) };
    } else if (
      row.kind === "heal" &&
      row.group &&
      active &&
      systemScope(snapshot, active).groups.includes(row.group)
    ) {
      intent = { groups: [group(row.group)] };
    } else if (
      row.kind === "assign-fan" &&
      row.unitId != null &&
      row.systemId != null &&
      snapshot.systems.find((system) => system.id === row.systemId)?.name === active
    ) {
      intent = { fan: { unitId: row.unitId, systemId: row.systemId } };
    }
    return intent
      ? workAccess.at(["writeIntent"]).stage(intent, { label: "Choose write scope" })
      : { code: "scope", message: "Choose a write target in the active system" };
  };
  const scopeCommand = (row?: unknown, compact?: boolean) => {
    const choice = scopeChoice.safeParse(row);
    if (!choice.success) return null;
    const { kind, group, unitId } = choice.data;
    const name = (
      kind === "price"
        ? "--pe.duct-systems.choose-scope"
        : `--pe.duct-systems.choose-scope.${kind}.${encodeURIComponent(group ?? String(unitId))}`
    ) as CommandName;
    return (
      <Button
        name={name}
        label="Choose write scope"
        icon={compact ? <Eye size={14} /> : undefined}
        iconOnly={compact}
        refusal={refusalOf(workAccess.state)}
        act={async () => {
          const refused = await stageScope(choice.data);
          return refused ? { kind: "refused", text: refused.message } : null;
        }}
      />
    );
  };
  return {
    hasScope,
    fanScope,
    systems,
    active,
    selected,
    select,
    selectElement: (id: number | null) =>
      select(id === null ? "" : (ductElements(snapshot).keyOf(id) ?? "")),
    document: doc,
    attentionDoc,
    selection,
    snapshot: snapshot ?? EMPTY_SNAPSHOT,
    snapshotRead: networkRead,
    pricingRead: pricing,
    priced: calcView,
    criteria: priced?.criteria,
    analysis: priced?.analysis ?? null,
    subject: subjectIds ? { ids: subjectIds, work: workDoc } : null,
    work: {
      doc: seen,
      revision: workAccess.revision,
      write: (patches: RouteStatePatch[]) => write(patches),
    },
    captureSource:
      networkRead.state === "ready" && doc && version ? { document: doc, version } : null,
    scopeCommand,
    fanRoster: held?.fanRows ?? [],
    decisions,
    rulingReviews: (held?.rulingReviews ?? []) as RulingReview[],
    roomTerminals: held?.roomTerminals,
    draft: workDoc,
    edit: pendingCount(workDoc),
    search,
    coverage: coverage
      ? {
          ...coverage,
          reading:
            networkRead.state === "reading" || networkRead.state === "refreshing" ? systems : [],
        }
      : null,
  };
}
const scopeChoice = z.object({
  kind: z.enum(["price", "heal", "assign-fan"]),
  group: z.string().optional(),
  unitId: z.number().optional(),
  systemId: z.number().optional(),
});
type NetworkData = ReturnType<typeof useNetworkData>;
type Coverage =
  | (Pick<NonNullable<NetworkData["coverage"]>, "read" | "of"> & {
      reading: readonly string[];
      report?: string;
    })
  | null
  | undefined;

function NetworkFrame({
  data,
  children,
  jump,
}: {
  data: NetworkData;
  children: ReactNode;
  jump?: import("react").RefObject<((key: SubjectKey) => void) | null>;
}) {
  const subjectProps = useRevitSubjectProps();
  const nameOf = useMemo(() => subjectNamer(data.snapshot), [data.snapshot]);
  const elements = useMemo(() => ductElements(data.snapshot), [data.snapshot]);
  return (
    <DuctsOwner
      value={{
        selected: data.selected,
        select: data.select,
        commands: data.scopeCommand,
        fanRoster: data.fanRoster,
        search: data.search,
      }}
    >
      <SubjectTextContext.Provider
        value={{
          doc: data.attentionDoc,
          nameOf,
          uniqueIdOf: elements.uniqueIdOf,
          go: (id: number) => {
            const key = elements.keyOf(id);
            return jump?.current && key ? jump.current(key) : data.selectElement(id);
          },
          refProps: subjectProps,
        }}
      >
        {children}
        {"value" in data.snapshotRead ? null : <ReadingAbsent reading={data.snapshotRead} />}
      </SubjectTextContext.Provider>
    </DuctsOwner>
  );
}
const NO_GROUPS: readonly string[] = [];
const NO_NEIGHBOURS: readonly Neighbour[] = [];
const NO_NOTES: Readonly<Record<string, SystemNote>> = {};
const NO_SYSTEMS: ReturnType<typeof systemList> = [];
const partialWord = (coverage: Coverage) =>
  coverage && coverage.read < coverage.of
    ? `${coverage.read} of ${coverage.of} systems read`
    : null;
export const systemsEmpty = (coverage: Coverage) =>
  coverage && coverage.of > 0 && coverage.read === 0
    ? { message: `None of ${coverage.of} systems read yet`, exit: "Choose systems in Open systems" }
    : { message: "No duct systems in this scope", exit: "Read a model containing duct systems" };
function ReadCoverage({ coverage }: { coverage: Coverage }) {
  const partial = partialWord(coverage);
  if (!coverage || (!partial && !coverage.report)) return null;
  return (
    <p className="flex flex-wrap items-baseline gap-2 text-small text-ink-2" data-e-coverage="">
      <span>
        {partial ?? `${coverage.read} of ${coverage.of} systems read`}
        {coverage.reading.length ? ` · reading ${coverage.reading.join(", ")}…` : ""}
        {coverage.report ? ` · ${coverage.report}` : ""}
      </span>
    </p>
  );
}
export function SystemsPane({
  pane,
  roster,
  systemSearch,
}: {
  pane: DuctsPaneProps;
  roster: ReadingState<DuctsRosterData>;
  systemSearch: ListSearch;
}) {
  const data = useNetworkData(pane);
  const { snapshot, priced, systems, active, work, analysis, coverage, search } = data;
  const { drawn, nameOf } = useTreeProjection(snapshot, priced, work.doc, systems);
  const overview = useDrawing("value" in roster ? roster.value : undefined);
  const systemRows =
    (data.hasScope ? analysis?.systems : undefined) ?? overview?.rows ?? NO_SYSTEMS;
  const notes = (data.hasScope ? analysis?.notes : undefined) ?? NO_NOTES;
  const system = systems;
  const systemKeys = { system, active, systemSearch };
  const latest = useRef(pane);
  latest.current = pane;
  const dropSelection = useCallback(() => {
    if (latest.current.selected.length) latest.current.onSelect("");
  }, []);
  const fansOf = useCallback(
    (system: ReturnType<typeof systemList>[number]) =>
      fanFacts(priced, drawn ? systemScope(drawn, system.name) : null),
    [priced, nameOf, drawn],
  );
  const systemsPane = (
    <>
      <SystemsList
        header={
          <div className="flex flex-wrap items-center justify-between gap-2 p-1">
            <span className="text-small">
              {systemRows.length} systems /{" "}
              {data.fanScope ? "fan repair scope open" : `${systems.length} open`}
            </span>
            <Popover>
              <Hint
                text="Duct settings"
                trigger={(t) => (
                  <PopoverTrigger
                    {...t}
                    data-control="framed"
                    aria-label="Duct settings"
                    className="relative"
                  >
                    <span className="inline-flex items-center gap-1">
                      <Settings aria-hidden size={14} />
                    </span>
                  </PopoverTrigger>
                )}
              />
              <PopoverContent
                aria-label="Duct settings"
                side="bottom"
                align="end"
                style={{ inlineSize: "20rem" }}
              >
                <div className="flex flex-col gap-2">
                  <a href={fansLink([], search)}>Fan inputs</a>
                  <SystemColours work={work} />
                </div>
              </PopoverContent>
            </Popover>
          </div>
        }
        systems={systemRows}
        all={pane.system.kind === "all"}
        fansOf={fansOf}
        nameOf={nameOf}
        notes={notes}
        drawn={drawn}
        page={systemKeys}
        onQuery={(nextSearch) => pane.onQuery({ systemSearch: nextSearch })}
        coverage={coverage}
        onClose={dropSelection}
      />
      <ReadCoverage coverage={coverage} />
    </>
  );
  return (
    <NetworkFrame data={data}>
      <BarRules snapshot={drawn} work={work} priced={priced}>
        {systemsPane}
      </BarRules>
    </NetworkFrame>
  );
}
export function TreePane({ pane, treeSearch }: { pane: DuctsPaneProps; treeSearch: ListSearch }) {
  const data = useNetworkData(pane);
  const { snapshot, priced, systems, work, selectElement, select } = data;
  const selectedElement = focusedElement(data.selected, ductElements(snapshot));
  const ruleOf = ruleOfIds(priced);
  const { scope, trees, labels, nameOf } = useTreeProjection(snapshot, priced, work.doc, systems);
  const { neighbours } = useNeighbours(snapshot, scope, systems);
  const drawGroups = drawGroupsOf(snapshot, scope, systems);
  const connected = (() => {
    const shown = new Set(systems);
    const via = new Map<string, number[]>();
    for (const n of neighbours)
      for (const system of n.systems)
        if (!shown.has(system) && !via.get(system)?.includes(n.unit))
          via.set(system, [...(via.get(system) ?? []), n.unit]);
    return [...via].map(([system, units]) => ({ system, units }));
  })();
  const encoded = useGroupEncoding(snapshot, priced, drawGroups, pane.pose.encoding);
  const reading = encoded.encoding.quantity ? encoded.encoding : null;
  const grilleName = useCallback(
    (n: TreeNode) => {
      const id = n.kind === "run" ? n.terminal : n.id;
      return (id != null ? labels.get(id) : undefined) ?? n.name;
    },
    [labels],
  );
  const jumpToRule = (key: string) => select(`rule:${key}`);
  const tree = trees.length ? trees : null;
  const critical =
    (tree ? runNodesOf(tree) : null)
      ?.filter((r) => r.terminal == null || !scope || scope.terminals.has(r.terminal))
      .reduce<TreeNode | null>(
        (best, r) => (r.total != null && (best?.total == null || r.total > best.total) ? r : best),
        null,
      ) ?? null;
  const scale = critical?.total ?? null;
  const designRate = priced?.effective.designFriction ?? DEFAULT_DESIGN_FRICTION_RATE;
  const treePane = tree ? (
    <>
      <Scroll className="min-h-0 flex-1">
        <div className="min-w-0 shrink-0">
          <SystemTree
            key={scope?.name}
            address={{
              search: treeSearch,
              onSearch: (nextSearch) => pane.onQuery({ treeSearch: nextSearch }),
            }}
            ctx={{
              trees: tree,
              scale,
              criticalKey: critical?.key ?? null,
              grilleName,
              selected: selectedElement,
              ruleOf,
              select: selectElement,
              jumpToRule,
              reading,
              designRate,
            }}
          />
          {connected.length ? (
            <div data-e-connected="" className="flex flex-col items-start py-1">
              <p className="text-small text-ink-2 px-gutter py-1">Connected</p>
              {connected.map(({ system, units }) => (
                <span key={system} data-e-connected-system={system}>
                  {`${system} · via ${units.map(nameOf).join(", ")}`}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </Scroll>
    </>
  ) : null;
  return <NetworkFrame data={data}>{treePane}</NetworkFrame>;
}
export function InboxBody({
  pane,
  rulingSearch,
}: {
  pane: DuctsPaneProps;
  rulingSearch: ListSearch;
}) {
  const data = useNetworkData(pane);
  return data.hasScope ? (
    <ScopedInbox pane={pane} data={data} rulingSearch={rulingSearch} />
  ) : (
    <p className="p-3 text-ink-2">Choose a system to see its rulings.</p>
  );
}
export function decisionLabels(snapshot: Pick<DuctSnapshot, "nodes" | "segments">) {
  const elements = ductElements(snapshot);
  const nameOf = subjectNamer(snapshot);
  const resolve = (decision: DecisionKey) => {
    const ends = endsOf(decision);
    const names = ends.flatMap((code) => {
      const id = elements.idOf(code);
      return Number.isNaN(id) ? [] : [`${nameOf(id)} · #${id}`];
    });
    return { ends, names, prefix: `${decision.ruling?.replace(/[-.]/g, " ") ?? "role"} at` };
  };
  return {
    live: (decision: DecisionKey) => {
      const { ends, names, prefix } = resolve(decision);
      return names.length === ends.length ? `${prefix} ${names.join(" and ")}` : undefined;
    },
    labelOf: (decision: DecisionKey) => {
      const { names, prefix } = resolve(decision);
      return `${prefix} ${names.join(" and ") || "an element outside this read"}`;
    },
  };
}
function ScopedInbox({
  pane,
  data,
  rulingSearch,
}: {
  pane: DuctsPaneProps;
  data: NetworkData;
  rulingSearch: ListSearch;
}) {
  const { snapshot, priced, systems, work, edit, selected, select } = data;
  const projection = useTreeProjection(snapshot, priced, work.doc, systems);
  const { inbox } = useInboxProjection(
    snapshot,
    priced,
    work.doc,
    projection,
    edit,
    data.analysis,
    data.criteria,
  );
  const inboxWork = useMemo(
    () => ({ ...work, doc: data.draft, decisions: data.decisions }),
    [data.draft, work.revision, work.write, data.decisions],
  );
  const focused = inbox
    ? focusRow(
        issueOf(selected) || selected,
        new Set([...inbox.fix, ...inbox.set, ...inbox.diagnostics].map((row) => row.key)),
      )
    : null;
  const handles: FanVerbs = { render: commands };
  const [role, setRole] = useState<RulingDraft | null>(null);
  const reading = data.decisions && {
    ...data.decisions,
    decisions: data.decisions.decisions.filter(
      ({ key }) => key.product === "ducts" && !isRoomTerminals(key),
    ),
  };
  const drafts = [...pendingRulings(data.draft, data.decisions), ...(role ? [role] : [])];
  const onlyRooms =
    !!data.roomTerminals?.length &&
    !!reading &&
    !reading.problem &&
    !reading.unusable &&
    !reading.decisions.length &&
    !drafts.length;
  const { live: liveLabelOf, labelOf } = decisionLabels(snapshot);
  const ends = ductEnds(snapshot);
  const drafted = ({ segment, key, to }: RulingDraft) => {
    const decision = rulingDecision(segment, key);
    return {
      key: decision,
      label: labelOf(decision),
      value: to,
      by: data.draft?.[segment][key]?.edit?.by,
      ...ends.evidence(decision),
    };
  };
  const record = async (input: RecordInput) => {
    const error = await pane.record(input);
    const at = decidedRuling(input.decision.key);
    if (!error && at?.segment === "roles") setRole(null);
    if (error || at?.segment !== "assumptions") return error;
    const cell = data.draft?.assumptions[at.key];
    const verdict = cell?.edit?.value?.kind === "verdict" ? cell.edit.value.verdict : null;
    if (!cell?.edit || (verdict !== null && verdict !== "ignore")) return null;
    const left = await work.write(cellPatches(["assumptions"], at.key, cell, { kind: "clear" }));
    return left
      ? "Recorded for the team, but the draft on this computer could not be cleared."
      : null;
  };
  return (
    <NetworkFrame data={data}>
      {reading && !onlyRooms && (
        <Decisions
          reading={reading}
          at={{ target: pane.target }}
          drafts={drafts.map(drafted)}
          labelOf={liveLabelOf}
          review={(standing) => {
            const review = data.rulingReviews.find(
              ({ ruling }) => ruling === standing.inEffect?.sha256,
            );
            return (
              review && (
                <RulingReviewLine
                  key={review.ruling}
                  standing={standing}
                  review={review}
                  labelOf={labelOf}
                  refusal={reading.problem?.message ?? null}
                  record={record}
                />
              )
            );
          }}
          record={record}
        />
      )}
      {data.roomTerminals && (
        <RoomAirflow
          recorded={data.roomTerminals}
          offer={pane.rooms}
          refusal={reading?.problem?.message ?? null}
          record={pane.record}
        />
      )}
      {inbox && (
        <Inbox
          groups={inbox}
          work={inboxWork}
          onRole={setRole}
          onFocusCell={(cell) => select(cellFocusSubject(snapshot, systems, cell))}
          write={{ control: commands({ kind: "price" }), row: inbox.write }}
          heal={handles}
          fan={handles}
          cells={commands}
          selected={focusedElement(selected, ductElements(snapshot))}
          focused={focused}
          onPick={(key) => select(issueSubject(key))}
          address={{
            search: rulingSearch,
            onSearch: (nextSearch) => pane.onQuery({ rulingSearch: nextSearch }),
          }}
        />
      )}
    </NetworkFrame>
  );
}
export function NetworkPicture({
  pane,
  rulingSearch,
  picture,
}: {
  pane: DuctsPaneProps;
  rulingSearch: ListSearch;
  picture: (parts: PictureParts) => ReactNode;
}) {
  const data = useNetworkData(pane);
  return data.hasScope ? (
    <ScopedNetworkPicture pane={pane} rulingSearch={rulingSearch} picture={picture} data={data} />
  ) : (
    <p className="p-3 text-ink-2">Choose a system to see its picture.</p>
  );
}
function ScopedNetworkPicture({
  pane,
  rulingSearch,
  picture,
  data,
}: {
  pane: DuctsPaneProps;
  rulingSearch: ListSearch;
  picture: (parts: PictureParts) => ReactNode;
  data: NetworkData;
}) {
  const { snapshot, priced, systems, active, work, edit, analysis, coverage } = data;
  const projection = useTreeProjection(snapshot, priced, work.doc, systems);
  const { drawn, scope, groups, trees, nameOf } = projection;
  const { heal, inbox } = useInboxProjection(
    snapshot,
    priced,
    work.doc,
    projection,
    edit,
    data.analysis,
    data.criteria,
  );
  const drawGroups = drawGroupsOf(snapshot, scope, systems);
  const { displayMembers, neighbours } = useNeighbours(snapshot, scope, systems);
  const activeScope = active ? systemScope(drawn, active) : null;
  const issues = useMemo(() => (inbox ? stageIssues(inbox) : []), [inbox]);
  const rows = useMemo(
    () =>
      new Map(
        inbox
          ? [...inbox.fix, ...inbox.set, ...inbox.diagnostics].map((row) => [row.key, row] as const)
          : [],
      ),
    [inbox],
  );
  const membership = useMemo(() => {
    const members = new Map<SubjectKey, readonly SubjectKey[]>();
    const elements = ductElements(snapshot);
    const keys = elements.keysOf;
    for (const issue of issues) members.set(`issue:${issue.key}`, keys(issue.ids));
    const walk = (node: TreeNode): number[] => {
      const ids = [
        ...new Set([...(node.id == null ? [] : [node.id]), ...node.children.flatMap(walk)]),
      ];
      if (node.kind !== "element") members.set(`${node.kind}:${node.key}`, keys(ids));
      return ids;
    };
    trees.forEach(walk);
    return members;
  }, [issues, trees]);
  const issueScope = useMemo(
    () =>
      scope
        ? new Set(
            drawn.groups
              .filter((group) => groups.includes(group.id))
              .flatMap((group) => group.issueIds),
          )
        : null,
    [scope, drawn, groups],
  );
  const diagnostic =
    rulingSearch.pills.find((pill) => pill.field === "kind" && pill.op === "=")?.value ?? "";
  const annotated = useMemo(
    () => (inbox ? annotatedFindings(inbox, heal, diagnostic) : new Set<string>()),
    [inbox, heal, diagnostic],
  );
  const encoded = useGroupEncoding(snapshot, priced, drawGroups, pane.pose.encoding);
  const activeCritical = runNodesOf(trees)
    .filter(
      (run) =>
        run.scale != null && run.terminal != null && activeScope?.terminals.has(run.terminal),
    )
    .reduce<TreeNode | null>(
      (best, run) =>
        run.total != null && (best?.total == null || run.total > best.total) ? run : best,
      null,
    );
  const systemRows = analysis?.systems ?? NO_SYSTEMS;
  const notes = analysis?.notes ?? NO_NOTES;
  const chosen = systemRows.find((row) => row.key === active);
  const census = {
    systems: systemRows.length,
    priced: systemRows.filter((row) => row.total != null).length,
    fix: systemRows.filter((row) =>
      systemNoteCount(row, notes[row.key]).issues.some((issue) => issue.tone === "alarm"),
    ).length,
    partial: partialWord(coverage),
  };
  const jump = useRef<((key: SubjectKey) => void) | null>(null);
  return (
    <NetworkFrame data={data} jump={jump}>
      <DuctsPicture
        pane={pane}
        snapshot={"value" in data.snapshotRead ? snapshot : null}
        priced={priced}
        analysis={analysis}
        source={{
          version: data.captureSource?.version ?? "",
          current: data.snapshotRead.state === "ready",
        }}
        subject={data.subject}
        work={work}
        picture={picture}
        membership={membership}
        rows={rows}
        issueScope={issueScope}
        annotated={annotated}
        issues={issues}
        scale={encoded}
        nameOf={nameOf}
        jump={jump}
        groups={drawGroups}
        members={displayMembers}
        neighbours={neighbours}
        identity={{
          system: chosen ? { ...chosen, note: notes[chosen.key] } : null,
          census,
          refreshing: data.snapshotRead.state !== "ready",
          open: () => {},
          breakdown:
            activeCritical?.split && activeCritical.total
              ? {
                  split: activeCritical.split,
                  scale: activeCritical.total,
                  fans: () => <FanFacts facts={fanFacts(priced, activeScope)} nameOf={nameOf} />,
                }
              : null,
        }}
      />
    </NetworkFrame>
  );
}
function useInboxProjection(
  snapshot: DuctSnapshot,
  priced: NetworkData["priced"],
  doc: NetworkData["work"]["doc"],
  projection: ReturnType<typeof useTreeProjection>,
  edit: number,
  analysis: NetworkData["analysis"],
  criteria: NetworkData["criteria"],
) {
  return useMemo(() => {
    const { scope, nameOf, groupLabel } = projection;
    if (!priced || !analysis) return { heal: null, inbox: null };
    const surveyed = priced;
    const heal = analysis.heal;
    const noRuns: InboxItem[] =
      priced && scope
        ? [
            ...new Set(
              noRunBranches(priced.snapshot, runsOf(priced.calcs), scope, priced.flows).values(),
            ),
          ].map((branch) => ({
            key: `no-run:${branch.elements[0]}`,
            group: "diagnostics",
            kind: "no-run",
            title: "Branch with no run",
            status: "outside priced paths",
            ids: branch.elements,
            note: branch.reasons.map((reason) => reason.text).join("; "),
            parts: [
              "Branch ",
              { id: branch.elements[0]! },
              " has no run. ",
              ...noRunParts(branch, priced.snapshot),
              ...priced.findings
                .filter(
                  (finding) =>
                    finding.kind === "missed-join" &&
                    finding.elementIds.some((id) =>
                      branch.reasons.some((reason) => reason.at === id),
                    ),
                )
                .flatMap((finding) => ["../../ducts/screen/. ", finding.note]),
            ],
            verbs: [{ kind: "select", ids: branch.elements }],
          }))
        : [];
    const base = inboxRows({
      snapshot: surveyed.snapshot,
      scope,
      findings: surveyed.findings,
      flows: surveyed.flows,
      equipmentFlows: surveyed.equipmentFlows,
      doc,
      nameOf,
      groupLabel,
      heal,
      airflow: airflowOptions(surveyed.snapshot, scope),
      unitAirflow: airflowOptions(surveyed.snapshot, scope, "unit"),
      roles: surveyed.roles,
      criteria,
      write: { edit, esp: 0 },
    });
    return {
      heal,
      inbox: {
        ...base,
        fix: [...base.fix, ...encounterRows(priced.calcs.flatMap((c) => c.issues))],
        diagnostics: [...base.diagnostics, ...noRuns],
      },
    };
  }, [snapshot, priced, doc, projection, edit, analysis, criteria]);
}
export function RulesBody({ pane, wide = false }: { pane: DuctsPaneProps; wide?: boolean }) {
  const data = useNetworkData(pane);
  const { snapshot, priced, systems, selected, work, select } = data;
  const { drawn, groups, nameOf } = useTreeProjection(snapshot, priced, work.doc, systems);
  const ruleFocus = selected.startsWith("rule:") ? selected.slice(5) : null;
  const requestedCell = cellFocusOf(selected);
  const landing = requestedCell?.pane === (wide ? "all" : "this") ? requestedCell : null;
  const setRuleFocus = (key: string | null) => select(key ? `rule:${key}` : "");
  const rulesPane = (
    <>
      {priced ? (
        <RulesTree
          snapshot={drawn ?? snapshot}
          priced={priced}
          groups={groups}
          wide={wide}
          work={work}
          focus={ruleFocus}
          onFocus={setRuleFocus}
          landing={landing}
          nameOf={nameOf}
        />
      ) : pane.pricing.state === "refreshing" ? (
        <p className="text-ink-2 p-2">Loading rules</p>
      ) : null}
    </>
  );
  return <NetworkFrame data={data}>{rulesPane}</NetworkFrame>;
}
type SystemListItem = ReturnType<typeof systemList>[number];
const SystemsList = memo(function SystemsList({
  header,
  systems,
  all,
  fansOf,
  nameOf,
  notes,
  drawn,
  page,
  onQuery,
  coverage,
  onClose,
}: {
  header: ReactNode;
  systems: readonly SystemListItem[];
  all: boolean;
  fansOf: (system: SystemListItem) => FanFact[];
  nameOf: (id: number) => string;
  notes: Readonly<Record<string, SystemNote>>;
  drawn: DuctSnapshot | null;
  page: {
    system: readonly string[];
    active: string;
    systemSearch: ListSearch;
  };
  onQuery: (search: ListSearch) => void;
  coverage: Coverage;
  onClose: () => void;
}) {
  const door = useAdmittedSubject();
  const searchable = useMemo(() => (drawn ? systemSearch(drawn) : null), [drawn]);
  const openSystem = (name: string) => {
    if (all || page.system.includes(name)) onClose();
    if (all) door?.select([systemCode(name)]);
    else door?.toggle(systemCode(name));
  };
  const nodes = useMemo(() => systems.map((item) => ({ key: item.key, item })), [systems]);
  const of = useCollection({
    nodes,
    text: (system) =>
      [system.name, system.sub, ...(searchable?.get(system.key)?.text ?? [])]
        .concat((searchable?.get(system.key)?.ids ?? []).map(String))
        .join(" "),
    query: page.systemSearch,
    onQuery,
    selection: "many",
    selected: useMemo(() => new Set(page.system), [page.system]),
    onPick: openSystem,
    refused: (system) => door?.toggleRefusal(systemCode(system.key)) ?? null,
  });
  const active = page.active;
  useEffect(() => {
    if (systems.some((row) => row.key === active)) of.reveal(active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  const empty = systemsEmpty(coverage);
  return (
    <>
      {header}
      <div className="flex gap-1 px-1">
        <Button label="All systems" onPress={() => door?.all()}>
          All
        </Button>
        <Button
          label="Clear systems"
          onPress={() => {
            onClose();
            door?.clear();
          }}
        >
          Clear
        </Button>
      </div>
      <Scroll className="min-h-0 flex-1">
        <List
          of={of}
          label="systems"
          search="always"
          row={(system) => {
            const fans = fansOf(system);
            return systemRowParts(
              system,
              () => openSystem(system.key),
              notes[system.key],
              fans.map((f) => `${nameOf(f.unit)} ${f.role}: ${f.says}`),
              () => <FanFacts facts={fans} nameOf={nameOf} />,
            );
          }}
          empty={
            <Empty story="scope" exit={empty.exit}>
              {empty.message}
            </Empty>
          }
        />
      </Scroll>
    </>
  );
});
export function AllRulesBody({ pane }: { pane: DuctsPaneProps }) {
  const { snapshot } = useNetworkData(pane);
  const kinds = new Map(
    (snapshot?.nodes ?? [])
      .filter((node) => node.kind === "equipment")
      .map((node) => [catalogLinkKey(node.family, node.type), node]),
  );
  return (
    <>
      <RulesBody pane={pane} wide />
      <section aria-label="Unit kinds" className="flex flex-col gap-2 p-2">
        <h3 className="text-head">Unit kinds</h3>
        {[...kinds].map(([key, node]) => {
          const cell = pane.work.at(["kinds", key]);
          const label = [node.family, node.type].filter(Boolean).join(" / ");
          return (
            <div key={key} className="flex flex-col gap-1">
              <span>{label}</span>
              <UnitKind node={node} label={label} cell={cell} />
            </div>
          );
        })}
      </section>
    </>
  );
}
type KindCell = ReturnType<DuctsPaneProps["work"]["at"]>;
type KindNode = Parameters<typeof kindMeaning>[0];
const refusedOutcome = (refusal: { message: string } | null) =>
  refusal ? ({ kind: "refused", text: refusal.message } as const) : null;
function UnitKind({ node, label, cell }: { node: KindNode; label: string; cell: KindCell }) {
  const options = DUCT_UNIT_KINDS.map((kind) => ({
    kind,
    meaning: kindMeaning(node, kind),
    refusal: kindDisabledReason(node, kind) ?? null,
  }));
  const edit = cell.value.edit;
  const value = edit ? edit.value : suggestKind(node);
  const kindOf = (v: unknown) =>
    v && typeof v === "object" && "kind" in v ? String((v as { kind: unknown }).kind) : "";
  return (
    <>
      <span>{label}</span>
      <Cell
        label={`Unit kind ${label}`}
        value={value}
        model={suggestKind(node)}
        staged={edit?.by}
        locked={cell.refusal}
        format={kindOf}
        pick={(choose) => <KindMenu options={options} onChoose={(kind) => choose({ kind })} />}
        commit={async (next) =>
          refusedOutcome(await cell.stage({ kind: kindOf(next) }, { label: `Unit kind ${label}` }))
        }
      />
      {edit && (
        <Button
          kind="quiet"
          label="Clear unit kind"
          onPress={() => void cell.clear({ label: `Clear unit kind ${label}` })}
        >
          Clear unit kind
        </Button>
      )}
    </>
  );
}
function KindMenu({
  options,
  onChoose,
}: {
  options: readonly { kind: string; meaning: string; refusal: string | null }[];
  onChoose: (kind: string) => void;
}) {
  const nodes = useMemo(() => options.map((item) => ({ key: item.kind, item })), [options]);
  const of = useCollection({
    nodes,
    text: (o) => `${o.kind} ${o.meaning}`,
    onPick: onChoose,
    refused: (o) => o.refusal,
  });
  return (
    <Scroll className="max-h-64 w-72">
      <List of={of} label="Unit kinds" row={(o) => ({ title: o.kind, sub: o.meaning })} />
    </Scroll>
  );
}
function useTreeProjection(
  snapshot: DuctSnapshot,
  priced: NetworkData["priced"],
  doc: NetworkData["work"]["doc"],
  systems: readonly string[],
) {
  return useMemo(() => {
    const drawn = priced?.snapshot ?? snapshot;
    const scope = scopeOf(drawn, systems);
    const groups = scope?.groups ?? NO_GROUPS;
    const sections = scope ? sectionsOf(drawn, systems) : new Map<string, string>();
    const sectionOf = (group: string) => {
      const others = scope?.shared.get(group);
      const name = sections.get(group) ?? scope?.name ?? "";
      return others?.length ? `${name} \u00b7 shared with ${others.join(", ")}` : name;
    };
    const trees = scope
      ? buildCalcTree(drawn, priced?.calcs ?? [], groups, scope.members, sectionOf)
      : [];
    const labels = grilleLabels(drawn, runNodesOf(trees));
    const subjectName = subjectNamer(snapshot);
    const nameOf = (id: number) => labels.get(id) ?? subjectName(id) ?? "element not in snapshot";
    const names = groupLabels(drawn);
    const groupLabel = (group: string) =>
      sections.has(group) ? sectionOf(group) : (names.get(group) ?? "a duct network");
    return { drawn, scope, groups, sections, sectionOf, trees, labels, nameOf, groupLabel };
  }, [snapshot, priced, doc, systems]);
}
function drawGroupsOf(
  snapshot: DuctSnapshot,
  scope: ReturnType<typeof scopeOf>,
  systems: readonly string[],
) {
  const groups = scope?.groups ?? NO_GROUPS;
  const raw = scopeOf(snapshot, systems)?.groups;
  if (!raw) return groups;
  const merged = [...snapshot.nodes, ...snapshot.segments].flatMap((element) =>
    element.groupId && scope?.members.has(element.id) ? [element.groupId] : [],
  );
  return [...new Set([...groups, ...raw, ...merged])];
}

function useNeighbours(
  snapshot: DuctSnapshot,
  scope: ReturnType<typeof scopeOf>,
  systems: readonly string[],
) {
  const displayMembers = useMemo(
    () =>
      scope
        ? new Set([...scope.members, ...(scopeOf(snapshot, systems)?.members ?? [])])
        : undefined,
    [scope, snapshot, systems],
  );
  const multi = useSyncExternalStore(knobsChanged, DUCTS_MULTI.read, DUCTS_MULTI.read).selection;
  const neighbours = useMemo(
    () => (displayMembers ? neighboursOf(snapshot, displayMembers, multi) : NO_NEIGHBOURS),
    [snapshot, displayMembers, multi],
  );
  return { displayMembers, neighbours };
}
