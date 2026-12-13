import { useMemo, useState } from "react";
import { Code } from "@pe/ui/editor";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Pane, Section, Split } from "@pe/ui/pane";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@pe/ui/tactile";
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
import type {
  CatalogDocument,
  LaunchOptions,
  LiveSession,
  OpenDocument,
  RevitYear,
} from "../fixtures/types.ts";
import {
  defaultLaunchOptionsForCatalog,
  defaultStartSessionOptions,
  evaluateLaunchPreflight,
  findOpenMatch,
  type OpenNeonWorld,
} from "../state.ts";

const framed = { "data-control": "framed" } as const;

type SourceTab = "all" | "open" | "recent" | "cloud" | "template" | "local";

type TimetableEntry =
  | { kind: "group"; id: string; label: string }
  | { kind: "open"; id: string; session: LiveSession; doc: OpenDocument }
  | {
      kind: "catalog";
      id: string;
      doc: CatalogDocument;
      openIn: { session: LiveSession; document: OpenDocument } | null;
    };

type FocusSelection =
  | { kind: "catalog"; doc: CatalogDocument }
  | { kind: "open"; sessionId: string; openId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "start-empty"; year: RevitYear };

function InlineToken(p: {
  label: string;
  tone?: "caution" | "alarm" | "pea" | "done";
  damage?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger
        data-control="framed"
        data-tone={p.tone}
        data-damage={p.damage ? "" : undefined}
        className="mx-0.5 inline-flex align-baseline font-mono"
      >
        {p.label} ▾
      </PopoverTrigger>
      <PopoverContent aria-label={p.label} side="bottom" align="start">
        {p.children}
      </PopoverContent>
    </Popover>
  );
}

export function VariantATimetable(p: { world: OpenNeonWorld }) {
  const { world } = p;
  const { state } = world;

  const [tab, setTab] = useState<SourceTab>("all");
  const [focus, setFocus] = useState<FocusSelection>(() => ({
    kind: "catalog",
    doc: state.catalog[1]!, // Tower_East_MEP_R25.rvt — shows instant cloud unsynced hazard in sentence!
  }));
  const [launchOpts, setLaunchOpts] = useState<LaunchOptions>(() =>
    defaultLaunchOptionsForCatalog(state.catalog[1]!, state.sessions),
  );
  const [showCli, setShowCli] = useState(false);

  const selectCatalogDoc = (doc: CatalogDocument) => {
    const match = findOpenMatch(state.sessions, doc);
    if (match) {
      setFocus({ kind: "open", sessionId: match.session.id, openId: match.document.openId });
      setLaunchOpts(defaultLaunchOptionsForCatalog(doc, state.sessions));
      return;
    }
    setFocus({ kind: "catalog", doc });
    setLaunchOpts(defaultLaunchOptionsForCatalog(doc, state.sessions));
  };

  const selectStartEmpty = (year: RevitYear, owner: "you" | "pea" = "you") => {
    setFocus({ kind: "start-empty", year });
    setLaunchOpts({ ...defaultStartSessionOptions(year), startOwner: owner });
  };

  const patchOpts = (patch: Partial<LaunchOptions>) =>
    setLaunchOpts((prev) => ({ ...prev, ...patch }));

  // Build hierarchical nodes for @pe/ui/list
  const nodes = useMemo<readonly Node<TimetableEntry>[]>(() => {
    const openChildren: Node<TimetableEntry>[] = state.sessions.flatMap((session) =>
      session.documents.map((doc) => ({
        key: `open:${session.id}:${doc.openId}`,
        item: { kind: "open", id: `open:${session.id}:${doc.openId}`, session, doc },
      })),
    );

    const recentChildren: Node<TimetableEntry>[] = state.catalog
      .filter((d) => d.kind === "recent")
      .map((doc) => ({
        key: `cat:${doc.id}`,
        item: { kind: "catalog", id: doc.id, doc, openIn: findOpenMatch(state.sessions, doc) },
      }));

    const templateChildren: Node<TimetableEntry>[] = state.catalog
      .filter((d) => d.kind === "template")
      .map((doc) => ({
        key: `cat:${doc.id}`,
        item: { kind: "catalog", id: doc.id, doc, openIn: null },
      }));

    if (tab === "open") {
      return [
        {
          key: "grp:open",
          item: { kind: "group", id: "grp:open", label: "Open Across Live Sessions" },
          children: openChildren,
        },
      ];
    }
    if (tab === "recent") {
      return [
        {
          key: "grp:recent",
          item: {
            kind: "group",
            id: "grp:recent",
            label: "Revit Recent Documents (GUID-deduplicated)",
          },
          children: recentChildren,
        },
      ];
    }
    if (tab === "template") {
      return [
        {
          key: "grp:template",
          item: {
            kind: "group",
            id: "grp:template",
            label: "Project & Family Templates (.rte / .rft)",
          },
          children: templateChildren,
        },
      ];
    }
    return [
      {
        key: "grp:open",
        item: { kind: "group", id: "grp:open", label: "Open Now" },
        children: openChildren,
      },
      {
        key: "grp:recent",
        item: { kind: "group", id: "grp:recent", label: "Recent Models & Families" },
        children: recentChildren,
      },
      {
        key: "grp:template",
        item: { kind: "group", id: "grp:template", label: "Templates" },
        children: templateChildren,
      },
    ];
  }, [state.sessions, state.catalog, tab]);

  const activeKey =
    focus.kind === "open"
      ? `open:${focus.sessionId}:${focus.openId}`
      : focus.kind === "catalog"
        ? `cat:${focus.doc.id}`
        : null;

  const collection = useCollection<TimetableEntry>({
    nodes,
    text: (entry) => {
      if (entry.kind === "group") return entry.label;
      if (entry.kind === "open") {
        return `${entry.doc.title} ${entry.session.displayName} ${entry.session.year} ${entry.doc.persistence} ${entry.doc.path}`;
      }
      return `${entry.doc.title} ${entry.doc.savedYear} ${entry.doc.path} ${entry.doc.isCloud ? "cloud acc" : "local"} ${entry.doc.missingLinks.join(" ")}`;
    },
    selected: activeKey ? new Set([activeKey]) : new Set(),
    marks: (entry) => {
      if (entry.kind === "open" && entry.doc.holdings?.requesters.length) {
        return { damage: "requester" };
      }
      if (entry.kind === "catalog" && entry.doc.missingLinks.length > 0) {
        return { damage: `${entry.doc.missingLinks.length} links missing` };
      }
      return {};
    },
    onPick: (key) => {
      const findNode = (list: readonly Node<TimetableEntry>[]): TimetableEntry | null => {
        for (const n of list) {
          if (n.key === key) return n.item;
          if (n.children) {
            const inner = findNode(n.children);
            if (inner) return inner;
          }
        }
        return null;
      };
      const hit = findNode(nodes);
      if (!hit || hit.kind === "group") return;
      if (hit.kind === "open") {
        setFocus({ kind: "open", sessionId: hit.session.id, openId: hit.doc.openId });
      } else {
        selectCatalogDoc(hit.doc);
      }
    },
  });

  const selectedSession =
    focus.kind === "session"
      ? (state.sessions.find((s) => s.id === focus.sessionId) ?? null)
      : focus.kind === "open"
        ? (state.sessions.find((s) => s.id === focus.sessionId) ?? null)
        : null;

  const selectedOpenDoc =
    focus.kind === "open" && selectedSession
      ? (selectedSession.documents.find((d) => d.openId === focus.openId) ?? null)
      : null;

  const preflight = useMemo(
    () => evaluateLaunchPreflight(state, launchOpts, focus.kind === "catalog" ? focus.doc : null),
    [state, launchOpts, focus],
  );

  const selectedAcq =
    (selectedSession?.acquisitionId
      ? state.acquisitions.find((a) => a.id === selectedSession.acquisitionId)
      : null) ??
    (selectedOpenDoc?.acquisitionId
      ? state.acquisitions.find((a) => a.id === selectedOpenDoc.acquisitionId)
      : null);

  const targetSummaryLabel =
    launchOpts.targetMode === "auto"
      ? preflight.resolvedTarget.kind === "reuse"
        ? `reuse ${preflight.resolvedTarget.session.displayName} (${preflight.resolvedTarget.session.year})`
        : preflight.resolvedTarget.kind === "start"
          ? `start new Revit ${preflight.resolvedTarget.year}`
          : "auto target"
      : launchOpts.targetMode === "start-new"
        ? `new Revit ${launchOpts.startYear}${launchOpts.startOwner === "pea" ? " (Pea BG)" : ""}`
        : `session ${state.sessions.find((s) => s.id === launchOpts.targetSessionId)?.displayName ?? "?"}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top Engine Track Strip — compact live railway tracks of running Revits */}
      <header
        data-ground="recess"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-gutter py-1.5"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="caps mr-1 font-mono text-ink-2">Engines</span>
          {state.sessions.map((s) => {
            const isSelected = focus.kind === "session" && focus.sessionId === s.id;
            const blocked = !!s.dialog || s.health === "boot-blocked";
            const foreign = !s.execution.allowed;
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={isSelected}
                data-damage={blocked ? "" : undefined}
                onClick={() => setFocus({ kind: "session", sessionId: s.id })}
                className="inline-flex items-center gap-1.5 rounded-(--radius) border border-line-2 bg-(--page) px-2 py-0.5 text-small hover:bg-(--hover)"
              >
                <span className="font-mono font-strong">{s.year}</span>
                <span className="max-w-36 truncate">{s.displayName}</span>
                {s.owner === "pea" && (
                  <span data-tone="pea" className="font-mono text-[11px]">
                    pea·bg
                  </span>
                )}
                {s.custody === "observed" && (
                  <span className="font-mono text-[11px] text-ink-2">icon</span>
                )}
                {foreign && (
                  <span data-tone="caution" className="font-mono text-[11px]">
                    refused
                  </span>
                )}
                {blocked && (
                  <span data-tone="alarm" className="font-mono font-strong text-[11px]">
                    MODAL!
                  </span>
                )}
                <span className="font-mono text-ink-2">[{s.documents.length}]</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          <Menu
            onAction={(val: string) => {
              if (val.startsWith("start:")) {
                const [, yr, owner] = val.split(":");
                selectStartEmpty(Number(yr) as RevitYear, (owner as "you" | "pea") || "you");
              }
            }}
          >
            <MenuTrigger {...framed}>+ Start Revit ▾</MenuTrigger>
            <MenuContent align="end">
              <MenuGroup>
                <MenuGroupLabel>Foreground Session</MenuGroupLabel>
                {state.installedYears.map((yr) => (
                  <MenuItem key={yr} value={`start:${yr}:you`}>
                    Revit {yr} {yr === 2026 ? "(private add-ins)" : "(standard)"}
                  </MenuItem>
                ))}
              </MenuGroup>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>Pea Background</MenuGroupLabel>
                <MenuItem value="start:2025:pea">Revit 2025 (headless Pea)</MenuItem>
                <MenuItem value="start:2026:pea">Revit 2026 (headless Pea · private)</MenuItem>
              </MenuGroup>
            </MenuContent>
          </Menu>
          <ReceiptDrawerButton receipts={state.receipts} />
          <Button kind="quiet" label="Reset demo" onPress={world.resetDemoWorld} />
        </div>
      </header>

      <LiveOutcomeBanner outcome={world.lastOutcome} />

      <div className="flex min-h-0 flex-1">
        <Split
          id="open-neon-a-split"
          axis="row"
          sized={{ side: "end", px: 460, max: 620 }}
          startSide={{ floor: 360 }}
          endSide={{ floor: 360 }}
          start={
            <Pane
              id="timetable"
              title="Documents Timetable"
              help="Open models, GUID-deduplicated recents, Autodesk Cloud, templates, and direct paths"
              scroll={tab === "cloud" || tab === "local" ? "auto" : "clip"}
              body={tab === "cloud" || tab === "local" ? "inset" : "flush"}
              actions={
                <Switcher
                  label="Document source"
                  value={tab}
                  options={[
                    { value: "all", label: "All" },
                    {
                      value: "open",
                      label: `Open (${state.sessions.reduce((n, s) => n + s.documents.length, 0)})`,
                    },
                    { value: "recent", label: "Recents" },
                    { value: "cloud", label: "ACC Cloud" },
                    { value: "template", label: "Templates" },
                    { value: "local", label: "Path" },
                  ]}
                  onChange={setTab}
                />
              }
            >
              {tab === "cloud" ? (
                <CloudBrowser
                  docs={state.catalog}
                  selectedId={focus.kind === "catalog" ? focus.doc.id : null}
                  onSelect={selectCatalogDoc}
                />
              ) : tab === "local" ? (
                <LocalPathForm onPickPath={selectCatalogDoc} />
              ) : (
                <List
                  of={collection}
                  label="Documents timetable"
                  search={{
                    label: "Filter models, families, paths, or years",
                    placeholder: "Press / to filter models, years, cloud, paths…",
                  }}
                  row={(entry) => {
                    if (entry.kind === "group") {
                      return { title: entry.label };
                    }
                    if (entry.kind === "open") {
                      const { doc, session } = entry;
                      return {
                        lead: (
                          <Chip tone={session.owner === "pea" ? "pea" : undefined}>
                            {session.year}
                          </Chip>
                        ),
                        title: (
                          <span className={doc.isModified ? "font-strong" : undefined}>
                            {doc.title}
                            {doc.isModified ? " •" : ""}
                          </span>
                        ),
                        sub: `${session.displayName} · ${doc.persistence}${doc.isDetached ? " · detached" : ""}`,
                        meta: doc.holdings?.requesters.length
                          ? `${doc.holdings.requesters.length} req`
                          : doc.savedNotSynced
                            ? "not synced"
                            : doc.isModified
                              ? "unsaved"
                              : "clean",
                        trail: (
                          <Chip tone={session.owner === "pea" ? "pea" : "done"}>
                            {session.owner === "pea" ? "pea copy" : "open"}
                          </Chip>
                        ),
                      };
                    }
                    const { doc, openIn } = entry;
                    return {
                      lead: <Chip>{doc.savedYear}</Chip>,
                      title: doc.title,
                      sub: doc.isCloud
                        ? `${doc.cloudLocation?.hub ?? "ACC"} / ${doc.cloudLocation?.project ?? "Cloud"}`
                        : doc.path,
                      meta: doc.lastOpenedLabel,
                      trail: openIn ? (
                        <Chip tone="done">open · {openIn.session.year}</Chip>
                      ) : doc.unsyncedLocalCache ? (
                        <Chip tone="caution">{doc.unsyncedLocalCache.editCount} unsynced</Chip>
                      ) : doc.missingLinks.length > 0 ? (
                        <Chip tone="alarm">{doc.missingLinks.length} missing links</Chip>
                      ) : doc.isCloud ? (
                        <Chip>cld://</Chip>
                      ) : doc.kind === "template" ? (
                        <Chip>{doc.templateFamilyType}</Chip>
                      ) : undefined,
                    };
                  }}
                />
              )}
            </Pane>
          }
          end={
            <Pane
              id="ticket"
              ground="artifact"
              title={
                focus.kind === "session" && selectedSession
                  ? `Session · ${selectedSession.displayName}`
                  : focus.kind === "open" && selectedOpenDoc
                    ? `Live Document · ${selectedOpenDoc.title}`
                    : "Launch Ticket"
              }
              help="Inspect and launch using the tactile sentence — only active or hazard-required SDK flags appear until requested"
              actions={
                (focus.kind === "catalog" || focus.kind === "start-empty") && (
                  <Button
                    kind="quiet"
                    label={showCli ? "Hide CLI" : "CLI preview"}
                    onPress={() => setShowCli((v) => !v)}
                  />
                )
              }
            >
              {/* Mode 1: Session Control Sheet */}
              {focus.kind === "session" && selectedSession && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="text-title">{selectedSession.displayName}</strong>
                        <Chip>{selectedSession.year}</Chip>
                        <Chip>PID {selectedSession.pid}</Chip>
                        <Chip
                          tone={
                            selectedSession.custody === "foreign-refused"
                              ? "alarm"
                              : selectedSession.custody === "observed"
                                ? "caution"
                                : "done"
                          }
                        >
                          {selectedSession.custody}
                        </Chip>
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-ink-2">
                        {selectedSession.posture} · {selectedSession.payload} ·{" "}
                        {selectedSession.quarantine ? "private add-ins" : "all add-ins"} ·{" "}
                        {selectedSession.memoryMb} MB · up {selectedSession.uptimeLabel}
                      </p>
                    </div>
                  </div>

                  {!selectedSession.execution.allowed && (
                    <div data-damage="" className="rounded-(--radius) p-2.5">
                      <div className="flex items-center gap-1.5">
                        <Chip tone="alarm">{selectedSession.execution.code}</Chip>
                        <strong>Read-only census row (execution refused)</strong>
                      </div>
                      <p className="mt-1 text-ink-2">{selectedSession.execution.detail}</p>
                    </div>
                  )}

                  {selectedSession.dialog && (
                    <DialogPeekPanel
                      session={selectedSession}
                      dialog={selectedSession.dialog}
                      onPressButton={world.pressDialogButton}
                      onDismiss={world.dismissDialog}
                    />
                  )}

                  {selectedAcq && (
                    <PeaAcquisitionCard
                      acquisition={selectedAcq}
                      onHandover={world.handoverAcquisition}
                      onCleanup={world.cleanupAcquisition}
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedSession.reloadCapable && (
                      <>
                        <Button
                          kind="framed"
                          label="Hot Reload"
                          onPress={() => world.hotReloadSession(selectedSession.id, false)}
                        />
                        <Button
                          kind="quiet"
                          label="Cold Restart"
                          onPress={() => world.hotReloadSession(selectedSession.id, true)}
                        />
                      </>
                    )}
                    <StopResetPopover
                      session={selectedSession}
                      mode="reset"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                    <StopResetPopover
                      session={selectedSession}
                      mode="stop"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                  </div>

                  <Section
                    label="Open documents in this session"
                    aside={<span className="font-mono">{selectedSession.documents.length}</span>}
                  >
                    {selectedSession.documents.length === 0 ? (
                      <p className="text-ink-2">
                        {selectedSession.queuedOp
                          ? `Queued: ${selectedSession.queuedOp}`
                          : "No documents open in this Revit process."}
                      </p>
                    ) : (
                      <div className="flex flex-col border-t border-line">
                        {selectedSession.documents.map((doc) => (
                          <button
                            key={doc.openId}
                            type="button"
                            onClick={() =>
                              setFocus({
                                kind: "open",
                                sessionId: selectedSession.id,
                                openId: doc.openId,
                              })
                            }
                            className="flex items-center justify-between gap-2 border-b border-line py-1.5 text-left hover:bg-(--hover)"
                          >
                            <div className="min-w-0">
                              <div className="truncate font-strong">
                                {doc.title}
                                {doc.isModified ? " •" : ""}
                              </div>
                              <div className="font-mono text-[11px] text-ink-2">
                                {doc.persistence} · {doc.openId}
                              </div>
                            </div>
                            <span className="font-mono text-ink-2">inspect →</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </Section>
                </div>
              )}

              {/* Mode 2: Live Open Document Folio */}
              {focus.kind === "open" && selectedSession && selectedOpenDoc && (
                <div className="flex flex-col gap-3">
                  <div className="border-b border-line pb-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-title">{selectedOpenDoc.title}</strong>
                      <Chip tone="done">Open</Chip>
                      <Chip>{selectedOpenDoc.persistence}</Chip>
                      {selectedOpenDoc.isDetached && <Chip tone="caution">detached</Chip>}
                      {selectedOpenDoc.isModified && <Chip tone="caution">modified</Chip>}
                    </div>
                    <p className="mt-1 break-all font-mono text-[11px] text-ink-2">
                      {selectedOpenDoc.path}
                    </p>
                    <p className="mt-1 text-ink-2">
                      Held by{" "}
                      <button
                        type="button"
                        onClick={() => setFocus({ kind: "session", sessionId: selectedSession.id })}
                        className="font-mono underline"
                      >
                        {selectedSession.displayName}
                      </button>{" "}
                      (Revit {selectedSession.year} · PID {selectedSession.pid} ·{" "}
                      {selectedSession.custody})
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      kind="commit"
                      label="Focus in Revit"
                      onPress={() =>
                        world.runOpenOrStart({
                          ...defaultLaunchOptionsForCatalog(
                            state.catalog.find((c) => c.title === selectedOpenDoc.title) ?? {
                              id: selectedOpenDoc.openId,
                              title: selectedOpenDoc.title,
                              path: selectedOpenDoc.path,
                              selector: selectedOpenDoc.selector,
                              kind: "recent",
                              isFamily: selectedOpenDoc.isFamily,
                              isCloud: selectedOpenDoc.persistence === "cloud",
                              isWorkshared: selectedOpenDoc.isWorkshared,
                              savedYear: selectedOpenDoc.savedYear,
                              lastOpenedLabel: "Open",
                              cloudIdentityKey: selectedOpenDoc.cloudMeta
                                ? `${selectedOpenDoc.cloudMeta.region}:${selectedOpenDoc.cloudMeta.projectGuid}:${selectedOpenDoc.cloudMeta.modelGuid}`
                                : null,
                              unsyncedLocalCache: null,
                              missingLinks: [],
                            },
                            state.sessions,
                          ),
                          reload: false,
                        })
                      }
                    />
                    {selectedOpenDoc.isWorkshared && !selectedOpenDoc.isDetached && (
                      <Button
                        kind="framed"
                        label="Reload Latest"
                        refusal={
                          !selectedSession.execution.allowed
                            ? (selectedSession.execution.code ?? "Foreign session")
                            : null
                        }
                        onPress={() =>
                          world.reloadDocument(selectedSession.id, selectedOpenDoc.openId)
                        }
                      />
                    )}
                    <SaveSyncPopover
                      session={selectedSession}
                      doc={selectedOpenDoc}
                      onSave={world.saveDocument}
                    />
                    <CloseDocPopover
                      session={selectedSession}
                      doc={selectedOpenDoc}
                      onClose={(sid, oid, u, r) => {
                        world.closeDocument(sid, oid, u, r);
                        setFocus({ kind: "session", sessionId: sid });
                      }}
                    />
                  </div>

                  {selectedAcq && (
                    <PeaAcquisitionCard
                      acquisition={selectedAcq}
                      onHandover={world.handoverAcquisition}
                      onCleanup={(id, u) => {
                        world.cleanupAcquisition(id, u);
                        setFocus({ kind: "catalog", doc: state.catalog[1]! });
                      }}
                    />
                  )}

                  <Section label="Workshared holdings & sync state">
                    <HoldingsSummary doc={selectedOpenDoc} />
                  </Section>
                </div>
              )}

              {/* Mode 3: Interactive Launch Sentence Ticket (Closed Doc or Empty Revit) */}
              {(focus.kind === "catalog" || focus.kind === "start-empty") && (
                <div className="flex flex-col gap-3">
                  {/* The Tactile Fill-in-the-Blank Launch Sentence */}
                  <div
                    data-ground="page"
                    className="rounded-(--radius) border border-line-2 p-3 leading-7 shadow-(--shadow-raised)"
                  >
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="caps font-mono text-ink-2">Launch Sentence</span>
                      <Chip tone={preflight.ready ? "done" : "alarm"}>
                        {preflight.ready ? "ready" : "decision needed"}
                      </Chip>
                    </div>

                    <div className="text-prose leading-8">
                      {launchOpts.source ? (
                        <>
                          {launchOpts.isTemplate ? "Create from " : "Open "}
                          <strong className="font-mono">{launchOpts.sourceTitle}</strong>{" "}
                          <span className="text-ink-2">
                            ({launchOpts.savedYear}
                            {launchOpts.isCloud
                              ? " · cloud"
                              : launchOpts.isWorkshared
                                ? " · workshared"
                                : ""}
                            )
                          </span>{" "}
                          into{" "}
                        </>
                      ) : (
                        <>Start empty Revit </>
                      )}

                      {/* Target Engine Token */}
                      <InlineToken label={targetSummaryLabel}>
                        <div className="flex flex-col gap-2">
                          <span className="caps text-ink-2">Target Revit Engine</span>
                          <Switcher
                            label="Target mode"
                            value={launchOpts.targetMode}
                            options={[
                              { value: "auto", label: "Smart auto" },
                              { value: "session", label: "Specific live" },
                              { value: "start-new", label: "Start new" },
                            ]}
                            onChange={(m) =>
                              patchOpts({
                                targetMode: m,
                                targetSessionId:
                                  m === "session"
                                    ? (launchOpts.targetSessionId ?? state.sessions[0]?.id ?? null)
                                    : launchOpts.targetSessionId,
                              })
                            }
                          />
                          {launchOpts.targetMode === "session" && (
                            <div className="flex flex-col gap-1 border-t border-line pt-1.5">
                              {state.sessions.map((s) => (
                                <button
                                  key={s.id}
                                  type="button"
                                  aria-selected={launchOpts.targetSessionId === s.id}
                                  onClick={() => patchOpts({ targetSessionId: s.id })}
                                  className="flex items-center justify-between gap-2 rounded-(--radius) px-1.5 py-1 text-left hover:bg-(--hover)"
                                >
                                  <span className="truncate font-mono">
                                    {s.year} · {s.displayName}
                                  </span>
                                  <Chip
                                    tone={
                                      !s.execution.allowed
                                        ? "alarm"
                                        : s.dialog
                                          ? "caution"
                                          : s.owner === "pea"
                                            ? "pea"
                                            : undefined
                                    }
                                  >
                                    {!s.execution.allowed
                                      ? "foreign"
                                      : s.dialog
                                        ? "modal"
                                        : s.owner}
                                  </Chip>
                                </button>
                              ))}
                            </div>
                          )}
                          {launchOpts.targetMode === "start-new" && (
                            <div className="flex flex-col gap-2 border-t border-line pt-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-ink-2">Year</span>
                                <Switcher
                                  label="Revit year"
                                  value={String(launchOpts.startYear)}
                                  options={state.installedYears.map((y) => ({
                                    value: String(y),
                                    label: String(y),
                                  }))}
                                  onChange={(y) =>
                                    patchOpts({
                                      startYear: Number(y) as RevitYear,
                                      startAllAddins: Number(y) !== 2026,
                                    })
                                  }
                                />
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-ink-2">Owner</span>
                                <Switcher
                                  label="Session owner"
                                  value={launchOpts.startOwner}
                                  options={[
                                    { value: "you", label: "Foreground (you)" },
                                    { value: "pea", label: "Background (Pea)" },
                                  ]}
                                  onChange={(o) =>
                                    patchOpts({
                                      startOwner: o,
                                      windowMode: o === "pea" ? "headless" : "windowed",
                                    })
                                  }
                                />
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-ink-2">Add-ins</span>
                                <Switcher
                                  label="Add-in isolation"
                                  value={launchOpts.startAllAddins ? "all" : "private"}
                                  options={[
                                    { value: "private", label: "Private" },
                                    { value: "all", label: "All add-ins" },
                                  ]}
                                  onChange={(v) => patchOpts({ startAllAddins: v === "all" })}
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      </InlineToken>

                      {launchOpts.source && (
                        <>
                          {" "}
                          as{" "}
                          <InlineToken label={launchOpts.windowMode}>
                            <div className="flex flex-col gap-1.5">
                              <span className="caps text-ink-2">Window Mode (--window)</span>
                              <Switcher
                                label="Window mode"
                                value={launchOpts.windowMode}
                                options={[
                                  { value: "windowed", label: "Windowed" },
                                  { value: "headless", label: "Headless" },
                                ]}
                                onChange={(w) => patchOpts({ windowMode: w })}
                              />
                            </div>
                          </InlineToken>
                        </>
                      )}

                      {/* Hazard-triggered Cloud Unsynced Clause */}
                      {launchOpts.isCloud &&
                        !launchOpts.isTemplate &&
                        launchOpts.startOwner !== "pea" && (
                          <>
                            {", unsynced local cache: "}
                            <InlineToken
                              label={
                                launchOpts.unsynced === "unset"
                                  ? "choose keep / discard !"
                                  : `--unsynced ${launchOpts.unsynced}`
                              }
                              tone={
                                launchOpts.unsynced === "unset"
                                  ? "alarm"
                                  : launchOpts.unsynced === "discard"
                                    ? "caution"
                                    : undefined
                              }
                              damage={launchOpts.unsynced === "unset"}
                            >
                              <div className="flex flex-col gap-2">
                                <span className="caps text-ink-2">
                                  Cloud Unsynced Policy (required)
                                </span>
                                <p className="text-ink-2">
                                  Cloud opens never pick a silent default. Keep retains local saved
                                  edits; discard pulls fresh from ACC.
                                </p>
                                <Switcher
                                  label="Unsynced cloud cache"
                                  value={
                                    launchOpts.unsynced === "unset" ? "keep" : launchOpts.unsynced
                                  }
                                  options={[
                                    { value: "keep", label: "Keep local" },
                                    { value: "discard", label: "Discard & pull latest" },
                                  ]}
                                  onChange={(u) => patchOpts({ unsynced: u })}
                                />
                              </div>
                            </InlineToken>
                          </>
                        )}

                      {/* Active optional SDK clauses snapped into the sentence */}
                      {launchOpts.detach && (
                        <>
                          {", "}
                          <InlineToken label="detached (keep worksets)" tone="caution">
                            <Button
                              kind="framed"
                              label="Remove --detach"
                              onPress={() => patchOpts({ detach: false })}
                            />
                          </InlineToken>
                        </>
                      )}
                      {launchOpts.upgrade && (
                        <>
                          {", "}
                          <InlineToken label="in-memory --upgrade" tone="caution">
                            <Button
                              kind="framed"
                              label="Remove --upgrade"
                              onPress={() => patchOpts({ upgrade: false })}
                            />
                          </InlineToken>
                        </>
                      )}
                      {(launchOpts.links === "allow" ||
                        (focus.kind === "catalog" && focus.doc.missingLinks.length > 0)) && (
                        <>
                          {", missing links: "}
                          <InlineToken
                            label={`--links ${launchOpts.links}`}
                            tone={launchOpts.links === "refuse" ? "alarm" : "caution"}
                            damage={
                              launchOpts.links === "refuse" &&
                              focus.kind === "catalog" &&
                              focus.doc.missingLinks.length > 0
                            }
                          >
                            <Switcher
                              label="Missing links"
                              value={launchOpts.links}
                              options={[
                                { value: "refuse", label: "Refuse (safe)" },
                                { value: "allow", label: "Allow & report" },
                              ]}
                              onChange={(l) => patchOpts({ links: l })}
                            />
                          </InlineToken>
                        </>
                      )}
                      {launchOpts.waitMode === "no-wait" && (
                        <>
                          {", "}
                          <InlineToken label="--no-wait">
                            <Button
                              kind="framed"
                              label="Switch back to --wait"
                              onPress={() => patchOpts({ waitMode: "wait" })}
                            />
                          </InlineToken>
                        </>
                      )}
                      {launchOpts.devLane && (
                        <>
                          {", checkout "}
                          <InlineToken label={`--project ${launchOpts.devProject}`}>
                            <div className="flex flex-col gap-2">
                              <Input
                                aria-label="Checkout project"
                                value={launchOpts.devProject}
                                onChange={(e) => patchOpts({ devProject: e.target.value })}
                              />
                              <label className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={launchOpts.devDevtools}
                                  onChange={(e) => patchOpts({ devDevtools: e.target.checked })}
                                />
                                --devtools (WebView2 loopback)
                              </label>
                              <label className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={launchOpts.devSnapshot}
                                  onChange={(e) => patchOpts({ devSnapshot: e.target.checked })}
                                />
                                --snapshot (independent build, no HR)
                              </label>
                            </div>
                          </InlineToken>
                        </>
                      )}
                      {"."}
                    </div>

                    {/* Snap-in SDK Flag Chips (Progressive disclosure — no checkbox wall!) */}
                    <div className="mt-2.5 flex flex-wrap items-center gap-1 border-t border-line pt-2">
                      <span className="mr-1 font-mono text-[11px] text-ink-mute">+ flag:</span>
                      {launchOpts.source && !launchOpts.isCloud && !launchOpts.isTemplate && (
                        <Button
                          kind="quiet"
                          pressed={launchOpts.detach}
                          label="--detach"
                          onPress={() => patchOpts({ detach: !launchOpts.detach })}
                        />
                      )}
                      {launchOpts.source && !launchOpts.isTemplate && (
                        <Button
                          kind="quiet"
                          pressed={launchOpts.upgrade}
                          label="--upgrade"
                          onPress={() => patchOpts({ upgrade: !launchOpts.upgrade })}
                        />
                      )}
                      {launchOpts.source && (
                        <Button
                          kind="quiet"
                          pressed={launchOpts.links === "allow"}
                          label="--links allow"
                          onPress={() =>
                            patchOpts({ links: launchOpts.links === "allow" ? "refuse" : "allow" })
                          }
                        />
                      )}
                      <Button
                        kind="quiet"
                        pressed={launchOpts.startAllAddins}
                        label="--all-addins"
                        onPress={() => patchOpts({ startAllAddins: !launchOpts.startAllAddins })}
                      />
                      <Button
                        kind="quiet"
                        pressed={launchOpts.waitMode === "no-wait"}
                        label="--no-wait"
                        onPress={() =>
                          patchOpts({
                            waitMode: launchOpts.waitMode === "no-wait" ? "wait" : "no-wait",
                          })
                        }
                      />
                      <Button
                        kind="quiet"
                        pressed={launchOpts.devLane}
                        label="dev checkout"
                        onPress={() => patchOpts({ devLane: !launchOpts.devLane })}
                      />
                      <Popover>
                        <PopoverTrigger data-control="quiet">--id / --deadline ▾</PopoverTrigger>
                        <PopoverContent
                          aria-label="Session ID and deadline"
                          side="top"
                          align="start"
                        >
                          <div className="flex flex-col gap-2">
                            <span className="caps text-ink-2">Session Name & Bridge Budget</span>
                            <Input
                              aria-label="Session id"
                              value={launchOpts.startSessionName}
                              onChange={(e) => patchOpts({ startSessionName: e.target.value })}
                              placeholder="--id custom-session-name"
                            />
                            <Input
                              aria-label="Deadline duration"
                              value={launchOpts.deadline}
                              onChange={(e) => patchOpts({ deadline: e.target.value })}
                              placeholder="--deadline 60s"
                            />
                          </div>
                        </PopoverContent>
                      </Popover>
                    </div>
                  </div>

                  {/* Preflight hazards & one-click fixes */}
                  <PreflightDiagnostics report={preflight} onPatchOptions={patchOpts} />

                  {/* Execution Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      kind="framed"
                      label="Dry-run (--plan)"
                      hint="Verify session eligibility and print exact steps without mutating Revit"
                      onPress={() => world.runOpenOrStart(launchOpts, true)}
                    />
                    <Button
                      kind="commit"
                      label={
                        !launchOpts.source
                          ? `Start Revit ${launchOpts.startYear}`
                          : preflight.resolvedTarget.kind === "reuse"
                            ? `Open in ${preflight.resolvedTarget.session.displayName}`
                            : `Start Revit ${launchOpts.startYear} & Open`
                      }
                      refusal={
                        !preflight.ready
                          ? (preflight.issues.find((i) => i.severity === "blocker")?.headline ??
                            "Blocked by preflight")
                          : null
                      }
                      onPress={() => world.runOpenOrStart(launchOpts, false)}
                    />
                  </div>

                  {showCli && (
                    <div data-ground="page" className="rounded-(--radius) border border-line p-1.5">
                      <Code
                        code={preflight.cliPreview}
                        lang="plaintext"
                        title="pe-revit CLI"
                        wrap
                        lines={4}
                      />
                    </div>
                  )}
                </div>
              )}
            </Pane>
          }
        />
      </div>
    </div>
  );
}
