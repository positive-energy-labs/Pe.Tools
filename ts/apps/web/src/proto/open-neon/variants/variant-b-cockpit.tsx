import { useMemo, useState } from "react";
import { Code } from "@pe/ui/editor";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Drawer, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle } from "@pe/ui/tactile";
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
  defaultStartSessionOptions,
  evaluateLaunchPreflight,
  type OpenNeonWorld,
} from "../state.ts";

const framed = { "data-control": "framed" } as const;

type PresetId = "standard" | "detached" | "headless" | "upgrade" | "pea";

const PRESETS: readonly { id: PresetId; label: string; hint: string }[] = [
  { id: "standard", label: "Standard", hint: "Safe defaults, windowed, refuse missing links" },
  {
    id: "detached",
    label: "Detached Inspect",
    hint: "--detach preserving worksets, --links allow",
  },
  { id: "headless", label: "Headless BG", hint: "--window headless, --no-wait" },
  {
    id: "upgrade",
    label: "Upgrade Preview",
    hint: "--upgrade in memory into Revit 2026 (no save)",
  },
  { id: "pea", label: "Pea Acquire", hint: "Background Pea copy, detached & headless" },
];

export function VariantBCockpit(p: { world: OpenNeonWorld }) {
  const { world } = p;
  const { state } = world;

  const [selectedSessionId, setSelectedSessionId] = useState<string>(state.sessions[0]?.id ?? "");
  const [expandedHoldings, setExpandedHoldings] = useState<Record<string, boolean>>({
    "18244-hosp-mech": true,
  });

  // Slide-out tactile Drawer state for launching into bay or booting new Revit
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerSourceTab, setDrawerSourceTab] = useState<
    "recent" | "cloud" | "template" | "local" | "empty"
  >("recent");
  const [drawerPreset, setDrawerPreset] = useState<PresetId>("standard");
  const [drawerDoc, setDrawerDoc] = useState<CatalogDocument | null>(state.catalog[2]!); // Lab_HVAC_R24.rvt
  const [launchOpts, setLaunchOpts] = useState<LaunchOptions>(() =>
    defaultLaunchOptionsForCatalog(state.catalog[2]!, state.sessions),
  );

  const session =
    state.sessions.find((s) => s.id === selectedSessionId) ?? state.sessions[0] ?? null;

  const sessionAcq = session?.acquisitionId
    ? (state.acquisitions.find((a) => a.id === session.acquisitionId) ?? null)
    : null;

  const openDrawerForSession = (targetSessionId: string | null, startYear?: RevitYear) => {
    if (targetSessionId) {
      const target = state.sessions.find((s) => s.id === targetSessionId);
      const seedDoc = drawerDoc ?? state.catalog[1]!;
      const base = defaultLaunchOptionsForCatalog(seedDoc, state.sessions);
      setDrawerSourceTab("recent");
      setDrawerPreset("standard");
      setLaunchOpts({
        ...base,
        targetMode: "session",
        targetSessionId,
        startYear: target?.year ?? base.startYear,
        windowMode: target?.posture === "background" ? "headless" : "windowed",
      });
    } else {
      const yr = startYear ?? 2026;
      setDrawerSourceTab("empty");
      setDrawerPreset("standard");
      setDrawerDoc(null);
      setLaunchOpts(defaultStartSessionOptions(yr));
    }
    setDrawerOpen(true);
  };

  const applyPreset = (preset: PresetId) => {
    setDrawerPreset(preset);
    setLaunchOpts((prev) => {
      if (preset === "standard") {
        return {
          ...prev,
          detach: false,
          upgrade: false,
          links: "refuse",
          windowMode: "windowed",
          waitMode: "wait",
          startOwner: "you",
        };
      }
      if (preset === "detached") {
        return {
          ...prev,
          detach: !prev.isCloud && !prev.isTemplate,
          links: "allow",
          windowMode: "windowed",
        };
      }
      if (preset === "headless") {
        return {
          ...prev,
          windowMode: "headless",
          waitMode: "no-wait",
        };
      }
      if (preset === "upgrade") {
        return {
          ...prev,
          upgrade: true,
          targetMode: "start-new",
          startYear: 2026,
          startAllAddins: false,
        };
      }
      return {
        ...prev,
        startOwner: "pea",
        targetMode: "start-new",
        windowMode: "headless",
        detach: !prev.isCloud && !prev.isTemplate,
      };
    });
  };

  const pickCatalogInDrawer = (doc: CatalogDocument) => {
    setDrawerDoc(doc);
    setLaunchOpts((prev) => ({
      ...defaultLaunchOptionsForCatalog(doc, state.sessions),
      targetMode: prev.targetMode,
      targetSessionId: prev.targetSessionId,
      startYear: prev.targetMode === "start-new" ? prev.startYear : doc.savedYear,
      startOwner: prev.startOwner,
    }));
  };

  const preflight = useMemo(
    () => evaluateLaunchPreflight(state, launchOpts, drawerDoc),
    [state, launchOpts, drawerDoc],
  );

  const groupedSessions = useMemo(
    () => [
      {
        label: "Your Foreground & Controlled",
        rows: state.sessions.filter((s) => s.owner === "you"),
      },
      {
        label: "Pea Background Acquisitions",
        rows: state.sessions.filter((s) => s.owner === "pea"),
      },
      {
        label: "Foreign / Read-Only Census",
        rows: state.sessions.filter((s) => s.owner === "foreign"),
      },
    ],
    [state.sessions],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <LiveOutcomeBanner outcome={world.lastOutcome} />

      <div className="flex min-h-0 flex-1">
        <Split
          id="open-neon-b-split"
          axis="row"
          sized={{ side: "start", px: 320, max: 440 }}
          startSide={{ floor: 260 }}
          endSide={{ floor: 420 }}
          start={
            <Pane
              id="engine-roster"
              ground="recess"
              title="Revit Engine Bays"
              help="Every Revit process on this machine by custody, year, and health"
              actions={<ReceiptDrawerButton receipts={state.receipts} />}
            >
              <div className="flex flex-col gap-3">
                {/* Installed Year Launch Strip */}
                <Section label="Installed years · boot new">
                  <div className="grid grid-cols-3 gap-1.5">
                    {state.installedYears.map((yr) => {
                      const count = state.sessions.filter((s) => s.year === yr).length;
                      return (
                        <button
                          key={yr}
                          type="button"
                          onClick={() => openDrawerForSession(null, yr)}
                          data-ground="page"
                          className="flex flex-col items-start rounded-(--radius) border border-line-2 px-2 py-1.5 text-left hover:bg-(--hover)"
                        >
                          <div className="flex w-full items-center justify-between">
                            <span className="font-mono font-strong">{yr}</span>
                            <span className="font-mono text-[11px] text-ink-2">+{count}</span>
                          </div>
                          <span className="text-[11px] text-ink-2">
                            {yr === 2026 ? "private" : "standard"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </Section>

                {/* Grouped Live Engine Bays */}
                {groupedSessions.map(
                  (grp) =>
                    grp.rows.length > 0 && (
                      <Section
                        key={grp.label}
                        label={grp.label}
                        aside={<span className="font-mono">{grp.rows.length}</span>}
                      >
                        <div className="flex flex-col gap-1">
                          {grp.rows.map((s) => {
                            const active = session?.id === s.id;
                            const blocked = !!s.dialog || s.health === "boot-blocked";
                            const modCount = s.documents.filter((d) => d.isModified).length;
                            return (
                              <button
                                key={s.id}
                                type="button"
                                aria-selected={active}
                                data-damage={blocked ? "" : undefined}
                                data-ground="page"
                                onClick={() => setSelectedSessionId(s.id)}
                                className="flex flex-col gap-1 rounded-(--radius) border border-line px-2 py-1.5 text-left hover:bg-(--hover)"
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <Chip tone={s.owner === "pea" ? "pea" : undefined}>
                                      {s.year}
                                    </Chip>
                                    <span className="truncate font-strong">{s.displayName}</span>
                                  </div>
                                  <span className="font-mono text-[11px] text-ink-2">
                                    PID {s.pid}
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-1 font-mono text-[11px] text-ink-2">
                                  <span>{s.posture === "background" ? "BG" : "FG"}</span>
                                  <span>·</span>
                                  <span>{s.custody}</span>
                                  <span>·</span>
                                  <span>{s.quarantine ? "private" : "all-addins"}</span>
                                  <span className="ml-auto">
                                    {blocked ? (
                                      <span data-tone="alarm" className="font-strong">
                                        BLOCKED
                                      </span>
                                    ) : (
                                      <span>
                                        {s.documents.length} doc
                                        {s.documents.length === 1 ? "" : "s"}
                                        {modCount > 0 ? ` (${modCount} mod)` : ""}
                                      </span>
                                    )}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </Section>
                    ),
                )}

                <div className="border-t border-line pt-2">
                  <Button kind="quiet" label="Reset demo world" onPress={world.resetDemoWorld} />
                </div>
              </div>
            </Pane>
          }
          end={
            <Pane
              id="engine-bay-detail"
              title={session ? `Bay · ${session.displayName}` : "No Active Session"}
              help="Inspect process telemetry, answer blocking modals, manage open documents and holdings"
              actions={
                session && (
                  <div className="flex items-center gap-1.5">
                    <Button
                      kind="commit"
                      label="Open document into bay…"
                      refusal={
                        !session.execution.allowed
                          ? (session.execution.code ?? "Foreign custody")
                          : session.dialog
                            ? "Answer blocking dialog first"
                            : null
                      }
                      onPress={() => openDrawerForSession(session.id)}
                    />
                    {session.reloadCapable && (
                      <>
                        <Button
                          kind="framed"
                          label="HR"
                          hint="Hot reload add-in preserving open documents"
                          onPress={() => world.hotReloadSession(session.id, false)}
                        />
                        <Button
                          kind="quiet"
                          label="Cold Restart"
                          onPress={() => world.hotReloadSession(session.id, true)}
                        />
                      </>
                    )}
                    <StopResetPopover
                      session={session}
                      mode="reset"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                    <StopResetPopover
                      session={session}
                      mode="stop"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                  </div>
                )
              }
            >
              {!session ? (
                <div className="flex flex-col items-start gap-2 p-4">
                  <p>No Revit processes are currently running.</p>
                  <Button
                    kind="commit"
                    label="Launch Revit 2025 or 2026…"
                    onPress={() => openDrawerForSession(null, 2026)}
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {/* Telemetry Strip */}
                  <div
                    data-ground="artifact"
                    className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-(--radius) p-2.5 sm:grid-cols-4"
                  >
                    <div>
                      <div className="caps text-ink-2">Revit / PID</div>
                      <div className="font-mono font-strong">
                        {session.year} · {session.pid}
                      </div>
                    </div>
                    <div>
                      <div className="caps text-ink-2">Custody & Payload</div>
                      <div className="font-mono">
                        {session.custody} · {session.payload}
                      </div>
                    </div>
                    <div>
                      <div className="caps text-ink-2">Posture & Add-ins</div>
                      <div className="font-mono">
                        {session.posture} · {session.quarantine ? "private" : "all-addins"}
                      </div>
                    </div>
                    <div>
                      <div className="caps text-ink-2">Memory / Uptime</div>
                      <div className="font-mono">
                        {session.memoryMb} MB · {session.uptimeLabel}
                      </div>
                    </div>
                    <div className="col-span-full border-t border-line pt-1 font-mono text-[11px] text-ink-2">
                      root: {session.worktreeOrRoot} · descriptor: {session.descriptorPath}
                    </div>
                  </div>

                  {/* Foreign Refusal */}
                  {!session.execution.allowed && (
                    <div data-damage="" className="rounded-(--radius) p-2.5">
                      <div className="flex items-center gap-2">
                        <Chip tone="alarm">{session.execution.code}</Chip>
                        <strong>Execution refused across custody boundary</strong>
                      </div>
                      <p className="mt-1 text-ink-2">{session.execution.detail}</p>
                    </div>
                  )}

                  {/* Blocking Dialog */}
                  {session.dialog && (
                    <DialogPeekPanel
                      session={session}
                      dialog={session.dialog}
                      onPressButton={world.pressDialogButton}
                      onDismiss={world.dismissDialog}
                    />
                  )}

                  {/* Pea Acquisition Ledger */}
                  {sessionAcq && (
                    <PeaAcquisitionCard
                      acquisition={sessionAcq}
                      onHandover={world.handoverAcquisition}
                      onCleanup={world.cleanupAcquisition}
                    />
                  )}

                  {/* Open Documents Manifest */}
                  <Section
                    label="Open Documents Manifest"
                    aside={
                      <span className="font-mono text-ink-2">{session.documents.length} open</span>
                    }
                  >
                    {session.documents.length === 0 ? (
                      <div
                        data-ground="recess"
                        className="flex items-center justify-between gap-2 rounded-(--radius) border border-line p-3"
                      >
                        <span className="text-ink-2">
                          {session.queuedOp
                            ? `Waiting on queued op: ${session.queuedOp}`
                            : "Empty engine bay — ready to open a local, cloud, or template document."}
                        </span>
                        {session.execution.allowed && !session.dialog && (
                          <Button
                            kind="framed"
                            label="Open model…"
                            onPress={() => openDrawerForSession(session.id)}
                          />
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-col border-t border-line">
                        {session.documents.map((doc) => {
                          const expanded = !!expandedHoldings[doc.openId];
                          const hasReq = (doc.holdings?.requesters.length ?? 0) > 0;
                          return (
                            <div
                              key={doc.openId}
                              data-damage={hasReq ? "" : undefined}
                              className="flex flex-col gap-2 border-b border-line py-2.5 px-1"
                            >
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <strong className="text-prose">
                                      {doc.title}
                                      {doc.isModified ? " •" : ""}
                                    </strong>
                                    {doc.isActive && <Chip tone="done">active</Chip>}
                                    <Chip>{doc.persistence}</Chip>
                                    {doc.isDetached && <Chip tone="caution">detached</Chip>}
                                    {doc.savedNotSynced && (
                                      <Chip tone="caution">saved · not synced</Chip>
                                    )}
                                    {doc.holdings && doc.holdings.centralChangesSinceSync > 0 && (
                                      <Chip tone="caution">
                                        {doc.holdings.centralChangesSinceSync} central Δ
                                      </Chip>
                                    )}
                                  </div>
                                  <div className="mt-0.5 truncate font-mono text-[11px] text-ink-2">
                                    {doc.path} · openId {doc.openId}
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-1">
                                  <Button
                                    kind="quiet"
                                    label={expanded ? "Hide holdings" : "Holdings"}
                                    onPress={() =>
                                      setExpandedHoldings((prev) => ({
                                        ...prev,
                                        [doc.openId]: !prev[doc.openId],
                                      }))
                                    }
                                  />
                                  {doc.isWorkshared && !doc.isDetached && (
                                    <Button
                                      kind="quiet"
                                      label="Reload"
                                      refusal={
                                        !session.execution.allowed
                                          ? (session.execution.code ?? "Foreign")
                                          : null
                                      }
                                      onPress={() => world.reloadDocument(session.id, doc.openId)}
                                    />
                                  )}
                                  <SaveSyncPopover
                                    session={session}
                                    doc={doc}
                                    onSave={world.saveDocument}
                                  />
                                  <CloseDocPopover
                                    session={session}
                                    doc={doc}
                                    onClose={world.closeDocument}
                                  />
                                </div>
                              </div>

                              {expanded && (
                                <div className="pl-2">
                                  <HoldingsSummary doc={doc} />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </Section>
                </div>
              )}
            </Pane>
          }
        />
      </div>

      {/* Tactile Slide-Out Launch & Flag Drawer */}
      <Drawer open={drawerOpen} onOpenChange={setDrawerOpen} side="right" modal>
        <DrawerContent>
          <DrawerTitle>
            {drawerSourceTab === "empty"
              ? `Boot Revit ${launchOpts.startYear}`
              : "Open Document / Configure SDK Flags"}
          </DrawerTitle>
          <DrawerDescription>
            Pick a source and an intent preset — adjust any exact pe-revit flag below.
          </DrawerDescription>

          <div className="mt-3 flex flex-col gap-3">
            {/* Source Tabs */}
            <Switcher
              label="Launch source"
              value={drawerSourceTab}
              options={[
                { value: "recent", label: "Recents" },
                { value: "cloud", label: "ACC Cloud" },
                { value: "template", label: "Templates" },
                { value: "local", label: "Path" },
                { value: "empty", label: "Empty Revit" },
              ]}
              onChange={(next) => {
                setDrawerSourceTab(next);
                if (next === "empty") {
                  setDrawerDoc(null);
                  setLaunchOpts((prev) => ({
                    ...defaultStartSessionOptions(prev.startYear),
                  }));
                }
              }}
            />

            {/* Source Picker Body */}
            {drawerSourceTab === "recent" && (
              <div
                data-ground="page"
                className="max-h-44 overflow-auto rounded-(--radius) border border-line"
              >
                {state.catalog
                  .filter((d) => d.kind === "recent")
                  .map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      aria-selected={drawerDoc?.id === doc.id}
                      onClick={() => pickCatalogInDrawer(doc)}
                      className="flex w-full items-center justify-between gap-2 border-b border-line px-2 py-1 text-left last:border-b-0 hover:bg-(--hover)"
                    >
                      <span className="truncate font-strong">{doc.title}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        <Chip>{doc.savedYear}</Chip>
                        {doc.unsyncedLocalCache && <Chip tone="caution">unsynced</Chip>}
                        {doc.missingLinks.length > 0 && <Chip tone="alarm">links</Chip>}
                      </span>
                    </button>
                  ))}
              </div>
            )}

            {drawerSourceTab === "cloud" && (
              <div data-ground="page" className="rounded-(--radius) border border-line p-2">
                <CloudBrowser
                  docs={state.catalog}
                  selectedId={drawerDoc?.id ?? null}
                  onSelect={pickCatalogInDrawer}
                />
              </div>
            )}

            {drawerSourceTab === "template" && (
              <div data-ground="page" className="rounded-(--radius) border border-line">
                {state.catalog
                  .filter((d) => d.kind === "template")
                  .map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      aria-selected={drawerDoc?.id === doc.id}
                      onClick={() => pickCatalogInDrawer(doc)}
                      className="flex w-full items-center justify-between gap-2 border-b border-line px-2 py-1 text-left last:border-b-0 hover:bg-(--hover)"
                    >
                      <span className="truncate">{doc.title}</span>
                      <Chip>{doc.savedYear}</Chip>
                    </button>
                  ))}
              </div>
            )}

            {drawerSourceTab === "local" && <LocalPathForm onPickPath={pickCatalogInDrawer} />}

            {/* Intent Presets — One-click SDK profiles */}
            <div className="flex flex-col gap-1">
              <span className="caps text-ink-2">Intent Preset</span>
              <div className="flex flex-wrap gap-1">
                {PRESETS.map((pr) => (
                  <Button
                    key={pr.id}
                    kind="framed"
                    pressed={drawerPreset === pr.id}
                    label={pr.label}
                    hint={pr.hint}
                    onPress={() => applyPreset(pr.id)}
                  />
                ))}
              </div>
            </div>

            {/* Structured Flag Matrix */}
            <div
              data-ground="page"
              className="flex flex-col gap-2 rounded-(--radius) border border-line p-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-ink-2">Target</span>
                <Switcher
                  label="Target mode"
                  value={launchOpts.targetMode}
                  options={[
                    { value: "auto", label: "Auto" },
                    { value: "session", label: "Bay" },
                    { value: "start-new", label: "New Revit" },
                  ]}
                  onChange={(m) => setLaunchOpts((o) => ({ ...o, targetMode: m }))}
                />
              </div>

              {launchOpts.targetMode === "start-new" && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-2">Year</span>
                    <Switcher
                      label="Start year"
                      value={String(launchOpts.startYear)}
                      options={state.installedYears.map((y) => ({
                        value: String(y),
                        label: String(y),
                      }))}
                      onChange={(y) =>
                        setLaunchOpts((o) => ({
                          ...o,
                          startYear: Number(y) as RevitYear,
                          startAllAddins: Number(y) !== 2026,
                        }))
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-2">Owner & Add-ins</span>
                    <div className="flex items-center gap-1">
                      <Switcher
                        label="Owner"
                        value={launchOpts.startOwner}
                        options={[
                          { value: "you", label: "You" },
                          { value: "pea", label: "Pea BG" },
                        ]}
                        onChange={(owner) =>
                          setLaunchOpts((o) => ({
                            ...o,
                            startOwner: owner,
                            windowMode: owner === "pea" ? "headless" : o.windowMode,
                          }))
                        }
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-2">Add-in isolation</span>
                    <Switcher
                      label="Addins"
                      value={launchOpts.startAllAddins ? "all" : "private"}
                      options={[
                        { value: "private", label: "Private" },
                        { value: "all", label: "--all-addins" },
                      ]}
                      onChange={(v) =>
                        setLaunchOpts((o) => ({ ...o, startAllAddins: v === "all" }))
                      }
                    />
                  </div>
                </>
              )}

              {launchOpts.source && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-2">Window</span>
                    <Switcher
                      label="Window"
                      value={launchOpts.windowMode}
                      options={[
                        { value: "windowed", label: "Windowed" },
                        { value: "headless", label: "Headless" },
                      ]}
                      onChange={(w) => setLaunchOpts((o) => ({ ...o, windowMode: w }))}
                    />
                  </div>

                  {launchOpts.isCloud &&
                    !launchOpts.isTemplate &&
                    launchOpts.startOwner !== "pea" && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-2">--unsynced</span>
                        <Switcher
                          label="Cloud unsynced"
                          value={launchOpts.unsynced === "unset" ? "keep" : launchOpts.unsynced}
                          options={[
                            { value: "keep", label: "Keep local" },
                            { value: "discard", label: "Discard" },
                          ]}
                          onChange={(u) => setLaunchOpts((o) => ({ ...o, unsynced: u }))}
                        />
                      </div>
                    )}

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-2">--links</span>
                    <Switcher
                      label="Links"
                      value={launchOpts.links}
                      options={[
                        { value: "refuse", label: "Refuse" },
                        { value: "allow", label: "Allow" },
                      ]}
                      onChange={(l) => setLaunchOpts((o) => ({ ...o, links: l }))}
                    />
                  </div>

                  <div className="flex flex-wrap gap-3 border-t border-line pt-1.5">
                    {!launchOpts.isCloud && !launchOpts.isTemplate && (
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={launchOpts.detach}
                          onChange={(e) =>
                            setLaunchOpts((o) => ({ ...o, detach: e.target.checked }))
                          }
                        />
                        --detach
                      </label>
                    )}
                    {!launchOpts.isTemplate && (
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={launchOpts.upgrade}
                          onChange={(e) =>
                            setLaunchOpts((o) => ({ ...o, upgrade: e.target.checked }))
                          }
                        />
                        --upgrade
                      </label>
                    )}
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={launchOpts.waitMode === "no-wait"}
                        onChange={(e) =>
                          setLaunchOpts((o) => ({
                            ...o,
                            waitMode: e.target.checked ? "no-wait" : "wait",
                          }))
                        }
                      />
                      --no-wait
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={launchOpts.devLane}
                        onChange={(e) =>
                          setLaunchOpts((o) => ({ ...o, devLane: e.target.checked }))
                        }
                      />
                      dev checkout
                    </label>
                  </div>
                </>
              )}

              <div className="grid grid-cols-2 gap-1.5 border-t border-line pt-1.5">
                <Input
                  aria-label="Session id"
                  value={launchOpts.startSessionName}
                  onChange={(e) =>
                    setLaunchOpts((o) => ({ ...o, startSessionName: e.target.value }))
                  }
                  placeholder="--id (optional)"
                />
                <Input
                  aria-label="Deadline"
                  value={launchOpts.deadline}
                  onChange={(e) => setLaunchOpts((o) => ({ ...o, deadline: e.target.value }))}
                  placeholder="--deadline 60s"
                />
              </div>
            </div>

            <PreflightDiagnostics
              report={preflight}
              onPatchOptions={(patch) => setLaunchOpts((o) => ({ ...o, ...patch }))}
            />

            <div data-ground="page" className="rounded-(--radius) border border-line p-1.5">
              <Code code={preflight.cliPreview} lang="plaintext" head="copy" wrap lines={3} />
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-line pt-2">
              <Button
                kind="framed"
                label="Dry-run (--plan)"
                onPress={() => world.runOpenOrStart(launchOpts, true)}
              />
              <div className="flex items-center gap-1.5">
                <DrawerClose {...framed}>Cancel</DrawerClose>
                <Button
                  kind="commit"
                  label={launchOpts.source ? "Execute Open" : `Start Revit ${launchOpts.startYear}`}
                  refusal={
                    !preflight.ready
                      ? (preflight.issues.find((i) => i.severity === "blocker")?.headline ??
                        "Preflight blocked")
                      : null
                  }
                  onPress={() => {
                    world.runOpenOrStart(launchOpts, false);
                    setDrawerOpen(false);
                  }}
                />
              </div>
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
}
