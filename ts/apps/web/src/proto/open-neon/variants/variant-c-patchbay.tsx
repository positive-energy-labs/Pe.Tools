import { useMemo, useState } from "react";
import { Code } from "@pe/ui/editor";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Chip, Input, Switcher } from "@pe/ui/write";
import { CloudBrowser, LocalPathForm } from "../components/cloud-browser.tsx";
import { DialogPeekPanel } from "../components/dialog-peek.tsx";
import {
  CloseDocPopover,
  HoldingsSummary,
  PeaAcquisitionCard,
  SaveSyncPopover,
  StopResetPopover,
} from "../components/doc-actions.tsx";
import { LiveOutcomeBanner, PreflightDiagnostics } from "../components/preflight.tsx";
import { ReceiptDrawerButton } from "../components/receipt-tape.tsx";
import type { CatalogDocument, LaunchOptions, RevitYear } from "../fixtures/types.ts";
import {
  defaultLaunchOptionsForCatalog,
  evaluateLaunchPreflight,
  findOpenMatch,
  type OpenNeonWorld,
} from "../state.ts";

type SourceFilter = "recent" | "cloud" | "template" | "local";
type VirtualJackId = "boot-2024" | "boot-2025" | "boot-2026" | "boot-pea-2025";

const VIRTUAL_JACKS: readonly {
  id: VirtualJackId;
  label: string;
  year: RevitYear;
  owner: "you" | "pea";
  sub: string;
}[] = [
  {
    id: "boot-2024",
    label: "+ Boot Revit 2024",
    year: 2024,
    owner: "you",
    sub: "foreground · standard",
  },
  {
    id: "boot-2025",
    label: "+ Boot Revit 2025",
    year: 2025,
    owner: "you",
    sub: "foreground · standard",
  },
  {
    id: "boot-2026",
    label: "+ Boot Revit 2026",
    year: 2026,
    owner: "you",
    sub: "foreground · private add-ins",
  },
  {
    id: "boot-pea-2025",
    label: "+ Boot Pea 2025 (BG)",
    year: 2025,
    owner: "pea",
    sub: "headless · isolated copy",
  },
];

type RightInspect =
  | { kind: "patch" }
  | { kind: "session"; sessionId: string }
  | { kind: "open"; sessionId: string; openId: string };

const ROW_H = 44;

export function VariantCPatchBay(p: { world: OpenNeonWorld }) {
  const { world } = p;
  const { state } = world;

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("recent");
  const [selectedDoc, setSelectedDoc] = useState<CatalogDocument>(state.catalog[2]!); // Lab_HVAC_R24.rvt
  const [launchOpts, setLaunchOpts] = useState<LaunchOptions>(() => {
    // Seed with a dramatic live cross-year patch: 2024 file routed to Revit 2026!
    const base = defaultLaunchOptionsForCatalog(state.catalog[2]!, state.sessions);
    return {
      ...base,
      targetMode: "start-new",
      startYear: 2026,
      startAllAddins: false,
    };
  });
  const [selectedVirtualJack, setSelectedVirtualJack] = useState<VirtualJackId | null>("boot-2026");
  const [inspect, setInspect] = useState<RightInspect>({ kind: "patch" });

  const visibleSources = useMemo(() => {
    if (sourceFilter === "recent") return state.catalog.filter((c) => c.kind === "recent");
    if (sourceFilter === "template") return state.catalog.filter((c) => c.kind === "template");
    if (sourceFilter === "cloud") return state.catalog.filter((c) => c.isCloud);
    return state.catalog.filter((c) => c.kind === "recent");
  }, [state.catalog, sourceFilter]);

  const patchOpts = (patch: Partial<LaunchOptions>) =>
    setLaunchOpts((prev) => ({ ...prev, ...patch }));

  const selectSourceJack = (doc: CatalogDocument) => {
    setSelectedDoc(doc);
    const openMatch = findOpenMatch(state.sessions, doc);
    if (openMatch) {
      setSelectedVirtualJack(null);
      setLaunchOpts({
        ...defaultLaunchOptionsForCatalog(doc, state.sessions),
        targetMode: "session",
        targetSessionId: openMatch.session.id,
      });
      setInspect({
        kind: "open",
        sessionId: openMatch.session.id,
        openId: openMatch.document.openId,
      });
      return;
    }
    const base = defaultLaunchOptionsForCatalog(doc, state.sessions);
    setLaunchOpts(base);
    if (base.targetSessionId) {
      setSelectedVirtualJack(null);
    } else {
      setSelectedVirtualJack(`boot-${doc.savedYear}` as VirtualJackId);
    }
    setInspect({ kind: "patch" });
  };

  const routeToLiveSession = (sessionId: string) => {
    const target = state.sessions.find((s) => s.id === sessionId);
    if (!target) return;
    setSelectedVirtualJack(null);
    setLaunchOpts((prev) => ({
      ...prev,
      targetMode: "session",
      targetSessionId: sessionId,
      startOwner: target.owner === "pea" ? "pea" : "you",
      windowMode: target.posture === "background" ? "headless" : "windowed",
    }));
    setInspect({ kind: "patch" });
  };

  const routeToVirtualJack = (jackId: VirtualJackId) => {
    const jack = VIRTUAL_JACKS.find((j) => j.id === jackId)!;
    setSelectedVirtualJack(jackId);
    setLaunchOpts((prev) => ({
      ...prev,
      targetMode: "start-new",
      targetSessionId: null,
      startYear: jack.year,
      startOwner: jack.owner,
      startAllAddins: jack.year !== 2026,
      windowMode: jack.owner === "pea" ? "headless" : "windowed",
    }));
    setInspect({ kind: "patch" });
  };

  const preflight = useMemo(
    () => evaluateLaunchPreflight(state, launchOpts, selectedDoc),
    [state, launchOpts, selectedDoc],
  );

  // Compute SVG patch cord geometry between visibleSources and (live sessions + virtual jacks)
  const totalRightRows = state.sessions.length + VIRTUAL_JACKS.length;
  const svgHeight = Math.max(visibleSources.length, totalRightRows, 6) * ROW_H + 16;

  const liveCords = useMemo(() => {
    const out: { key: string; y1: number; y2: number; tone: string }[] = [];
    visibleSources.forEach((doc, sIdx) => {
      const match = findOpenMatch(state.sessions, doc);
      if (!match) return;
      const eIdx = state.sessions.findIndex((s) => s.id === match.session.id);
      if (eIdx < 0) return;
      out.push({
        key: `${doc.id}->${match.session.id}`,
        y1: sIdx * ROW_H + ROW_H / 2 + 4,
        y2: eIdx * ROW_H + ROW_H / 2 + 4,
        tone: match.session.owner === "pea" ? "var(--pea)" : "var(--done)",
      });
    });
    return out;
  }, [visibleSources, state.sessions]);

  const activeCord = useMemo(() => {
    const sIdx = visibleSources.findIndex((d) => d.id === selectedDoc.id);
    if (sIdx < 0) return null;
    const resolved = preflight.resolvedTarget;
    let eIdx = -1;
    if (selectedVirtualJack) {
      const vIdx = VIRTUAL_JACKS.findIndex((j) => j.id === selectedVirtualJack);
      if (vIdx >= 0) eIdx = state.sessions.length + vIdx;
    } else if (resolved.kind === "reuse" || resolved.kind === "already-open") {
      eIdx = state.sessions.findIndex((s) => s.id === resolved.session.id);
    } else if (launchOpts.targetSessionId) {
      eIdx = state.sessions.findIndex((s) => s.id === launchOpts.targetSessionId);
    } else if (resolved.kind === "start") {
      const vIdx = VIRTUAL_JACKS.findIndex(
        (j) => j.year === resolved.year && j.owner === resolved.owner,
      );
      if (vIdx >= 0) eIdx = state.sessions.length + vIdx;
    }
    if (eIdx < 0) return null;

    const stroke = !preflight.ready
      ? "var(--alarm)"
      : launchOpts.startOwner === "pea" ||
          (preflight.resolvedTarget.kind === "reuse" &&
            preflight.resolvedTarget.session.owner === "pea")
        ? "var(--pea)"
        : preflight.issues.some((i) => i.severity === "caution")
          ? "var(--caution)"
          : "var(--commit)";

    return {
      y1: sIdx * ROW_H + ROW_H / 2 + 4,
      y2: eIdx * ROW_H + ROW_H / 2 + 4,
      stroke,
      label: !preflight.ready
        ? (preflight.issues.find((i) => i.severity === "blocker")?.code ?? "BLOCKED")
        : launchOpts.upgrade
          ? "UPGRADE"
          : launchOpts.detach
            ? "DETACH"
            : launchOpts.startOwner === "pea"
              ? "PEA ACQUIRE"
              : "READY",
    };
  }, [visibleSources, selectedDoc, selectedVirtualJack, preflight, state.sessions, launchOpts]);

  const inspectedSession =
    inspect.kind === "session" || inspect.kind === "open"
      ? (state.sessions.find((s) => s.id === inspect.sessionId) ?? null)
      : null;
  const inspectedDoc =
    inspect.kind === "open" && inspectedSession
      ? (inspectedSession.documents.find((d) => d.openId === inspect.openId) ?? null)
      : null;
  const inspectedAcq = inspectedSession?.acquisitionId
    ? (state.acquisitions.find((a) => a.id === inspectedSession.acquisitionId) ?? null)
    : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <LiveOutcomeBanner outcome={world.lastOutcome} />

      <div className="flex min-h-0 flex-1">
        <Split
          id="open-neon-c-split"
          axis="row"
          sized={{ side: "end", px: 380, max: 520 }}
          startSide={{ floor: 520 }}
          endSide={{ floor: 300 }}
          start={
            <Pane
              id="patch-bay-board"
              title="Live Patch Bay · Sources ↔ Revit Engines"
              help="Click a source jack on the left, then click any Revit engine or boot slot to route and preview hazards live on the wire"
              scroll="clip"
              body="flush"
              actions={
                <div className="flex items-center gap-1.5">
                  <Switcher
                    label="Source rack"
                    value={sourceFilter}
                    options={[
                      { value: "recent", label: "Recents" },
                      { value: "cloud", label: "ACC Cloud" },
                      { value: "template", label: "Templates" },
                      { value: "local", label: "Path" },
                    ]}
                    onChange={setSourceFilter}
                  />
                  <ReceiptDrawerButton receipts={state.receipts} />
                  <Button kind="quiet" label="Reset demo" onPress={world.resetDemoWorld} />
                </div>
              }
            >
              <div className="flex min-h-0 flex-1 flex-col">
                {/* Main 3-lane Spatial Patch Matrix */}
                <div className="min-h-0 flex-1 overflow-auto p-gutter">
                  {sourceFilter === "local" ? (
                    <div className="mb-3">
                      <LocalPathForm
                        onPickPath={(doc) => {
                          selectSourceJack(doc);
                          setSourceFilter("recent");
                        }}
                      />
                    </div>
                  ) : sourceFilter === "cloud" ? (
                    <div className="mb-3 rounded-(--radius) border border-line p-2">
                      <CloudBrowser
                        docs={state.catalog}
                        selectedId={selectedDoc.id}
                        onSelect={selectSourceJack}
                      />
                    </div>
                  ) : null}

                  <div className="grid grid-cols-[minmax(210px,1fr)_110px_minmax(230px,1fr)] items-start gap-0">
                    {/* Left Rack: Document Source Jacks */}
                    <div className="flex flex-col">
                      <div className="caps mb-1 flex items-center justify-between px-1 font-mono text-ink-2">
                        <span>Source Jacks</span>
                        <span>OUT ●</span>
                      </div>
                      {visibleSources.map((doc) => {
                        const isSelected = selectedDoc.id === doc.id;
                        const openMatch = findOpenMatch(state.sessions, doc);
                        return (
                          <button
                            key={doc.id}
                            type="button"
                            aria-selected={isSelected}
                            onClick={() => selectSourceJack(doc)}
                            style={{ height: ROW_H }}
                            className="group flex items-center justify-between gap-2 border-b border-line px-2 text-left hover:bg-(--hover)"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <Chip>{doc.savedYear}</Chip>
                                <span className="truncate font-strong">{doc.title}</span>
                              </div>
                              <div className="flex items-center gap-1.5 font-mono text-[11px] text-ink-2">
                                <span>{doc.isCloud ? "cld://" : doc.kind}</span>
                                {openMatch && <span data-tone="done">● open</span>}
                                {doc.unsyncedLocalCache && (
                                  <span data-tone="caution">
                                    {doc.unsyncedLocalCache.editCount} unsynced
                                  </span>
                                )}
                                {doc.missingLinks.length > 0 && (
                                  <span data-tone="alarm">
                                    {doc.missingLinks.length} links missing
                                  </span>
                                )}
                              </div>
                            </div>
                            <span
                              className="inline-block size-2.5 shrink-0 rounded-full border border-line-2"
                              style={{
                                backgroundColor: isSelected
                                  ? "var(--commit)"
                                  : openMatch
                                    ? "var(--done)"
                                    : "var(--on)",
                              }}
                            />
                          </button>
                        );
                      })}
                    </div>

                    {/* Center SVG Patch Cord Canvas */}
                    <div className="pt-5">
                      <svg
                        width="110"
                        height={svgHeight}
                        viewBox={`0 0 110 ${svgHeight}`}
                        className="block overflow-visible"
                        aria-label="Live patch routing cords"
                      >
                        {/* Live open document solid cords */}
                        {liveCords.map((c) => (
                          <path
                            key={c.key}
                            d={`M 0 ${c.y1} C 48 ${c.y1}, 62 ${c.y2}, 110 ${c.y2}`}
                            fill="none"
                            stroke={c.tone}
                            strokeWidth="1.75"
                            opacity="0.55"
                          />
                        ))}
                        {/* Active tentative patch cord */}
                        {activeCord && (
                          <g>
                            <path
                              d={`M 0 ${activeCord.y1} C 45 ${activeCord.y1}, 65 ${activeCord.y2}, 110 ${activeCord.y2}`}
                              fill="none"
                              stroke={activeCord.stroke}
                              strokeWidth="2.5"
                              strokeDasharray="6 3"
                            />
                            <rect
                              x="16"
                              y={(activeCord.y1 + activeCord.y2) / 2 - 9}
                              width="78"
                              height="18"
                              rx="2"
                              fill="var(--page)"
                              stroke={activeCord.stroke}
                              strokeWidth="1"
                            />
                            <text
                              x="55"
                              y={(activeCord.y1 + activeCord.y2) / 2 + 3.5}
                              textAnchor="middle"
                              fill={activeCord.stroke}
                              style={{
                                fontFamily: "var(--font-mono)",
                                fontSize: "9px",
                                fontWeight: 600,
                              }}
                            >
                              {activeCord.label.slice(0, 12)}
                            </text>
                          </g>
                        )}
                      </svg>
                    </div>

                    {/* Right Rack: Live Revit Engine Jacks + Virtual Boot Jacks */}
                    <div className="flex flex-col">
                      <div className="caps mb-1 flex items-center justify-between px-1 font-mono text-ink-2">
                        <span>● IN</span>
                        <span>Revit Engine Rack</span>
                      </div>
                      {state.sessions.map((s) => {
                        const isTarget =
                          !selectedVirtualJack &&
                          (launchOpts.targetSessionId === s.id ||
                            (launchOpts.targetMode === "auto" &&
                              preflight.resolvedTarget.kind === "reuse" &&
                              preflight.resolvedTarget.session.id === s.id));
                        const blocked = !!s.dialog || s.health === "boot-blocked";
                        const foreign = !s.execution.allowed;
                        return (
                          <div
                            key={s.id}
                            data-damage={blocked ? "" : undefined}
                            style={{ height: ROW_H }}
                            className="flex items-center justify-between gap-1.5 border-b border-line px-2"
                          >
                            <button
                              type="button"
                              aria-label={`Route ${selectedDoc.title} to ${s.displayName}`}
                              onClick={() => routeToLiveSession(s.id)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left hover:bg-(--hover)"
                            >
                              <span
                                className="inline-block size-2.5 shrink-0 rounded-full border border-line-2"
                                style={{
                                  backgroundColor: isTarget
                                    ? foreign || blocked
                                      ? "var(--alarm)"
                                      : s.owner === "pea"
                                        ? "var(--pea)"
                                        : "var(--commit)"
                                    : "var(--on)",
                                }}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <Chip tone={s.owner === "pea" ? "pea" : undefined}>{s.year}</Chip>
                                  <span className="truncate font-strong">{s.displayName}</span>
                                </div>
                                <div className="flex items-center gap-1.5 font-mono text-[11px] text-ink-2">
                                  <span>{s.custody}</span>
                                  <span>·</span>
                                  <span>{s.documents.length}d</span>
                                  {blocked && (
                                    <span data-tone="alarm" className="font-strong">
                                      MODAL!
                                    </span>
                                  )}
                                  {foreign && <span data-tone="caution">REFUSED</span>}
                                </div>
                              </div>
                            </button>
                            <Button
                              kind="quiet"
                              label="Inspect"
                              onPress={() => setInspect({ kind: "session", sessionId: s.id })}
                            />
                          </div>
                        );
                      })}

                      {VIRTUAL_JACKS.map((jack) => {
                        const active = selectedVirtualJack === jack.id;
                        return (
                          <button
                            key={jack.id}
                            type="button"
                            aria-selected={active}
                            onClick={() => routeToVirtualJack(jack.id)}
                            style={{ height: ROW_H }}
                            className="flex items-center gap-2 border-b border-dashed border-line px-2 text-left hover:bg-(--hover)"
                          >
                            <span
                              className="inline-block size-2.5 shrink-0 rounded-full border border-dashed border-line-2"
                              style={{
                                backgroundColor: active
                                  ? jack.owner === "pea"
                                    ? "var(--pea)"
                                    : "var(--commit)"
                                  : "transparent",
                              }}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-mono font-strong">{jack.label}</div>
                              <div className="font-mono text-[11px] text-ink-2">{jack.sub}</div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Bottom Modular Signal Chain Strip — Inline Wire Flag Adapters */}
                <div
                  data-ground="recess"
                  className="flex flex-col gap-2 border-t border-line-2 px-gutter py-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                    <span className="caps text-ink-2">Signal Chain</span>
                    <Chip>{selectedDoc.title}</Chip>
                    <span className="text-ink-mute">──</span>

                    {/* Inline wire pedals (only active/hazard flags are loud; add more with + adapter) */}
                    {launchOpts.isCloud &&
                      !launchOpts.isTemplate &&
                      launchOpts.startOwner !== "pea" && (
                        <button
                          type="button"
                          data-damage={launchOpts.unsynced === "unset" ? "" : undefined}
                          onClick={() =>
                            patchOpts({
                              unsynced: launchOpts.unsynced === "keep" ? "discard" : "keep",
                            })
                          }
                          className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                        >
                          UNSYNCED:{" "}
                          <strong>
                            {launchOpts.unsynced === "unset"
                              ? "CHOOSE!"
                              : launchOpts.unsynced.toUpperCase()}
                          </strong>
                        </button>
                      )}

                    {(selectedDoc.missingLinks.length > 0 || launchOpts.links === "allow") && (
                      <button
                        type="button"
                        data-damage={
                          selectedDoc.missingLinks.length > 0 && launchOpts.links === "refuse"
                            ? ""
                            : undefined
                        }
                        onClick={() =>
                          patchOpts({ links: launchOpts.links === "allow" ? "refuse" : "allow" })
                        }
                        className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                      >
                        LINKS: <strong>{launchOpts.links.toUpperCase()}</strong>
                      </button>
                    )}

                    {((preflight.resolvedTarget.kind === "start" &&
                      preflight.resolvedTarget.year > selectedDoc.savedYear) ||
                      (preflight.resolvedTarget.kind === "reuse" &&
                        preflight.resolvedTarget.session.year > selectedDoc.savedYear) ||
                      launchOpts.upgrade) && (
                      <button
                        type="button"
                        data-damage={!launchOpts.upgrade ? "" : undefined}
                        onClick={() => patchOpts({ upgrade: !launchOpts.upgrade })}
                        className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                      >
                        UPGRADE: <strong>{launchOpts.upgrade ? "ON (NO SAVE)" : "REFUSED"}</strong>
                      </button>
                    )}

                    {launchOpts.detach && (
                      <button
                        type="button"
                        onClick={() => patchOpts({ detach: false })}
                        className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                      >
                        DETACH ×
                      </button>
                    )}

                    {launchOpts.windowMode === "headless" && (
                      <button
                        type="button"
                        onClick={() => patchOpts({ windowMode: "windowed" })}
                        className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                      >
                        HEADLESS ×
                      </button>
                    )}

                    {launchOpts.startAllAddins && launchOpts.targetMode === "start-new" && (
                      <button
                        type="button"
                        onClick={() => patchOpts({ startAllAddins: false })}
                        className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                      >
                        ALL-ADDINS ×
                      </button>
                    )}

                    {launchOpts.waitMode === "no-wait" && (
                      <button
                        type="button"
                        onClick={() => patchOpts({ waitMode: "wait" })}
                        className="rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 hover:bg-(--hover)"
                      >
                        NO-WAIT ×
                      </button>
                    )}

                    {/* Snap-in adapter popover */}
                    <Popover>
                      <PopoverTrigger data-control="quiet">+ wire adapter ▾</PopoverTrigger>
                      <PopoverContent
                        aria-label="Snap SDK flag adapter onto patch cord"
                        side="top"
                        align="start"
                      >
                        <div className="flex flex-col gap-2">
                          <span className="caps text-ink-2">Snap SDK Adapter onto Wire</span>
                          <div className="flex flex-wrap gap-1">
                            {!launchOpts.isCloud && !launchOpts.isTemplate && (
                              <Button
                                kind="framed"
                                pressed={launchOpts.detach}
                                label="--detach"
                                onPress={() => patchOpts({ detach: !launchOpts.detach })}
                              />
                            )}
                            <Button
                              kind="framed"
                              pressed={launchOpts.upgrade}
                              label="--upgrade"
                              onPress={() => patchOpts({ upgrade: !launchOpts.upgrade })}
                            />
                            <Button
                              kind="framed"
                              pressed={launchOpts.windowMode === "headless"}
                              label="--window headless"
                              onPress={() =>
                                patchOpts({
                                  windowMode:
                                    launchOpts.windowMode === "headless" ? "windowed" : "headless",
                                })
                              }
                            />
                            <Button
                              kind="framed"
                              pressed={launchOpts.links === "allow"}
                              label="--links allow"
                              onPress={() =>
                                patchOpts({
                                  links: launchOpts.links === "allow" ? "refuse" : "allow",
                                })
                              }
                            />
                            <Button
                              kind="framed"
                              pressed={launchOpts.startAllAddins}
                              label="--all-addins"
                              onPress={() =>
                                patchOpts({ startAllAddins: !launchOpts.startAllAddins })
                              }
                            />
                            <Button
                              kind="framed"
                              pressed={launchOpts.waitMode === "no-wait"}
                              label="--no-wait"
                              onPress={() =>
                                patchOpts({
                                  waitMode: launchOpts.waitMode === "no-wait" ? "wait" : "no-wait",
                                })
                              }
                            />
                            <Button
                              kind="framed"
                              pressed={launchOpts.devLane}
                              label="checkout dev"
                              onPress={() => patchOpts({ devLane: !launchOpts.devLane })}
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-1.5 border-t border-line pt-1.5">
                            <Input
                              aria-label="Session id"
                              value={launchOpts.startSessionName}
                              onChange={(e) => patchOpts({ startSessionName: e.target.value })}
                              placeholder="--id name"
                            />
                            <Input
                              aria-label="Deadline"
                              value={launchOpts.deadline}
                              onChange={(e) => patchOpts({ deadline: e.target.value })}
                              placeholder="--deadline 60s"
                            />
                          </div>
                        </div>
                      </PopoverContent>
                    </Popover>

                    <span className="text-ink-mute">──▶</span>
                    <Chip tone={preflight.ready ? "done" : "alarm"}>
                      {preflight.resolvedTarget.kind === "reuse"
                        ? preflight.resolvedTarget.session.displayName
                        : preflight.resolvedTarget.kind === "start"
                          ? `New ${preflight.resolvedTarget.year} (${preflight.resolvedTarget.owner})`
                          : preflight.resolvedTarget.kind === "already-open"
                            ? `Open in ${preflight.resolvedTarget.session.displayName}`
                            : preflight.resolvedTarget.code}
                    </Chip>

                    <div className="ml-auto flex items-center gap-1.5">
                      <Button
                        kind="framed"
                        label="--plan"
                        onPress={() => world.runOpenOrStart(launchOpts, true)}
                      />
                      <Button
                        kind="commit"
                        label="Engage Patch"
                        refusal={
                          !preflight.ready
                            ? (preflight.issues.find((i) => i.severity === "blocker")?.headline ??
                              "Wire blocked")
                            : null
                        }
                        onPress={() => world.runOpenOrStart(launchOpts, false)}
                      />
                    </div>
                  </div>
                </div>
              </div>
            </Pane>
          }
          end={
            <Pane
              id="patch-inspector"
              ground="artifact"
              title={
                inspect.kind === "session" && inspectedSession
                  ? `Rack Unit · ${inspectedSession.displayName}`
                  : inspect.kind === "open" && inspectedDoc
                    ? `Live Cord · ${inspectedDoc.title}`
                    : "Patch Scope & Preflight"
              }
              help="Fixed inspection scope for the active cord, engine bay, modal dialog, or Pea acquisition"
              actions={
                inspect.kind !== "patch" && (
                  <Button
                    kind="quiet"
                    label="Back to patch"
                    onPress={() => setInspect({ kind: "patch" })}
                  />
                )
              }
            >
              {inspect.kind === "patch" && (
                <div className="flex flex-col gap-3">
                  <PreflightDiagnostics report={preflight} onPatchOptions={patchOpts} />

                  <Section label="Dry-Run Execution Steps">
                    <ol className="list-decimal space-y-1 pl-4 text-ink-2">
                      {preflight.planSteps.map((step, i) => (
                        <li key={i}>{step}</li>
                      ))}
                    </ol>
                  </Section>

                  <Section label="Exact SDK Command">
                    <div data-ground="page" className="rounded-(--radius) border border-line p-1.5">
                      <Code
                        code={preflight.cliPreview}
                        lang="plaintext"
                        head="copy"
                        wrap
                        lines={4}
                      />
                    </div>
                  </Section>

                  {/* Quick jump to any blocking modal or Pea handover right from scope */}
                  {state.sessions.some((s) => s.dialog) && (
                    <Section label="Active Machine Alerts">
                      <div className="flex flex-col gap-1.5">
                        {state.sessions
                          .filter((s) => s.dialog)
                          .map((s) => (
                            <div
                              key={s.id}
                              data-damage=""
                              className="flex items-center justify-between gap-2 rounded-(--radius) p-2"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-strong">{s.displayName}</div>
                                <div className="truncate text-ink-2">{s.dialog!.title}</div>
                              </div>
                              <Button
                                kind="commit"
                                label="Peek & Answer"
                                onPress={() => setInspect({ kind: "session", sessionId: s.id })}
                              />
                            </div>
                          ))}
                      </div>
                    </Section>
                  )}
                </div>
              )}

              {inspect.kind === "session" && inspectedSession && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-1.5 border-b border-line pb-2">
                    <strong className="text-title">{inspectedSession.displayName}</strong>
                    <Chip>{inspectedSession.year}</Chip>
                    <Chip>PID {inspectedSession.pid}</Chip>
                    <Chip
                      tone={
                        inspectedSession.custody === "foreign-refused"
                          ? "alarm"
                          : inspectedSession.custody === "observed"
                            ? "caution"
                            : "done"
                      }
                    >
                      {inspectedSession.custody}
                    </Chip>
                  </div>

                  {!inspectedSession.execution.allowed && (
                    <div data-damage="" className="rounded-(--radius) p-2">
                      <strong>{inspectedSession.execution.code}</strong>
                      <p className="mt-1 text-ink-2">{inspectedSession.execution.detail}</p>
                    </div>
                  )}

                  {inspectedSession.dialog && (
                    <DialogPeekPanel
                      session={inspectedSession}
                      dialog={inspectedSession.dialog}
                      onPressButton={world.pressDialogButton}
                      onDismiss={world.dismissDialog}
                    />
                  )}

                  {inspectedAcq && (
                    <PeaAcquisitionCard
                      acquisition={inspectedAcq}
                      onHandover={world.handoverAcquisition}
                      onCleanup={(id, u) => {
                        world.cleanupAcquisition(id, u);
                        setInspect({ kind: "patch" });
                      }}
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    {inspectedSession.reloadCapable && (
                      <>
                        <Button
                          kind="framed"
                          label="Hot Reload"
                          onPress={() => world.hotReloadSession(inspectedSession.id, false)}
                        />
                        <Button
                          kind="quiet"
                          label="Cold Restart"
                          onPress={() => world.hotReloadSession(inspectedSession.id, true)}
                        />
                      </>
                    )}
                    <StopResetPopover
                      session={inspectedSession}
                      mode="reset"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                    <StopResetPopover
                      session={inspectedSession}
                      mode="stop"
                      onReset={world.resetSession}
                      onStop={(sid, u, f) => {
                        world.stopSession(sid, u, f);
                        setInspect({ kind: "patch" });
                      }}
                    />
                  </div>

                  <Section label="Documents on this rack">
                    <div className="flex flex-col border-t border-line">
                      {inspectedSession.documents.map((doc) => (
                        <button
                          key={doc.openId}
                          type="button"
                          onClick={() =>
                            setInspect({
                              kind: "open",
                              sessionId: inspectedSession.id,
                              openId: doc.openId,
                            })
                          }
                          className="flex items-center justify-between border-b border-line py-1.5 text-left hover:bg-(--hover)"
                        >
                          <span className="truncate font-strong">
                            {doc.title}
                            {doc.isModified ? " •" : ""}
                          </span>
                          <span className="font-mono text-ink-2">holdings →</span>
                        </button>
                      ))}
                    </div>
                  </Section>
                </div>
              )}

              {inspect.kind === "open" && inspectedSession && inspectedDoc && (
                <div className="flex flex-col gap-3">
                  <div className="border-b border-line pb-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-title">{inspectedDoc.title}</strong>
                      <Chip tone="done">Live</Chip>
                      <Chip>{inspectedDoc.persistence}</Chip>
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-ink-2">
                      {inspectedSession.displayName} (PID {inspectedSession.pid}) ·{" "}
                      {inspectedDoc.openId}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inspectedDoc.isWorkshared && !inspectedDoc.isDetached && (
                      <Button
                        kind="framed"
                        label="Reload Latest"
                        onPress={() =>
                          world.reloadDocument(inspectedSession.id, inspectedDoc.openId)
                        }
                      />
                    )}
                    <SaveSyncPopover
                      session={inspectedSession}
                      doc={inspectedDoc}
                      onSave={world.saveDocument}
                    />
                    <CloseDocPopover
                      session={inspectedSession}
                      doc={inspectedDoc}
                      onClose={(sid, oid, u, r) => {
                        world.closeDocument(sid, oid, u, r);
                        setInspect({ kind: "session", sessionId: sid });
                      }}
                    />
                  </div>
                  <Section label="Holdings">
                    <HoldingsSummary doc={inspectedDoc} />
                  </Section>
                </div>
              )}
            </Pane>
          }
        />
      </div>
    </div>
  );
}
