import type { DuctSnapshot } from "@pe/ducts-domain/types";

import type { Members, SubjectKey } from "@pe/web-kernel/attention";
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { ductElements } from "../../identity.ts";
import { useContext, useMemo, type ReactNode, type RefObject } from "react";

import { damageLayers } from "@pe/web-kernel/scene/damage";
import {
  layersOn,
  type PictureLayer,
  type PictureOverlayFrame,
} from "@pe/web-kernel/scene/picture/content";
import type { Layer3D, SceneMeshes } from "@pe/web-kernel/scene/types";
import { emptyListSearch } from "@pe/host-contracts/agent";
import { runsOf, worstRun } from "@pe/ducts-domain/calc-runs";
import type { Neighbour } from "@pe/ducts-domain/neighbours";
import { noRunBranches } from "@pe/ducts-domain/duct-systems/no-runs";
import { snapshotById } from "@pe/ducts-domain/readiness";
import { scopeOf, systemScope } from "@pe/ducts-domain/system-scope";
import type { PictureParts } from "@pe/web-kernel/scene/picture/content";
import { hint, Prose } from "./words.tsx";

import { useAdmittedSubject } from "@pe/web-kernel/shell/subject";
import { DEFAULT_DESIGN_FRICTION_RATE } from "@pe/ducts-domain/duct-systems/equivalent-length";
import type { Priced } from "./priced.ts";
import { fanFacts } from "./fan-sections.tsx";
import type { DuctsPaneProps } from "../context.ts";
import { ReadingAbsent } from "../pane-context.tsx";
import type { Ruling } from "../../annotations.tsx";
import { elementNamer } from "../../element-names.tsx";
import { coloursOf } from "../../colours.ts";
import { NodeFactsView, SegmentFactsView } from "../../facts.tsx";
import { findingLayers, findingShapes, noRunLayers } from "../../finding-layers.ts";
import type { InboxItem, StageIssue } from "@pe/ducts-domain/duct-systems/inbox-rows";
import type { Run } from "../../legs.ts";
import { labelOfNode, legsOf } from "../../legs.ts";
import type { Split } from "@pe/ducts-domain/duct-systems/loss-split";
import { activeName, namesOf, systemCode } from "../../identity.ts";
import { subjectsOf } from "@pe/ducts-contract/finding-key.neutral";
import { DuctsOverlay, linesOf, useEquipment } from "../../picture-content.tsx";
import { indexOf, sceneOf, subjectScene } from "../../scene.ts";
import { Schematic } from "../../schematic.tsx";
import { paintOfDucts, stubIdsOf } from "../../selection.ts";
import { stubLabels } from "../../stub-labels.ts";
import { noRunParts } from "../../subject-text.tsx";
import type { systemList } from "@pe/ducts-domain/duct-systems/system-list";
import type { SystemNote } from "@pe/ducts-domain/duct-systems/system-list-search";
import type { LossesWork } from "../../work.ts";
import { EncodingPicker } from "../../encoding/picker.tsx";
import { ScaleLegend } from "../../encoding/scale-legend.tsx";
import type { GroupEncoding } from "../../encoding/use-encoding.ts";
import { BarPopover, fmtFt, SystemMark, systemNoteCount } from "./bar.tsx";
import { GoToSubject } from "../../screen/go-to.tsx";
import { useMarks } from "./rulings.tsx";
import { RunDetail, runOf } from "./run-detail.tsx";

import { DUCTS_FLAT, DUCTS_LAYER_OPTIONS } from "../../picture-options.ts";

import { issueOf, issueSubject } from "../../cell-focus.ts";
import { pickedName, pickedOf, rulingIssue, SubjectFacts } from "./picked.tsx";

interface DuctsPictureProps {
  pane: DuctsPaneProps;
  snapshot: DuctSnapshot | null;
  source: { version: string; current: boolean };
  priced: Priced | null;
  analysis:
    | import("@pe/ducts-contract/duct-systems/ducts-read").DuctsPricingData["analysis"]
    | null;
  subject: Run | null;
  work: LossesWork;
}

const fmt = (n: number | null | undefined, d = 3) => (n == null ? "—" : n.toFixed(d));
const hoverGroups = (group: SubjectKey) => !group.startsWith("issue:");

export interface DuctsPictureExtra {
  picture(parts: PictureParts): ReactNode;
  issues: readonly StageIssue[];
  groups: readonly string[];
  members?: ReadonlySet<number>;
  membership: Members;
  rows: ReadonlyMap<string, InboxItem>;
  neighbours: readonly Neighbour[];
  issueScope: ReadonlySet<string> | null;
  annotated: ReadonlySet<string>;
  scale: GroupEncoding;
  nameOf: (id: number) => string;
  identity: {
    system: (ReturnType<typeof systemList>[number] & { note: SystemNote | undefined }) | null;
    census: { systems: number; priced: number; fix: number; partial?: string | null };
    refreshing: boolean;
    open: () => void;
    breakdown: { split: Split; scale: number; fans: () => ReactNode } | null;
  };
  jump?: RefObject<((key: SubjectKey) => void) | null>;
}

const ductsFocus = (
  snapshot: DuctSnapshot | null,
  system: readonly string[],
  drawn: Iterable<number> = [],
  stubs: Iterable<number> = [],
) => {
  if (!snapshot) return null;
  const scope = scopeOf(snapshot, system);
  if (!scope) return null;
  return {
    walked: [...new Set([...scope.members, ...drawn])],
    near: [...stubs],
  };
};

export function DuctsPicture(props: DuctsPictureProps & DuctsPictureExtra) {
  const { snapshot } = props;
  if (!snapshot) {
    const read = props.pane.network;
    return "value" in read ? (
      <p className="p-3 text-ink-2">No snapshot</p>
    ) : (
      <ReadingAbsent reading={read} />
    );
  }
  return <Content {...props} snapshot={snapshot} />;
}

function Content({
  picture,
  snapshot,
  source,
  priced,
  analysis,
  pane,
  subject,
  work,
  issueScope,
  annotated,
  issues,
  groups,
  members,
  membership,
  rows,
  neighbours,
  scale,
  nameOf,
  identity,
  jump,
}: DuctsPictureProps & DuctsPictureExtra & { snapshot: DuctSnapshot }) {
  const openedSystems = namesOf(pane.system);
  const page = {
    layers: pane.pose.layers,
    encoding: pane.pose.encoding,
    system: openedSystems === "all" ? [] : openedSystems,
    active: activeName(pane.system, []),
    selected: pane.selected.join(","),
  };
  const select = pane.onSelect;
  const pickIssue = (issue: string) => {
    select(issueSubject(issue));
    pane.onQuery({ rulingSearch: emptyListSearch() });
  };
  const index = useMemo(() => indexOf(snapshot, priced), [snapshot, priced]);
  const door = useAdmittedSubject();
  const elements = useMemo(() => ductElements(snapshot), [snapshot]);
  const scope = useMemo(() => scopeOf(snapshot, page.system), [snapshot, page.system]);
  const labelOf = useMemo(() => labelOfNode(snapshot), [snapshot]);
  const scene = useMemo(
    () =>
      subject
        ? subjectScene(
            index,
            subject.ids,
            legsOf(snapshot, subject.ids, labelOf, subject.work ?? null),
          )
        : sceneOf(index, groups, () => true, members),
    [index, snapshot, subject, labelOf, groups, members],
  );
  const opened = useMemo(
    () => members ?? new Set([...snapshot.nodes, ...snapshot.segments].map((e) => e.id)),
    [snapshot, members],
  );
  const stubs = useMemo(() => stubIdsOf(neighbours, opened), [neighbours, opened]);
  const focus = useMemo(
    () =>
      ductsFocus(snapshot, page.system, members, stubs) ?? {
        walked: [],
        near: snapshot.nodes.filter((node) => node.kind === "equipment").map((node) => node.id),
      },
    [snapshot, page.system, members, stubs],
  );
  const on = layersOn(page.layers, DUCTS_LAYER_OPTIONS);
  const systemColours = on.includes("system-colours");
  const colours = coloursOf(work.doc);
  const routePaint = useMemo(
    () => paintOfDucts(snapshot, opened, stubs),
    [snapshot, opened, stubs],
  );
  const stubNames = useMemo(
    () => stubLabels(snapshot, neighbours, opened),
    [snapshot, neighbours, opened],
  );

  const meshCuts = useMemo(() => {
    const cuts = new Map<number, (typeof neighbours)[number]["cuts"]>();
    for (const id of stubs) {
      const branches = neighbours.filter((n) => n.stub.includes(id));
      if (branches.every((n) => n.cuts.some((cut) => cut.id === id)))
        cuts.set(
          id,
          branches.flatMap((n) => n.cuts.filter((cut) => cut.id === id)),
        );
    }
    return cuts;
  }, [neighbours, stubs]);
  const capture = useMemo(
    () => ({
      cuts: meshCuts,
    }),
    [meshCuts],
  );
  const lines = useMemo(() => linesOf(scene, elements), [scene, elements]);

  const sub = scene.subject ?? null;
  const nameOfId = useMemo(() => elementNamer(snapshot, sub), [snapshot, sub]);
  const byId = useMemo(() => snapshotById(snapshot), [snapshot]);

  const pointOf = (id: number): readonly number[] | null => {
    const node = byId.nodes.get(id);
    if (node) return node.point ?? null;
    const line = byId.segments.get(id)?.polyline;
    return line ? (line[Math.floor((line.length - 1) / 2)] ?? null) : null;
  };
  const { rulings, labels, cumulative } = useMarks({
    heal: analysis?.heal ?? null,
    snapshot,
    priced,
    scene,
    work,
    issueScope,
    annotated,
    pointOf,
  });

  const noRuns = useMemo<ReturnType<typeof noRunBranches>>(
    () =>
      priced && page.system.length
        ? noRunBranches(
            priced.snapshot,
            runsOf(priced.calcs),
            scopeOf(priced.snapshot, page.system)!,
            priced.flows,
          )
        : new Map(),
    [priced, page.system],
  );
  const heal3d: Layer3D[] = [];
  const reviewTargets = new Set<number>();
  const findings3d = useMemo(
    () =>
      findingLayers(
        findingShapes(
          snapshot,
          annotated,
          work.doc,
          scope?.members,
          analysis?.heal.groups.flatMap((group) => group.items) ?? [],
          analysis?.inference ?? { joints: [], taps: [], inline: [], findings: [] },
        ),
        issues,
      ),
    [snapshot, annotated, work.doc, scope, issues, analysis],
  );
  const damageOf = useMemo(() => {
    const damage = new WeakMap<SceneMeshes, Layer3D[]>();
    return (meshes: SceneMeshes | null) => {
      if (!meshes) return [];
      let layers = damage.get(meshes);
      if (!layers) damage.set(meshes, (layers = damageLayers(meshes, issues)));
      return layers;
    };
  }, [issues]);
  const noRuns3d = useMemo(() => noRunLayers(noRuns, snapshot, issues), [noRuns, snapshot, issues]);
  const kinds = colours;
  const colour = systemColours ? "firm" : "mono";
  const { paint, ports } = useEquipment(scene, routePaint, kinds, colour);
  const layers = useMemo<PictureLayer[]>(
    () => [
      { key: "no-run", toggle: "no-run", draw: () => noRuns3d },
      {
        key: "findings",
        toggle: "findings",
        draw: ({ meshes }) => [...findings3d, ...heal3d, ...damageOf(meshes)],
      },
      ports,
    ],
    [noRuns3d, findings3d, heal3d, damageOf, ports],
  );

  const firstId = subject?.ids[0] ?? scene.segments[0]?.segment.id ?? null;
  const systemName =
    (page.system.join(" + ") || null) ??
    (firstId == null
      ? null
      : (byId.segments.get(firstId)?.systemName ?? byId.nodes.get(firstId)?.systemName)) ??
    null;
  const active = page.active;
  const activeScope = priced && active ? systemScope(priced.snapshot, active) : null;
  const worst = priced && activeScope ? worstRun(priced.calcs, activeScope.terminals) : null;
  const fans = priced && activeScope ? fanFacts(priced, activeScope) : null;
  const solved = fans && {
    fans,
    fan: fans.length === 1 && fans[0]?.complete ? fans[0].esp : null,
    critical: worst?.terminal ?? null,
    criticalTel: worst?.tel ?? null,
  };
  const criticalName = solved?.critical != null ? nameOf(solved.critical) : null;
  const scopeTerminals = activeScope?.terminals ?? null;
  const terminals = scopeTerminals?.size ?? 0;
  const flowless = useMemo(
    () =>
      scopeTerminals
        ? issues
            .flatMap((i) => i.findings)
            .flatMap((f) => subjectsOf("flow:no-flow", f))
            .flatMap(
              ({ uniqueId }) => snapshot.nodes.find((n) => n.uniqueId === uniqueId)?.id ?? [],
            )
            .filter((t, k, all) => scopeTerminals.has(t) && all.indexOf(t) === k)
        : [],
    [issues, scopeTerminals, snapshot],
  );

  const pick = (id: number | null) => {
    select(id == null ? "" : (elements.keyOf(id) ?? ""));
  };
  const widen = useMemo(
    () =>
      sub
        ? (key: SubjectKey) => elements.keysOf(sub.legOf.get(elements.idOf(key))?.ids ?? [])
        : undefined,
    [sub, elements],
  );

  const ruling = (r: Ruling) => pickIssue(rulingIssue(r, issues));
  const schematic = (size: "main" | "inset", readout: ReactNode = null) => (
    <Schematic
      index={index}
      groups={groups}
      members={members}
      targets={reviewTargets}
      encoding={scale.encoding}
      onSelect={(id) => pick(id)}
      size={size}
      readout={readout}
    />
  );

  const ruled = rulings.find((r) => rulingIssue(r, issues) === issueOf(page.selected)) ?? null;
  const picked = (key: SubjectKey) => pickedOf(key, elements, membership, rows);
  const subjects = useContext(SubjectTextContext);
  const systemState = identity.system
    ? systemNoteCount(identity.system, identity.system.note)
    : { issues: [], total: 0 };
  const facts = (key: SubjectKey) => {
    const at = picked(key);
    return at.kind === "element" ? elementFacts(at.id) : <SubjectFacts at={at} ruled={ruled} />;
  };
  const elementFacts = (readId: number) => {
    const segFacts = scene.segments.find((f) => f.segment.id === readId);
    const nodeFacts = scene.nodes.find((f) => f.node.id === readId);
    const run = priced && scope ? runOf(priced, readId) : null;
    return (
      <>
        {run ? (
          <RunDetail
            run={run}
            designRate={priced?.effective.designFriction ?? DEFAULT_DESIGN_FRICTION_RATE}
            nameOf={nameOf}
          />
        ) : null}
        {noRuns.has(readId) ? (
          <p>
            No run: <Prose text={noRunParts(noRuns.get(readId)!, snapshot)} revit={[readId]} />
          </p>
        ) : null}
        {segFacts ? (
          <SegmentFactsView {...segFacts} />
        ) : nodeFacts ? (
          <NodeFactsView {...nodeFacts} />
        ) : (
          <p className="text-ink-2">element {nameOfId(readId) ?? readId} is not drawn here</p>
        )}
        <p data-pe-loss={readId}>
          Pe loss <span className="font-mono">{fmt(index.loss.get(readId), 4)}</span> in-wg · from
          fan <span className="font-mono">{fmtFt(cumulative.get(readId))}</span> eq ft
          {priced ? null : <span className="text-ink-2"> (unpriced: no ASHRAE tables read)</span>}
        </p>
        {sub?.legOf.get(readId) ? <p>on leg {sub.legOf.get(readId)!.name}</p> : null}
      </>
    );
  };
  const summary =
    identity.system == null ? (
      <span className="truncate" data-e-census="">
        <span className="font-mono">{identity.census.systems}</span> systems
        {identity.census.partial ? ` · ${identity.census.partial}` : null}
      </span>
    ) : (
      <span data-e-state="">
        {systemState.total ? (
          <>
            <SystemMark
              issues={systemState.issues}
              total={systemState.total}
              open={identity.open}
            />{" "}
          </>
        ) : null}
        {!solved ? (
          <span>not priced</span>
        ) : !solved.fans.length ? (
          <span className="text-ink-2" data-readout-missing="">
            Rule a fan to price this system
          </span>
        ) : solved.fan == null ? (
          <span data-tone={solved.fans.length > 1 ? undefined : "alarm"} data-readout-missing="">
            {solved.fans.length > 1
              ? "Shared network; read pressure per fan"
              : `no ESP: this ${solved.fans[0]?.role}`}
          </span>
        ) : flowless.length ? (
          <span className="text-ink-2" data-readout-missing="">
            no ESP: {flowless.length} of {terminals} grille
            {terminals === 1 ? "" : "s"} {flowless.length === 1 ? "has" : "have"} no design flow
          </span>
        ) : (
          <>
            {identity.breakdown ? (
              <BarPopover
                split={identity.breakdown.split}
                scale={identity.breakdown.scale}
                head={identity.breakdown.fans}
                className="inline-flex underline decoration-dotted decoration-(--line-2) underline-offset-2"
              >
                ESP <span className="font-mono">{fmt(solved.fan, 3)} in-wg</span>
              </BarPopover>
            ) : (
              <>
                ESP <span className="font-mono">{fmt(solved.fan, 3)} in-wg</span>
              </>
            )}
            {solved.critical != null ? (
              <>
                {" "}
                · TEL <span className="font-mono">{fmtFt(solved.criticalTel)} ft</span> to{" "}
                <button
                  type="button"
                  className="underline decoration-(--line-2) underline-offset-2"
                  onClick={() =>
                    subjects?.go ? subjects.go(solved.critical!) : pick(solved.critical!)
                  }
                >
                  {criticalName}
                </button>
              </>
            ) : null}
          </>
        )}
      </span>
    );
  const idle =
    identity.system == null ? (
      <span className="truncate">
        <span className="font-mono">{identity.census.priced}</span> priced ·{" "}
        <span className="font-mono">{identity.census.fix}</span> need a fix
      </span>
    ) : (
      <span className="truncate text-ink-2" data-e-identity="" {...hint(identity.system.sub)}>
        {identity.system.sub}
      </span>
    );
  const marksOn = new Set<string>(on);
  const overlay = (frame: PictureOverlayFrame) => (
    <DuctsOverlay
      frame={frame}
      scene={scene}
      layers={marksOn}
      encoding={scale.encoding}
      labels={[...stubNames, ...labels]}
      rulings={rulings}
      covered={[
        ...(marksOn.has("no-run") ? noRuns3d : []),
        ...(marksOn.has("findings") ? [...findings3d, ...heal3d, ...damageOf(frame.meshes)] : []),
      ]}
      issues={issues}
      pointOf={pointOf}
      issue={issueOf(page.selected)}
      onRuling={ruling}
    />
  );

  return picture({
    source,
    label: page.system.join(", "),
    jump,
    focus,
    members: membership,
    hoverGroups,
    widen,
    capture,
    lines,
    name: (key) => pickedName(picked(key), nameOf),
    paint,
    kinds,
    colour,
    layers,
    layerOptions: DUCTS_LAYER_OPTIONS,
    overlay,
    readout: {
      subject: systemName ?? undefined,
      summary: <>{summary}</>,
      idle,
      facts,
    },
    flat: { ...DUCTS_FLAT, render: schematic },
    goTo: (jumpTo) => (
      <GoToSubject
        snapshot={snapshot}
        here={scope?.members ?? new Set()}
        opens={(system) => !page.system.includes(system)}
        nameOf={nameOf}
        onGo={({ system, id }) => {
          const key = id == null ? null : elements.keyOf(id);
          if (id == null) door?.add([systemCode(system)]);
          else if (key) jumpTo(key);
        }}
      />
    ),
    furniture: {
      title: "Systems",
      actions: (
        <EncodingPicker
          value={scale.encoding.key}
          onPick={(key) => pane.onPose({ encoding: key })}
        />
      ),
      legend: (
        <ScaleLegend
          encoding={scale.encoding}
          counts={scale.counts}
          nameOf={scale.nameOf}
          onSelect={(id) => (subjects?.go ? subjects.go(id) : pick(id))}
        />
      ),
    },
    onIssuePick: (target) => pickIssue(target.key),
  });
}
