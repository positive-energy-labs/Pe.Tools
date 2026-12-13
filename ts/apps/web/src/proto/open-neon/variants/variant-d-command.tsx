import { useMemo, useState } from "react";
import { Code } from "@pe/ui/editor";
import { Grid, type GridBand, type GridCellData, type GridColumn } from "@pe/ui/grid";
import { Pane, Section, Split } from "@pe/ui/pane";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Input } from "@pe/ui/write";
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
  type OpenNeonWorld,
} from "../state.ts";

interface BlotterRow {
  readonly id: string;
  readonly kind: "doc" | "session-only";
  readonly session: LiveSession;
  readonly doc: OpenDocument | null;
}

const FLAG_TOKENS = [
  { id: "detach", label: "--detach" },
  { id: "upgrade", label: "--upgrade" },
  { id: "unsynced:keep", label: "--unsynced keep" },
  { id: "unsynced:discard", label: "--unsynced discard" },
  { id: "links:allow", label: "--links allow" },
  { id: "headless", label: "--window headless" },
  { id: "year:2026", label: "--year 2026" },
  { id: "owner:pea", label: "--background (Pea)" },
  { id: "all-addins", label: "--all-addins" },
  { id: "no-wait", label: "--no-wait" },
  { id: "dev", label: "--project Pe.App" },
] as const;

export function VariantDCommandLedger(p: { world: OpenNeonWorld }) {
  const { world } = p;
  const { state } = world;

  const [comboVal, setComboVal] = useState<string | null>(`cat:${state.catalog[2]!.id}`);
  const [selectedCatalog, setSelectedCatalog] = useState<CatalogDocument | null>(state.catalog[2]!);
  const [launchOpts, setLaunchOpts] = useState<LaunchOptions>(() =>
    defaultLaunchOptionsForCatalog(state.catalog[2]!, state.sessions),
  );
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [customPathMode, setCustomPathMode] = useState(false);
  const [customPath, setCustomPath] = useState("C:\\Projects\\Campus\\Plant_Room_R26.rvt");

  const patchOpts = (patch: Partial<LaunchOptions>) =>
    setLaunchOpts((prev) => ({ ...prev, ...patch }));

  const onSelectCommandItem = (val: string | null) => {
    setComboVal(val);
    if (!val) return;
    if (val.startsWith("start:")) {
      const [, yr, owner] = val.split(":");
      setSelectedCatalog(null);
      setCustomPathMode(false);
      setLaunchOpts({
        ...defaultStartSessionOptions(Number(yr) as RevitYear),
        startOwner: (owner as "you" | "pea") || "you",
      });
      return;
    }
    if (val === "custom:path") {
      setCustomPathMode(true);
      setSelectedCatalog(null);
      const title = customPath.split(/[\\/]/).pop() || customPath;
      setLaunchOpts({
        ...defaultStartSessionOptions(2025),
        source: customPath,
        sourceTitle: title,
        targetMode: "auto",
      });
      return;
    }
    if (val.startsWith("cat:")) {
      const id = val.slice(4);
      const doc = state.catalog.find((c) => c.id === id);
      if (doc) {
        setCustomPathMode(false);
        setSelectedCatalog(doc);
        setLaunchOpts(defaultLaunchOptionsForCatalog(doc, state.sessions));
      }
    }
  };

  const toggleToken = (tokenId: (typeof FLAG_TOKENS)[number]["id"]) => {
    if (tokenId === "detach") patchOpts({ detach: !launchOpts.detach });
    else if (tokenId === "upgrade") patchOpts({ upgrade: !launchOpts.upgrade });
    else if (tokenId === "unsynced:keep")
      patchOpts({ unsynced: launchOpts.unsynced === "keep" ? "unset" : "keep" });
    else if (tokenId === "unsynced:discard")
      patchOpts({ unsynced: launchOpts.unsynced === "discard" ? "unset" : "discard" });
    else if (tokenId === "links:allow")
      patchOpts({ links: launchOpts.links === "allow" ? "refuse" : "allow" });
    else if (tokenId === "headless")
      patchOpts({ windowMode: launchOpts.windowMode === "headless" ? "windowed" : "headless" });
    else if (tokenId === "year:2026")
      patchOpts(
        launchOpts.targetMode === "start-new" && launchOpts.startYear === 2026
          ? { targetMode: "auto", startYear: launchOpts.savedYear }
          : {
              targetMode: "start-new",
              startYear: 2026,
              targetSessionId: null,
              startAllAddins: false,
            },
      );
    else if (tokenId === "owner:pea")
      patchOpts(
        launchOpts.startOwner === "pea"
          ? { startOwner: "you", windowMode: "windowed" }
          : { startOwner: "pea", targetMode: "start-new", windowMode: "headless" },
      );
    else if (tokenId === "all-addins") patchOpts({ startAllAddins: !launchOpts.startAllAddins });
    else if (tokenId === "no-wait")
      patchOpts({ waitMode: launchOpts.waitMode === "no-wait" ? "wait" : "no-wait" });
    else if (tokenId === "dev") patchOpts({ devLane: !launchOpts.devLane });
  };

  const isTokenActive = (tokenId: (typeof FLAG_TOKENS)[number]["id"]): boolean => {
    if (tokenId === "detach") return launchOpts.detach;
    if (tokenId === "upgrade") return launchOpts.upgrade;
    if (tokenId === "unsynced:keep") return launchOpts.unsynced === "keep";
    if (tokenId === "unsynced:discard") return launchOpts.unsynced === "discard";
    if (tokenId === "links:allow") return launchOpts.links === "allow";
    if (tokenId === "headless") return launchOpts.windowMode === "headless";
    if (tokenId === "year:2026")
      return launchOpts.targetMode === "start-new" && launchOpts.startYear === 2026;
    if (tokenId === "owner:pea") return launchOpts.startOwner === "pea";
    if (tokenId === "all-addins") return launchOpts.startAllAddins;
    if (tokenId === "no-wait") return launchOpts.waitMode === "no-wait";
    if (tokenId === "dev") return launchOpts.devLane;
    return false;
  };

  const preflight = useMemo(
    () => evaluateLaunchPreflight(state, launchOpts, selectedCatalog),
    [state, launchOpts, selectedCatalog],
  );

  // Build unified Signal Blotter rows for @pe/ui/grid
  const blotterRows = useMemo<readonly BlotterRow[]>(() => {
    const out: BlotterRow[] = [];
    for (const s of state.sessions) {
      if (s.documents.length === 0) {
        out.push({ id: `sess:${s.id}`, kind: "session-only", session: s, doc: null });
      } else {
        for (const doc of s.documents) {
          out.push({ id: `doc:${s.id}:${doc.openId}`, kind: "doc", session: s, doc });
        }
      }
    }
    return out;
  }, [state.sessions]);

  const activeRow =
    blotterRows.find((r) => r.id === activeRowId) ??
    blotterRows.find((r) => !!r.session.dialog) ??
    blotterRows[0] ??
    null;

  const columns = useMemo<readonly GridColumn<BlotterRow>[]>(
    () => [
      { key: "subject", label: "Document / Session", width: 230, pinned: true, editable: false },
      { key: "year", label: "Year", width: 64, editable: false },
      { key: "session", label: "Engine", width: 155, editable: false },
      { key: "custody", label: "Custody", width: 115, editable: false },
      { key: "posture", label: "Posture / Add-ins", width: 128, editable: false },
      { key: "persistence", label: "Persistence", width: 105, editable: false },
      { key: "unsaved", label: "Unsaved / Sync", width: 130, editable: false },
      { key: "holdings", label: "Borrows / Δ", width: 120, editable: false },
      { key: "hazard", label: "Hazard / Status", width: 185, editable: false },
    ],
    [],
  );

  const bands = useMemo<readonly GridBand[]>(
    () => [
      { key: "id", from: 0, to: 1, node: "Subject" },
      { key: "engine", from: 2, to: 4, node: "Revit Engine & Custody" },
      { key: "state", from: 5, to: 7, node: "Document & Holdings" },
      { key: "signal", from: 8, to: 8, node: "Signal" },
    ],
    [],
  );

  const getCell = (row: BlotterRow, col: GridColumn<BlotterRow>): GridCellData => {
    const { session, doc } = row;
    if (col.key === "subject") {
      return {
        value: doc ? `${doc.title}${doc.isModified ? " •" : ""}` : `${session.displayName} (empty)`,
        stagedBy: session.owner === "pea" ? "pea" : undefined,
        hint: doc ? doc.path : session.descriptorPath,
      };
    }
    if (col.key === "year") return { value: String(session.year) };
    if (col.key === "session") {
      return {
        value: `${session.displayName} (${session.pid})`,
        stagedBy: session.owner === "pea" ? "pea" : undefined,
      };
    }
    if (col.key === "custody") {
      return {
        value: session.custody,
        drift: !session.execution.allowed
          ? {
              value: session.execution.code ?? "refused",
              label: session.execution.code ?? "refused",
            }
          : null,
      };
    }
    if (col.key === "posture") {
      return {
        value: `${session.posture === "background" ? "BG" : "FG"} · ${session.quarantine ? "private" : "all"}`,
      };
    }
    if (col.key === "persistence") {
      return { value: doc ? `${doc.persistence}${doc.isDetached ? " (det)" : ""}` : "—" };
    }
    if (col.key === "unsaved") {
      if (!doc) return { value: "—" };
      const text = doc.isModified
        ? doc.savedNotSynced
          ? "unsaved + unsynced"
          : "unsaved"
        : doc.savedNotSynced
          ? "saved · unsynced"
          : "clean";
      return {
        value: text,
        stagedBy: doc.isModified ? (session.owner === "pea" ? "pea" : "human") : undefined,
      };
    }
    if (col.key === "holdings") {
      if (!doc?.holdings) return { value: "—" };
      const b = doc.holdings.borrowedElements.length;
      const c = doc.holdings.centralChangesSinceSync;
      return {
        value: `${b} bor · ${c} Δ`,
        drift:
          doc.holdings.requesters.length > 0
            ? {
                value: `${doc.holdings.requesters.length} req`,
                label: `${doc.holdings.requesters.length} req`,
              }
            : null,
      };
    }
    // hazard / signal
    if (session.dialog) {
      return {
        value: `MODAL: ${session.dialog.title}`,
        drift: { value: session.dialog.hwnd, label: `BLOCKED ${session.dialog.hwnd}` },
      };
    }
    if (!session.execution.allowed) {
      return {
        value: session.execution.code ?? "foreign-refused",
        drift: { value: "read-only", label: "FOREIGN" },
      };
    }
    if (session.acquisitionId) {
      const acq = state.acquisitions.find((a) => a.id === session.acquisitionId);
      return {
        value: acq ? `Pea ${acq.status} (${acq.changedCount} chg)` : "Pea copy",
        stagedBy: "pea",
      };
    }
    if (doc?.holdings?.requesters.length) {
      return {
        value: `Req by ${doc.holdings.requesters[0]!.user}`,
        drift: { value: "borrow requested", label: "REQUESTER" },
      };
    }
    return { value: "ready" };
  };

  const activeAcq = activeRow?.session.acquisitionId
    ? (state.acquisitions.find((a) => a.id === activeRow.session.acquisitionId) ?? null)
    : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top Structured Omnibox Command Bar */}
      <header
        data-ground="recess"
        className="flex flex-col gap-2 border-b border-line-2 px-gutter py-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="caps font-mono text-ink-2">pe-revit &gt;</span>
          <div className="min-w-64 flex-1">
            <Combobox value={comboVal} onValueChange={onSelectCommandItem} autoHighlight>
              <ComboboxField className="w-full">
                <ComboboxInput
                  aria-label="Open model, cloud doc, template, or start Revit"
                  placeholder="Type model name, ACC cloud project, template, or 'start 2026'…"
                />
                <ComboboxClear aria-label="Clear command">×</ComboboxClear>
                <ComboboxTrigger aria-label="Show command catalog">▾</ComboboxTrigger>
              </ComboboxField>
              <ComboboxContent sideOffset={4} align="start">
                <ComboboxEmpty>No catalog item matched — pick Direct Path below.</ComboboxEmpty>
                <ComboboxList>
                  <ComboboxGroup>
                    <ComboboxGroupLabel>Recents (GUID-deduplicated)</ComboboxGroupLabel>
                    {state.catalog
                      .filter((c) => c.kind === "recent")
                      .map((doc) => (
                        <ComboboxItem
                          key={doc.id}
                          value={`cat:${doc.id}`}
                          label={`${doc.title} (${doc.savedYear})`}
                        >
                          <span className="truncate">{doc.title}</span>
                          <span className="font-mono text-[11px] text-ink-2">
                            {doc.savedYear} {doc.isCloud ? "· cld" : ""}
                            {doc.unsyncedLocalCache ? " · unsynced!" : ""}
                            {doc.missingLinks.length ? " · missing links!" : ""}
                          </span>
                        </ComboboxItem>
                      ))}
                  </ComboboxGroup>
                  <ComboboxGroup>
                    <ComboboxGroupLabel>Autodesk Cloud (ACC Hubs)</ComboboxGroupLabel>
                    {state.catalog
                      .filter((c) => c.kind === "cloud")
                      .map((doc) => (
                        <ComboboxItem
                          key={doc.id}
                          value={`cat:${doc.id}`}
                          label={`${doc.title} — ${doc.cloudLocation?.project ?? "ACC"}`}
                        >
                          <span className="truncate">{doc.title}</span>
                          <span className="font-mono text-[11px] text-ink-2">
                            {doc.cloudLocation?.project} · v{doc.cloudLocation?.latestVersion}
                          </span>
                        </ComboboxItem>
                      ))}
                  </ComboboxGroup>
                  <ComboboxGroup>
                    <ComboboxGroupLabel>Templates (.rte / .rft)</ComboboxGroupLabel>
                    {state.catalog
                      .filter((c) => c.kind === "template")
                      .map((doc) => (
                        <ComboboxItem
                          key={doc.id}
                          value={`cat:${doc.id}`}
                          label={`${doc.title} (${doc.savedYear} template)`}
                        >
                          <span>{doc.title}</span>
                          <span className="font-mono text-[11px] text-ink-2">
                            {doc.savedYear} · {doc.templateFamilyType}
                          </span>
                        </ComboboxItem>
                      ))}
                  </ComboboxGroup>
                  <ComboboxGroup>
                    <ComboboxGroupLabel>Start Empty Revit / Direct Path</ComboboxGroupLabel>
                    {state.installedYears.map((yr) => (
                      <ComboboxItem
                        key={yr}
                        value={`start:${yr}:you`}
                        label={`Start empty Revit ${yr}`}
                      >
                        <span>Start empty Revit {yr}</span>
                        <span className="font-mono text-[11px] text-ink-2">
                          {yr === 2026 ? "private add-ins" : "standard"}
                        </span>
                      </ComboboxItem>
                    ))}
                    <ComboboxItem value="start:2025:pea" label="Start background Pea Revit 2025">
                      <span>Start background Pea Revit 2025</span>
                      <span data-tone="pea" className="font-mono text-[11px]">
                        headless · pea
                      </span>
                    </ComboboxItem>
                    <ComboboxItem value="custom:path" label="Enter direct local path or cld:// URI">
                      <span>Direct path / cld:// URI…</span>
                    </ComboboxItem>
                  </ComboboxGroup>
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
          </div>

          {customPathMode && (
            <div className="w-72">
              <Input
                aria-label="Direct path"
                value={customPath}
                onChange={(e) => {
                  const v = e.target.value;
                  setCustomPath(v);
                  patchOpts({
                    source: v,
                    sourceTitle: v.split(/[\\/]/).pop() || v,
                    isCloud: /^(cld:\/\/|cloud:)/i.test(v),
                    isTemplate: /\.(rte|rft)$/i.test(v),
                  });
                }}
              />
            </div>
          )}

          <Button
            kind="framed"
            label="--plan"
            hint="Dry-run verification without mutating Revit"
            onPress={() => world.runOpenOrStart(launchOpts, true)}
          />
          <Button
            kind="commit"
            label={launchOpts.source ? "Run Open ↵" : `Boot ${launchOpts.startYear} ↵`}
            refusal={
              !preflight.ready
                ? (preflight.issues.find((i) => i.severity === "blocker")?.headline ??
                  "Blocked by preflight")
                : null
            }
            onPress={() => world.runOpenOrStart(launchOpts, false)}
          />
          <ReceiptDrawerButton receipts={state.receipts} />
          <Button kind="quiet" label="Reset" onPress={world.resetDemoWorld} />
        </div>

        {/* Tokenized Flag Chip Rail — Compose any SDK flag in 1 click */}
        <div className="flex flex-wrap items-center gap-1 font-mono text-[11px]">
          <span className="mr-1 text-ink-mute">flags:</span>
          {FLAG_TOKENS.map((tok) => {
            const active = isTokenActive(tok.id);
            return (
              <button
                key={tok.id}
                type="button"
                aria-pressed={active}
                onClick={() => toggleToken(tok.id)}
                className={`rounded-(--radius) border px-1.5 py-0.5 hover:bg-(--hover) ${
                  active
                    ? "border-ink bg-(--select) font-strong text-ink"
                    : "border-line text-ink-2"
                }`}
              >
                {tok.label}
              </button>
            );
          })}
          <span className="ml-auto truncate text-ink-2">{preflight.cliPreview}</span>
        </div>

        {/* Inline Preflight Readiness Strip */}
        {preflight.issues.length > 0 && (
          <PreflightDiagnostics report={preflight} onPatchOptions={patchOpts} />
        )}
      </header>

      <LiveOutcomeBanner outcome={world.lastOutcome} />

      {/* Main Split: Top Virtualized @pe/ui/grid Signal Blotter + Bottom Fixed Row Inspector */}
      <div className="flex min-h-0 flex-1">
        <Split
          id="open-neon-d-split"
          axis="column"
          sized={{ side: "end", px: 270, max: 420 }}
          startSide={{ floor: 200 }}
          endSide={{ floor: 190 }}
          start={
            <Pane
              id="signal-blotter"
              title="Live Machine Signal Blotter"
              help="Arrow keys navigate cells; rows with blocking modals, foreign custody, or borrow requesters mark damage immediately"
              scroll="clip"
              body="flush"
              actions={
                <span className="font-mono text-ink-2">
                  {state.sessions.length} engines ·{" "}
                  {state.sessions.reduce((n, s) => n + s.documents.length, 0)} open docs ·{" "}
                  {state.sessions.filter((s) => !!s.dialog).length} modal blocked
                </span>
              }
            >
              <Grid
                ariaLabel="Live Revit sessions and open documents blotter"
                columns={columns}
                bands={bands}
                rows={blotterRows}
                getRowId={(r) => r.id}
                getCell={getCell}
                onActiveRowChange={(id) => id && setActiveRowId(id)}
                height="100%"
              />
            </Pane>
          }
          end={
            <Pane
              id="row-cockpit"
              ground="artifact"
              title={
                activeRow
                  ? activeRow.doc
                    ? `Selected · ${activeRow.doc.title} (${activeRow.session.displayName})`
                    : `Selected Engine · ${activeRow.session.displayName}`
                  : "Inspector"
              }
              help="Contextual verbs, window peek, holdings, and Pea acquisition handover for the active blotter row"
              actions={
                activeRow && (
                  <div className="flex flex-wrap items-center gap-1">
                    {activeRow.doc && activeRow.doc.isWorkshared && !activeRow.doc.isDetached && (
                      <Button
                        kind="quiet"
                        label="Reload"
                        refusal={
                          !activeRow.session.execution.allowed
                            ? (activeRow.session.execution.code ?? "Foreign")
                            : null
                        }
                        onPress={() =>
                          world.reloadDocument(activeRow.session.id, activeRow.doc!.openId)
                        }
                      />
                    )}
                    {activeRow.doc && (
                      <>
                        <SaveSyncPopover
                          session={activeRow.session}
                          doc={activeRow.doc}
                          onSave={world.saveDocument}
                        />
                        <CloseDocPopover
                          session={activeRow.session}
                          doc={activeRow.doc}
                          onClose={world.closeDocument}
                        />
                      </>
                    )}
                    {activeRow.session.reloadCapable && (
                      <Button
                        kind="framed"
                        label="HR"
                        onPress={() => world.hotReloadSession(activeRow.session.id, false)}
                      />
                    )}
                    <StopResetPopover
                      session={activeRow.session}
                      mode="reset"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                    <StopResetPopover
                      session={activeRow.session}
                      mode="stop"
                      onReset={world.resetSession}
                      onStop={world.stopSession}
                    />
                  </div>
                )
              }
            >
              {activeRow && (
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="flex flex-col gap-2">
                    {activeRow.session.dialog && (
                      <DialogPeekPanel
                        session={activeRow.session}
                        dialog={activeRow.session.dialog}
                        onPressButton={world.pressDialogButton}
                        onDismiss={world.dismissDialog}
                        compact
                      />
                    )}

                    {!activeRow.session.execution.allowed && (
                      <div data-damage="" className="rounded-(--radius) p-2">
                        <div className="flex items-center gap-1.5">
                          <Chip tone="alarm">{activeRow.session.execution.code}</Chip>
                          <strong>Foreign checkout boundary</strong>
                        </div>
                        <p className="mt-1 text-ink-2">{activeRow.session.execution.detail}</p>
                      </div>
                    )}

                    {activeRow.doc && (
                      <Section label="Holdings & Worksharing">
                        <HoldingsSummary doc={activeRow.doc} />
                      </Section>
                    )}

                    {!activeRow.doc && !activeRow.session.dialog && (
                      <p className="font-mono text-ink-2">
                        Session PID {activeRow.session.pid} has no open documents. Select a source
                        in the command bar above to open into it.
                      </p>
                    )}
                  </div>

                  <div className="flex flex-col gap-2">
                    {activeAcq ? (
                      <PeaAcquisitionCard
                        acquisition={activeAcq}
                        onHandover={world.handoverAcquisition}
                        onCleanup={world.cleanupAcquisition}
                      />
                    ) : (
                      <Section label="Active Command CLI Preview">
                        <div
                          data-ground="page"
                          className="rounded-(--radius) border border-line p-1.5"
                        >
                          <Code
                            code={preflight.cliPreview}
                            lang="plaintext"
                            head="copy"
                            wrap
                            lines={3}
                          />
                        </div>
                      </Section>
                    )}
                  </div>
                </div>
              )}
            </Pane>
          }
        />
      </div>
    </div>
  );
}
