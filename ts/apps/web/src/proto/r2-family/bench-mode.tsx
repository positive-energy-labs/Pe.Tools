/**
 * Mode 1: Bench (Fable B + Neon D fusion).
 * - Left: Parts Outline (Connectors, Toggles, Geometry, Clearances) with live damage counts.
 * - Center: Drafting-grade CAD orthographic Plan + Supply Face (clicking any physical part slices
 *   the right pane!), interactive toggles / CAP Discharge 1–6 selector, type strip, & live `CAUSAL TRACE`.
 * - Right: Switchable `Causal Params` (`@pe/ui/grid` sliced to selected part) | `Gut Check` (live
 *   no-Revit findings) | `JSON` (`@pe/ui/editor` `JsonEditor` sliced or full spec).
 * - Bottom: 5-station Foundry rail (`1 CAPTURE → 2 CHECK → 3 PLAN → 4 BUILD → 5 VERIFY`) with
 *   honest basis/stale indicators.
 */
import { useMemo, useState, type ReactNode } from "react";
import { JsonEditor, type Problem } from "@pe/ui/editor";
import { Grid, type GridColumn, type GridRefusal } from "@pe/ui/grid";
import { List, Scroll, useCollection, type Node } from "@pe/ui/list";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Button, Chip, Empty, Switch, Switcher } from "@pe/ui/write";
import { CadDrawing } from "./cad-drawing";
import { ProvMark, acceptParamEdit } from "./marks";
import {
  CAP_DISCHARGE_OPTIONS,
  cellKey,
  connectorName,
  evaluate,
  isCapSpec,
  isHcbSpec,
  paramRef,
  type Finding,
} from "./model";
import { useStudio, type SlicePart } from "./store";

type RightTab = "causal" | "gutcheck" | "json";

interface OutlinePart {
  readonly label: string;
  readonly sub?: string;
  readonly sliceId: string;
  readonly notes?: number;
  readonly blocking?: boolean;
}

const CONNECTOR_SCHEMA = JSON.stringify({
  type: "object",
  required: ["domain", "systemType", "on"],
  additionalProperties: false,
  properties: {
    domain: { enum: ["Duct", "Pipe", "Electrical"] },
    systemType: {
      enum: [
        "SupplyAir",
        "ReturnAir",
        "ExhaustAir",
        "OtherAir",
        "Sanitary",
        "SupplyHydronic",
        "ReturnHydronic",
        "PowerBalanced",
        "PowerUnBalanced",
      ],
    },
    on: { type: "string" },
    at: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
    shape: { enum: ["Rectangular", "Round", "Oval"] },
    width: { type: "string" },
    height: { type: "string" },
    diameter: { type: "string" },
    flowDirection: { enum: ["In", "Out", "Bidirectional"] },
    flowConfiguration: { enum: ["Preset", "Calculated", "System"] },
    lossMethod: { enum: ["NotDefined", "SpecificLoss", "Coefficient"] },
    stub: { type: "string" },
    associate: { type: "object", additionalProperties: { type: "string" } },
  },
});

export function BenchMode() {
  const s = useStudio();
  const { spec, activeSlice } = s;
  const [view, setView] = useState<"both" | "plan" | "front">("both");
  const [rightTab, setRightTab] = useState<RightTab>("causal");
  const [gridRefusal, setGridRefusal] = useState<GridRefusal | null>(null);
  const [jsonScope, setJsonScope] = useState<"part" | "full">("part");

  const yesNoToggles = useMemo(
    () => Object.entries(spec.parameters).filter(([, d]) => d.dataType === "YesNo" && !d.formula),
    [spec.parameters],
  );
  const hasCapDischarge = isCapSpec(spec) && "Discharge" in spec.parameters;

  const outlineNodes = useMemo<Node<OutlinePart>[]>(() => {
    const notesOf = (kind: string, id: string) =>
      s.findings.filter((f) => f.subject.kind === kind && f.subject.id === id);
    const meta = (list: readonly Finding[]) => ({
      notes: list.length,
      blocking: list.some((x) => x.blocking),
    });

    const connectorChildren: Node<OutlinePart>[] = Object.entries(spec.connectors).map(
      ([id, c]) => {
        const targetSlice = s.slices.some((sl) => sl.id === id)
          ? id
          : id.includes("outsideair")
            ? "mixing-box"
            : id.includes("chw") || id.includes("hw") || id.includes("drain")
              ? (s.slices.find((sl) => sl.id.includes("drain"))?.id ?? "all")
              : "all";
        return {
          key: `conn:${id}`,
          item: {
            label: connectorName(id, c),
            sub: `${c.domain.toLowerCase()} · ${c.flowDirection?.toLowerCase() ?? "load"}`,
            sliceId: targetSlice,
            ...meta(notesOf("connector", id)),
          },
        };
      },
    );

    const toggleChildren: Node<OutlinePart>[] = [
      ...yesNoToggles.map(([id]) => ({
        key: `toggle:${id}`,
        item: {
          label: id,
          sub: s.instance[id] ? "Yes" : "No",
          sliceId: id.includes("Mixing Box") ? "mixing-box" : "all",
        },
      })),
      ...(hasCapDischarge
        ? [
            {
              key: "toggle:Discharge",
              item: {
                label: "Discharge (K–P)",
                sub: `#${s.discharge} · ${CAP_DISCHARGE_OPTIONS.find((d) => d.code === s.discharge)?.letter ?? "M"}`,
                sliceId: "duct-supplyair",
              },
            },
          ]
        : []),
    ];

    const formChildren: Node<OutlinePart>[] = Object.entries(spec.forms).map(([id, f]) => ({
      key: `form:${id}`,
      item: {
        label: id.replaceAll("-", " "),
        sub: paramRef(f.visible) ? "optional" : f.kind.toLowerCase(),
        sliceId: id.includes("mixing")
          ? "mixing-box"
          : id.includes("supply")
            ? "duct-supplyair"
            : id.includes("control")
              ? "electrical-powerbalanced"
              : "cabinet",
      },
    }));

    const clearanceChildren: Node<OutlinePart>[] = Object.entries(spec.nested).map(([id, n]) => ({
      key: `nested:${id}`,
      item: {
        label: id.replaceAll("-", " "),
        sub: n.host || "nested",
        sliceId: "clearances",
      },
    }));

    const groups: Node<OutlinePart>[] = [];
    if (connectorChildren.length) {
      groups.push({
        key: "grp:connectors",
        item: { label: `Connectors (${connectorChildren.length})`, sliceId: "all" },
        children: connectorChildren,
      });
    }
    if (toggleChildren.length) {
      groups.push({
        key: "grp:toggles",
        item: { label: `Toggles (${toggleChildren.length})`, sliceId: "all" },
        children: toggleChildren,
      });
    }
    if (formChildren.length) {
      groups.push({
        key: "grp:geometry",
        item: { label: `Geometry (${formChildren.length})`, sliceId: "cabinet" },
        children: formChildren,
      });
    }
    if (clearanceChildren.length) {
      groups.push({
        key: "grp:clearances",
        item: { label: `Clearances (${clearanceChildren.length})`, sliceId: "clearances" },
        children: clearanceChildren,
      });
    }
    if (!groups.length) {
      groups.push({
        key: "grp:whole",
        item: { label: "Captured Family", sliceId: "all" },
        children: [
          {
            key: "whole:unit",
            item: {
              label: spec.family.name,
              sub: `${Object.keys(spec.parameters).length} params`,
              sliceId: "all",
            },
          },
        ],
      });
    }
    return groups;
  }, [hasCapDischarge, s.discharge, s.findings, s.instance, s.slices, spec, yesNoToggles]);

  const outlineSliceByKey = useMemo(() => {
    const map = new Map<string, string>();
    const walk = (list: readonly Node<OutlinePart>[]) => {
      for (const n of list) {
        map.set(n.key, n.item.sliceId);
        if (n.children) walk(n.children);
      }
    };
    walk(outlineNodes);
    return map;
  }, [outlineNodes]);

  const outlineCollection = useCollection<OutlinePart>({
    nodes: outlineNodes,
    text: (p) => `${p.label} ${p.sub ?? ""}`,
    selection: "one",
    marks: (p) => ({ damage: p.blocking ? "blocking finding" : null }),
    onPick: (key) => {
      const targetSlice = outlineSliceByKey.get(key);
      if (targetSlice) s.setActiveSliceId(targetSlice);
      s.setVerifyOpen(false);
    },
  });

  // Causal slice rows for right-hand Grid
  const slicedParams = useMemo(() => {
    const allowed = new Set(activeSlice.relatedParams);
    const list = Object.keys(spec.parameters).filter((name) => allowed.has(name));
    return list.length ? list : Object.keys(spec.parameters).slice(0, 24);
  }, [activeSlice.relatedParams, spec.parameters]);

  const siblingTypes = useMemo(
    () => [s.activeType, ...s.types.filter((t) => t !== s.activeType).slice(0, 2)],
    [s.activeType, s.types],
  );

  const causalCols = useMemo<readonly GridColumn<string>[]>(
    () => [
      {
        key: "__param",
        label: `Param (${slicedParams.length})`,
        width: 196,
        pinned: true,
        editable: false,
      },
      { key: "__prov", label: "Source", width: 84, pinned: true, editable: false },
      ...siblingTypes.map((t, idx) => ({
        key: t,
        label: idx === 0 ? `${t} ★` : t,
        width: 98,
        kind: "number" as const,
        editable: true,
      })),
    ],
    [siblingTypes, slicedParams.length],
  );

  const blockingCount = s.findings.filter((f) => f.blocking).length;
  const oaDangling = isHcbSpec(spec) && !evaluate(s.env(), "Mixing Box");

  const activeParamName =
    s.selectedParam && s.selectedParam in spec.parameters
      ? s.selectedParam
      : (slicedParams[0] ?? null);
  const activeParamDef = activeParamName ? spec.parameters[activeParamName] : undefined;
  const activeParamUses = activeParamName ? (s.uses.get(activeParamName) ?? []) : [];

  const draw = (v: "plan" | "front") => (
    <CadDrawing
      env={s.env()}
      view={v}
      activeSliceId={activeSlice.id}
      selParam={s.selectedParam}
      selConnector={s.selectedConnector}
      evidence={(p) => s.evidence(p)}
      text={(p) => s.text(p)}
      isLive={s.isUsingLiveSpec}
      onPartSelect={(sliceId) => {
        s.setActiveSliceId(sliceId);
        s.setVerifyOpen(false);
      }}
      onParam={(param) => {
        s.setSelectedParam(param);
        const ownerSlice = s.slices.find(
          (sl) => sl.id !== "all" && sl.relatedParams.includes(param),
        );
        if (ownerSlice) s.setActiveSliceId(ownerSlice.id);
        setRightTab("causal");
        s.setVerifyOpen(false);
      }}
      onConnector={(id) => {
        s.setSelectedConnector(id);
        const ownerSlice = s.slices.find((sl) => sl.id === id);
        if (ownerSlice) s.setActiveSliceId(ownerSlice.id);
        s.setVerifyOpen(false);
      }}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-gutter p-gutter">
      <Split
        id="r2f-bench-left"
        axis="row"
        sized={{ side: "start", px: 238, max: 340 }}
        startSide={{ fold: "Parts", floor: 190 }}
        start={
          <Pane
            id="r2f-parts-outline"
            title="Parts Outline"
            body="flush"
            scroll="clip"
            actions={
              <span className="font-mono text-small text-ink-2">
                {Object.keys(spec.connectors).length}c · {Object.keys(spec.forms).length}f
              </span>
            }
          >
            <Scroll className="h-full">
              <List
                of={outlineCollection}
                label="Family parts outline"
                search
                row={(p) => ({
                  title: p.label,
                  meta: p.sub,
                  trail: p.notes ? (
                    <Chip tone={p.blocking ? "alarm" : "caution"}>{p.notes}</Chip>
                  ) : undefined,
                  failed: p.blocking,
                })}
              />
            </Scroll>
          </Pane>
        }
        end={
          <Split
            id="r2f-bench-right"
            axis="row"
            sized={{ side: "end", px: 470, max: 680 }}
            endSide={{ fold: "Inspector", floor: 330 }}
            start={
              <Pane
                id="r2f-cad-canvas"
                title={`CAD Bench · ${spec.family.name}`}
                body="flush"
                scroll="clip"
                actions={
                  <Switcher
                    label="CAD views"
                    value={view}
                    onChange={(v) => setView(v as "both" | "plan" | "front")}
                    options={[
                      { value: "both", label: "both" },
                      { value: "plan", label: "plan" },
                      { value: "front", label: isCapSpec(spec) ? "side" : "face" },
                    ]}
                  />
                }
              >
                {/* Type selector strip + CAP Discharge 1–6 selector */}
                <div
                  data-scroll
                  className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-line px-gutter py-1"
                >
                  <div className="flex items-center gap-1 overflow-x-auto">
                    <span className="caps mr-1 text-small text-ink-2">Type</span>
                    {s.types.slice(0, 14).map((t) => (
                      <Button
                        key={t}
                        kind="quiet"
                        label={t}
                        pressed={t === s.activeType}
                        onPress={() => s.setActiveType(t)}
                      />
                    ))}
                    {s.types.length > 14 && (
                      <span className="font-mono text-small text-ink-2">
                        +{s.types.length - 14} in Matrix
                      </span>
                    )}
                  </div>
                  {yesNoToggles.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      {yesNoToggles.map(([id]) => (
                        <Switch
                          key={id}
                          label={id}
                          checked={!!s.instance[id]}
                          act={(next) => s.setInstance(id, next)}
                        />
                      ))}
                    </div>
                  )}
                  {hasCapDischarge && (
                    <div className="flex items-center gap-1">
                      <span className="caps text-small text-ink-2">Discharge</span>
                      {CAP_DISCHARGE_OPTIONS.map((opt) => (
                        <button
                          key={opt.code}
                          type="button"
                          aria-pressed={s.discharge === opt.code}
                          title={`${opt.code} (${opt.letter}): ${opt.note}`}
                          onClick={() => {
                            s.setDischarge(opt.code);
                            s.setActiveSliceId("duct-supplyair");
                          }}
                          className="r2f-pill-btn font-mono"
                        >
                          {opt.code}:{opt.letter}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Physical component causal slice strip */}
                <div
                  data-ground="recess"
                  className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-gutter py-1"
                >
                  <span className="caps mr-1 text-small text-ink-2">Slice</span>
                  {s.slices.map((sl) => (
                    <button
                      key={sl.id}
                      type="button"
                      aria-pressed={activeSlice.id === sl.id}
                      onClick={() => {
                        s.setActiveSliceId(sl.id);
                        s.setVerifyOpen(false);
                      }}
                      className="r2f-pill-btn"
                    >
                      {sl.shortLabel}
                    </button>
                  ))}
                </div>

                {/* Drafting-grade orthographic CAD canvas */}
                <div className="flex min-h-0 flex-1 flex-col">
                  {view !== "front" && draw("plan")}
                  {view === "both" && <hr className="border-line" />}
                  {view !== "plan" && draw("front")}
                </div>

                {/* Live Causal Trace readout bar (Neon D) */}
                <div
                  data-ground="artifact"
                  data-damage={oaDangling && activeSlice.id === "mixing-box" ? "" : undefined}
                  className="flex shrink-0 items-center gap-2 border-t border-line px-gutter py-1 font-mono text-small"
                >
                  <span className="caps shrink-0 text-ink-2">Causal Trace</span>
                  <span className="min-w-0 flex-1 truncate">{activeSlice.trace}</span>
                  {oaDangling && (
                    <Chip tone="alarm" hint="Toggle Mixing Box = Yes or inspect OA connectors">
                      2 OA dangling
                    </Chip>
                  )}
                </div>
              </Pane>
            }
            end={
              <Pane
                id="r2f-bench-inspector"
                title={s.verifyOpen ? "Verify Receipt (Look + Load Test)" : activeSlice.label}
                body={rightTab === "causal" && !s.verifyOpen ? "flush" : "inset"}
                scroll={rightTab === "causal" && !s.verifyOpen ? "clip" : "auto"}
                actions={
                  s.verifyOpen ? (
                    <Button
                      kind="quiet"
                      label="Back to Bench"
                      onPress={() => s.setVerifyOpen(false)}
                    />
                  ) : (
                    <Switcher
                      label="Bench inspector tab"
                      value={rightTab}
                      onChange={(v) => setRightTab(v as RightTab)}
                      options={[
                        { value: "causal", label: `Causal Params (${slicedParams.length})` },
                        {
                          value: "gutcheck",
                          label: `Gut Check${s.findings.length ? ` (${s.findings.length})` : ""}`,
                        },
                        { value: "json", label: "JSON" },
                      ]}
                    />
                  )
                }
              >
                {s.verifyOpen ? (
                  <VerifyReceipt />
                ) : rightTab === "causal" ? (
                  <div className="flex min-h-0 flex-1 flex-col">
                    <div className="min-h-0 flex-1">
                      <Grid
                        columns={causalCols}
                        rows={slicedParams}
                        getRowId={(r) => r}
                        refusal={gridRefusal}
                        height="100%"
                        ariaLabel={`${activeSlice.label} causal parameters`}
                        onActiveCellChange={(cell) => {
                          if (cell) s.setSelectedParam(cell.row);
                        }}
                        onCommit={(edits) => {
                          setGridRefusal(null);
                          for (const edit of edits) {
                            const def = spec.parameters[edit.rowId];
                            const res = acceptParamEdit(edit.rowId, def, edit.value);
                            if ("refusal" in res) {
                              setGridRefusal({
                                id: Date.now(),
                                rowId: edit.rowId,
                                columnKey: edit.columnKey,
                                text: edit.value,
                                reason: res.refusal,
                              });
                              return;
                            }
                            s.stage(edit.columnKey, edit.rowId, res.value, "human");
                          }
                        }}
                        getCell={(param, col) => {
                          const def = spec.parameters[param];
                          const paramUses = s.uses.get(param) ?? [];
                          const connUses = paramUses.filter((u) => u.kind === "connector");
                          if (col.key === "__param") {
                            return {
                              value: param,
                              editable: false,
                              hint: def?.formula ?? def?.tooltip,
                              trail: (
                                <span className="inline-flex items-center gap-0.5">
                                  {def?.formula && <Chip>fx</Chip>}
                                  {def?.isInstance && <Chip>inst</Chip>}
                                  {connUses.length > 0 && (
                                    <Chip
                                      tone="pea"
                                      hint={`Wired to ${connUses.map((u) => u.id).join(", ")}`}
                                    >
                                      ⚡{connUses.length}
                                    </Chip>
                                  )}
                                </span>
                              ),
                            };
                          }
                          if (col.key === "__prov") {
                            const ev = s.evidence(param, s.activeType);
                            return {
                              value: "",
                              editable: false,
                              trail: (
                                <ProvMark
                                  e={ev}
                                  onClick={
                                    ev.page
                                      ? () =>
                                          s.jumpToProof({
                                            page: ev.page,
                                            tableId: ev.table,
                                            letter: ev.letter,
                                            param,
                                          })
                                      : undefined
                                  }
                                />
                              ),
                            };
                          }
                          const stagedEdit = s.staged.get(cellKey(col.key, param));
                          return {
                            value: s.text(param, col.key),
                            stagedBy: stagedEdit?.by,
                            editable: !def?.formula,
                            hint: def?.formula ? `Computed: ${def.formula}` : def?.tooltip,
                          };
                        }}
                      />
                    </div>
                    {activeParamName && activeParamDef && (
                      <div
                        data-ground="recess"
                        className="shrink-0 border-t border-line px-gutter py-1.5 text-small"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono font-strong">{activeParamName}</span>
                          <span className="shrink-0 font-mono text-ink-2">
                            {activeParamUses.length
                              ? `→ ${activeParamUses
                                  .map((u) => `${u.kind}:${u.id}`)
                                  .slice(0, 2)
                                  .join(", ")}`
                              : s.evidence(activeParamName).basis}
                          </span>
                        </div>
                        {activeParamDef.formula && (
                          <div className="truncate font-mono text-ink-2">
                            fx = {activeParamDef.formula}
                          </div>
                        )}
                        {activeParamDef.tooltip && (
                          <div className="truncate text-ink-2">{activeParamDef.tooltip}</div>
                        )}
                      </div>
                    )}
                  </div>
                ) : rightTab === "gutcheck" ? (
                  <GutCheckPanel onSelectSlice={() => setRightTab("causal")} />
                ) : (
                  <SliceJsonPanel
                    scope={jsonScope}
                    onScopeChange={setJsonScope}
                    slicePart={activeSlice.jsonPart}
                    sliceId={activeSlice.jsonId}
                  />
                )}
              </Pane>
            }
          />
        }
      />

      {/* Bottom 5-station Foundry rail (Fable B) */}
      <FoundryStations
        blockingCount={blockingCount}
        onOpenGutCheck={() => setRightTab("gutcheck")}
      />
    </div>
  );
}

function GutCheckPanel({ onSelectSlice }: { readonly onSelectSlice: () => void }) {
  const s = useStudio();
  const sorted = useMemo(
    () => s.findings.toSorted((a, b) => Number(b.blocking) - Number(a.blocking)),
    [s.findings],
  );
  if (!sorted.length) {
    return (
      <Empty story="scope" exit="Edit values or switch families to re-run zero-Revit checks.">
        Zero Gut Check findings on {s.spec.family.name}.
      </Empty>
    );
  }
  return (
    <div className="grid gap-gutter">
      <Section
        label="Zero-Revit Formula & Toggle Checks"
        aside={
          <span className="font-mono text-small">
            {sorted.filter((x) => x.blocking).length} blocking ·{" "}
            {sorted.filter((x) => !x.blocking).length} notes
          </span>
        }
      >
        <ul className="grid">
          {sorted.map((x) => (
            <li
              key={x.id}
              data-damage={x.blocking || undefined}
              className="flex min-h-row items-center gap-2 border-b border-line px-1 py-1"
            >
              <span className="min-w-0 flex-1" data-tone={x.blocking ? "alarm" : undefined}>
                <span className="font-mono font-strong">
                  {x.subject.kind === "connector"
                    ? connectorName(x.subject.id, s.spec.connectors[x.subject.id])
                    : x.subject.id}
                </span>{" "}
                {x.text}
              </span>
              {x.subject.kind === "connector" && (
                <Button
                  kind="quiet"
                  label="slice"
                  onPress={() => {
                    s.setActiveSliceId(
                      s.slices.some((sl) => sl.id === x.subject.id)
                        ? x.subject.id
                        : x.subject.id.includes("outsideair")
                          ? "mixing-box"
                          : "all",
                    );
                    onSelectSlice();
                  }}
                />
              )}
              {x.subject.kind === "type" && (
                <Button
                  kind="quiet"
                  label="show"
                  onPress={() => {
                    s.setActiveType(x.subject.id);
                    onSelectSlice();
                  }}
                />
              )}
              {x.subject.kind === "param" && (
                <Button kind="quiet" label="matrix" onPress={() => s.jumpToMatrix(x.subject.id)} />
              )}
            </li>
          ))}
        </ul>
      </Section>
      <p className="text-small text-ink-2">
        Computed client-side on every edit from formulas, connectors, toggles, and type sparsity.
      </p>
    </div>
  );
}

function SliceJsonPanel({
  scope,
  onScopeChange,
  slicePart,
  sliceId,
}: {
  readonly scope: "part" | "full";
  readonly onScopeChange: (s: "part" | "full") => void;
  readonly slicePart?: "connectors" | "forms" | "nested" | "parameters";
  readonly sliceId?: string;
}) {
  const s = useStudio();
  const canSlice =
    slicePart &&
    slicePart !== "parameters" &&
    sliceId &&
    s.spec[slicePart]?.[sliceId] !== undefined;
  const effectiveScope = canSlice ? scope : "full";
  const targetObj = effectiveScope === "part" && canSlice ? s.spec[slicePart][sliceId] : s.spec;

  const editorKey = `${s.specKey}:${effectiveScope}:${slicePart ?? ""}:${sliceId ?? ""}`;
  return (
    <SliceJsonInner
      key={editorKey}
      title={
        effectiveScope === "part" && sliceId ? `${slicePart}.${sliceId}` : "family.json (full)"
      }
      initialValue={JSON.stringify(targetObj, null, 2)}
      schema={
        effectiveScope === "part" && slicePart === "connectors" ? CONNECTOR_SCHEMA : undefined
      }
      canSlice={Boolean(canSlice)}
      scope={effectiveScope}
      onScopeChange={onScopeChange}
      onValidJson={(parsed) => {
        if (effectiveScope === "part" && canSlice && slicePart && sliceId) {
          s.setSliceJson(slicePart as SlicePart, sliceId, parsed);
        }
      }}
    />
  );
}

function SliceJsonInner({
  title,
  initialValue,
  schema,
  canSlice,
  scope,
  onScopeChange,
  onValidJson,
}: {
  readonly title: string;
  readonly initialValue: string;
  readonly schema?: string;
  readonly canSlice: boolean;
  readonly scope: "part" | "full";
  readonly onScopeChange: (s: "part" | "full") => void;
  readonly onValidJson: (parsed: unknown) => void;
}) {
  const [text, setText] = useState(initialValue);
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const [badJson, setBadJson] = useState(false);

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-small font-strong">{title}</span>
        <div className="flex items-center gap-2">
          <span className="font-mono text-small text-ink-2">
            {badJson
              ? "invalid JSON"
              : problems.length
                ? `${problems.length} schema issue`
                : "valid"}
          </span>
          {canSlice && (
            <Switcher
              label="JSON scope"
              value={scope}
              onChange={(v) => onScopeChange(v as "part" | "full")}
              options={[
                { value: "part", label: "Part slice" },
                { value: "full", label: "Full spec" },
              ]}
            />
          )}
        </div>
      </div>
      <div data-ground="artifact" className="border border-line p-1">
        <JsonEditor
          aria-label={`${title} JSON editor`}
          className="max-h-[420px] min-h-48 overflow-auto"
          value={text}
          schema={schema}
          onProblems={setProblems}
          onChange={(next) => {
            setText(next);
            try {
              const parsed = JSON.parse(next);
              setBadJson(false);
              onValidJson(parsed);
            } catch {
              setBadJson(true);
            }
          }}
        />
      </div>
      {problems.map((p) => (
        <p key={`${p.path}:${p.message}`} className="font-mono text-small">
          <span data-tone="alarm">{p.path || "/"}</span> {p.message}
        </p>
      ))}
    </div>
  );
}

function FoundryStations({
  blockingCount,
  onOpenGutCheck,
}: {
  readonly blockingCount: number;
  readonly onOpenGutCheck: () => void;
}) {
  const s = useStudio();
  const changes = s.staged.size + s.sliceEditCount;
  const planFresh = s.runs.plan?.rev === s.rev;
  const buildFresh = s.runs.build?.rev === s.rev;

  const statusOf = (id: "plan" | "build" | "verify") => {
    const r = s.runs[id];
    if (!r) return <span className="text-ink-2">not run</span>;
    if (r.rev !== s.rev) return <span data-tone="caution">stale · ran on {r.rev}</span>;
    return <span data-tone={r.tone}>{r.text}</span>;
  };

  const stations: [string, ReactNode, ReactNode][] = [
    [
      "CAPTURE",
      <span key="s" className="font-mono">
        {s.isUsingLiveSpec
          ? `${s.rev} · live Revit`
          : `${s.fixtureId === "hcb" ? "8f2c1d0" : "41be907"} · fixture`}
      </span>,
      s.sourceMode === "live" && s.live.connected ? (
        <Button
          key="b"
          kind="quiet"
          label="Re-capture"
          busy={s.live.captureLoading}
          onPress={() => void s.live.captureSelected()}
        />
      ) : (
        <span key="b" className="text-small text-ink-2">
          firm sample spec
        </span>
      ),
    ],
    [
      "CHECK",
      <span key="s" data-tone={blockingCount ? "alarm" : "done"}>
        {blockingCount} blocking · {s.findings.length - blockingCount} notes
      </span>,
      <Button key="b" kind="quiet" label="Show Gut Check" onPress={onOpenGutCheck} />,
    ],
    [
      "PLAN",
      statusOf("plan"),
      <Button
        key="b"
        label={`Plan ${changes} ${changes === 1 ? "change" : "changes"}`}
        busy={s.busyStation === "plan"}
        onPress={() => void s.runStation("plan")}
      />,
    ],
    [
      "BUILD",
      statusOf("build"),
      <Button
        key="b"
        label="Build .rfa"
        busy={s.busyStation === "build"}
        refusal={planFresh ? null : "Plan first: build requires a fresh plan basis"}
        onPress={() => void s.runStation("build")}
      />,
    ],
    [
      "VERIFY",
      statusOf("verify"),
      <Button
        key="b"
        label="Look + load test"
        busy={s.busyStation === "verify"}
        refusal={buildFresh ? null : "Build first: verify inspects the built .rfa"}
        onPress={() => void s.runStation("verify")}
      />,
    ],
  ];

  return (
    <section
      data-ground="page"
      aria-label="5-station Foundry loop"
      className="r2f-loop grid shrink-0 grid-cols-5"
    >
      {stations.map(([label, status, action], i) => (
        <div
          key={label}
          className="r2f-station flex min-w-0 flex-col gap-0.5 border-line px-gutter py-1"
        >
          <p className="flex items-baseline gap-1.5">
            <span className="font-mono text-small text-ink-2">{i + 1}</span>
            <span className="caps text-small">{label}</span>
          </p>
          <p className="truncate font-mono text-small">{status}</p>
          <div className="flex items-center">{action}</div>
        </div>
      ))}
    </section>
  );
}

function VerifyReceipt() {
  const s = useStudio();
  const warnings = s.findings.filter((x) => x.id.startsWith("dangle") || x.blocking);
  const views = [
    ["plan", false],
    ["front", false],
    ["plan", true],
    ["front", true],
  ] as const;

  return (
    <div className="grid gap-gutter">
      <Section
        label="Look (Toggle Sweep)"
        aside={
          <Chip dashed hint="family.look renders in Revit; these are spec-drawn stand-in views">
            stand-in views
          </Chip>
        }
      >
        <div className="grid grid-cols-2 gap-1.5">
          {views.map(([v, mixing]) => (
            <figure
              key={`${v}-${String(mixing)}`}
              data-ground="artifact"
              className="flex h-36 flex-col border border-line"
            >
              <CadDrawing
                env={{ ...s.env(), instance: { ...s.instance, "Mixing Box": mixing } }}
                view={v}
                evidence={(p) => s.evidence(p)}
                text={(p) => s.text(p)}
                caption={mixing ? "Mixing Box = Yes" : "Mixing Box = No"}
                isLive={s.isUsingLiveSpec}
              />
            </figure>
          ))}
        </div>
      </Section>
      <Section
        label="Load Test Warnings"
        aside={
          <Chip dashed hint="derived from spec findings, not a live Revit loadTest">
            stand-in warnings
          </Chip>
        }
      >
        {warnings.length ? (
          <ul className="grid gap-1">
            {warnings.map((w) => (
              <li
                key={w.id}
                data-damage={w.blocking || undefined}
                data-tone={w.blocking ? "alarm" : "caution"}
                className="border-b border-line px-1 py-0.5 text-small"
              >
                <span className="font-mono font-strong">{w.subject.id}</span> · {w.text}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-small text-ink-2">No load test warnings detected.</p>
        )}
      </Section>
    </div>
  );
}
