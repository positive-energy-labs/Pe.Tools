/**
 * Real Live Pe Host Machine & SDK Recents adapter for /proto-r2-open.
 *
 * Reads `useMachine()` and `sdk/recents` (the exact live readings used by the shell Desk) and
 * projects them into the unified `World` model so Chadds R25, real running sessions, real
 * installed Revit years, real open documents, real holdings, and real MRU recents flow through
 * the exact same 5-state Facet Planner, Timetable, Year-Latitude Chart, and Holdings Cockpit.
 */
import { useMemo } from "react";
import type { Machine, MachineSession, Reading } from "@pe/host-contracts/agent";
import { previousOf, useEnvironmentReading } from "#/host/environment-state";
import { machineOf } from "#/machine/model";
import { modelRows, type Recents } from "#/machine/open-model";
import { executionRefusal, keyOf, nameOf, phaseOf, pidOf, processOf } from "#/machine/session";
import { useMachine } from "#/machine/use-machine";
import type {
  BorrowedSubject,
  BorrowRequester,
  Holdings,
  OpenDoc,
  RevitDialog,
  Session,
  Source,
  World,
} from "./model.ts";

export interface LiveCensus {
  readonly readingState: Reading<Machine>["state"];
  readonly machineFixture: boolean;
  readonly hostLabel: string | null;
  readonly hasLiveData: boolean;
  readonly world: World;
}

const extOf = (pathOrTitle: string, isFamily?: boolean | null): "rvt" | "rfa" | "rte" | "rft" => {
  const lower = pathOrTitle.toLowerCase();
  if (lower.endsWith(".rfa")) return "rfa";
  if (lower.endsWith(".rte")) return "rte";
  if (lower.endsWith(".rft")) return "rft";
  if (isFamily) return "rfa";
  return "rvt";
};

const dirOf = (path: string): string => {
  if (/^cld:\/\//i.test(path)) return "Autodesk Cloud";
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return cut > 0 ? path.slice(0, cut) : path;
};

const agoLabel = (iso: string | null | undefined): string => {
  if (!iso) return "live";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.floor(ms / 1000))} s`;
  if (min < 60) return `${min} m`;
  return `${Math.floor(min / 60)} h ${min % 60} m`;
};

function mapDialogs(session: MachineSession): readonly RevitDialog[] {
  const row = session.row;
  if (row.case !== "controlled-active" || !row.dialogs?.windows?.length) return [];
  return row.dialogs.windows.map((win, idx) => {
    const id = win.identity?.observationId ?? win.waitingObservationId ?? `dlg-${idx}`;
    const observedAt = win.identity?.observedAtUtc;
    const elapsedSec = observedAt
      ? Math.max(0, Math.floor((Date.now() - Date.parse(observedAt)) / 1000))
      : 0;
    const buttons = (win.buttons ?? win.identity?.buttons ?? []).map((b, bi) => ({
      id: b.id || `btn-${bi}`,
      label: b.name || b.id || "OK",
      role: bi === 0 ? ("primary" as const) : ("secondary" as const),
    }));
    const bodyLines = win.body?.length ? win.body : win.childTexts;
    const isBoot = row.bridge.bridge === "ready" && row.bridge.phase === "booting";
    return {
      id,
      hwnd: win.handle || "0x0",
      observationId: win.identity?.observationId ?? id,
      ttlSeconds: Math.max(0, 30 - elapsedSec),
      windowTitle: win.identity?.ownerTitle || win.title || "Revit Dialog",
      dimensions: "live UIA",
      capturedAt: observedAt ? agoLabel(observedAt) : "live",
      title: win.title || "Revit Dialog",
      body: bodyLines.join("\n") || "Revit is waiting on a modal dialog.",
      buttons,
      receiver: buttons.some((b) => b.label.length > 0),
      blocksBoot: isBoot,
      observedSec: elapsedSec,
      seatHolder: null,
    };
  });
}

function mapSession(entry: MachineSession): Session {
  const row = entry.row;
  const key = keyOf(entry);
  const pid = pidOf(row);
  const proc = processOf(row);
  const execRefusal = executionRefusal(row);
  const phase = phaseOf(row);
  const dialogs = mapDialogs(entry);
  const foreign = row.execution?.allowed === false;
  const custody: Session["custody"] = foreign
    ? "foreign"
    : row.case === "observed-active"
      ? "observed"
      : "controlled";

  const bridgeQueue =
    row.case === "controlled-active" && row.bridge.bridge === "ready" ? row.bridge.queue : null;
  const bridgeBytes =
    row.case === "controlled-active" && row.bridge.bridge === "ready"
      ? row.bridge.privateBytes
      : null;
  const factsBytes = "facts" in row ? row.facts?.privateBytes?.value : null;
  const privateBytes = bridgeBytes ?? factsBytes ?? null;

  const health: Session["health"] = dialogs.some((d) => d.blocksBoot)
    ? "boot-blocked"
    : dialogs.length > 0
      ? "dialog"
      : phase === "booting"
        ? "starting"
        : phase === "unresponsive" || phase === "no add-in"
          ? "stalled"
          : bridgeQueue?.runningKey
            ? "running"
            : "idle";

  const posture = row.shape.posture === "background" ? "background" : "foreground";
  const payload = row.shape.payload === "checkout" ? "checkout" : "installed";
  const reload = row.shape.reload === "hot" ? "hot" : "none";

  return {
    key,
    name: row.case === "observed-active" ? null : nameOf(row),
    year: row.year,
    pid,
    startedAgo: agoLabel(proc?.processStartUtc ?? row.observedAtUtc),
    custody,
    refusal: foreign
      ? {
          code: row.execution?.code ?? "session.foreign-root",
          says: execRefusal ?? "Runtime ownership has not been verified by the SDK.",
          detail: row.execution?.detail ?? undefined,
        }
      : null,
    owner: entry.whose,
    posture,
    payload,
    addins: row.shape.quarantine ? "private" : "all",
    reload,
    health,
    op: bridgeQueue?.runningKey ?? null,
    dialogs,
    memoryMb: privateBytes ? Math.round(privateBytes / (1024 * 1024)) : null,
    worktree: "worktree" in row && row.worktree ? row.worktree : undefined,
    descriptorPath:
      row.case === "controlled-active" && row.bridge.bridge === "ready"
        ? (row.bridge.sessionDescriptor ?? undefined)
        : undefined,
    liveRaw: entry,
  };
}

function mapHoldings(session: MachineSession, openId: string): Holdings | null {
  const found = session.holdings?.find((h) => h.openId === openId);
  if (!found) return null;
  const h = found.holdings;
  const borrowedSubjects: BorrowedSubject[] = h.elements.map((el) => ({
    id: String(el.id),
    name: el.name ?? `Element ${el.id}`,
    category: el.category ?? "Model",
    workset: h.worksets[0] ?? "Workshared",
    changedSinceSync: !!el.changedSinceSync,
  }));
  const requesters: BorrowRequester[] = h.elements.flatMap((el) =>
    el.requesters.map((who) => ({
      who,
      wants: el.name ?? `Element ${el.id}`,
      requestedAt: "live",
    })),
  );
  const centralDelta = h.elements.filter((el) => el.changedSinceSync).length;
  return {
    readAgo: agoLabel(session.holdingsLeg.observedAtUtc),
    unsavedChanges: h.unsaved ? Math.max(1, h.elements.length) : 0,
    savedNotSynced: h.savedNotSynced,
    borrowed: h.elements.length,
    worksets: h.worksets,
    centralChanges: h.workshared ? centralDelta : null,
    borrowedSubjects,
    requesters,
  };
}

export function buildLiveWorld(
  machine: Machine | null,
  recentsRaw: Recents | null | undefined,
): World {
  const rawSessions = (machine?.revit.sessions ?? []).filter(
    (s) =>
      s.row.case === "controlled-active" ||
      s.row.case === "observed-active" ||
      s.row.case === "controlled-pending",
  );
  const sessions = rawSessions.map(mapSession);
  const installedYears = [...(machine?.revit.years ?? [])].sort((a, b) => a - b);
  const rows = modelRows(rawSessions, recentsRaw?.result?.recents ?? []);

  const sources: Source[] = [];
  const docs: OpenDoc[] = [];

  for (const row of rows) {
    const ext = extOf(row.path || row.title, row.openIn?.document.isFamily);
    const sourceKey = `live:${row.key}`;
    const origin: Source["origin"] =
      ext === "rte" || ext === "rft"
        ? "template"
        : row.cloud
          ? "cloud"
          : ext === "rfa"
            ? "library"
            : "local";
    const workshared = !!row.openIn?.document.isWorkshared || row.cloud;

    sources.push({
      key: sourceKey,
      title: row.title.replace(/\.(rvt|rfa|rte|rft)$/i, ""),
      origin,
      ext,
      selector: row.selector,
      where: dirOf(row.path || row.selector),
      savedYear: row.savedYear ?? row.openIn?.session.row.year ?? row.lastYear,
      savedYearFailure: row.savedYearFailure ?? undefined,
      workshared,
      recentIn: row.lastYear ? [row.lastYear] : [],
      lastOpened: row.openIn
        ? "open now"
        : row.lastYear
          ? `recent in R${String(row.lastYear).slice(-2)}`
          : "recent",
      cloud: row.cloud
        ? { hub: "Autodesk Cloud", project: "Live Cloud Models", folder: "Recent" }
        : undefined,
      familyCategory: ext === "rfa" ? "Family (.rfa)" : undefined,
    });

    if (row.openIn) {
      const { session: rawSess, document: rawDoc } = row.openIn;
      const sessionKey = keyOf(rawSess);
      const openId = rawDoc.openId ?? `${sessionKey}:${row.key}`;
      const isDetached = !!rawDoc.isDetached || rawDoc.persistence === "detached";
      const persistence: OpenDoc["persistence"] = isDetached
        ? "detached"
        : row.cloud || rawDoc.persistence === "cloud"
          ? "cloud"
          : !rawDoc.path
            ? "new"
            : "local";
      const modified = !!rawDoc.stamp?.isModified;

      docs.push({
        openId,
        session: sessionKey,
        source: sourceKey,
        title: (rawDoc.title ?? row.title).replace(/\.(rvt|rfa)$/i, ""),
        ext,
        isFamily: !!rawDoc.isFamily || ext === "rfa",
        persistence,
        workshared: !!rawDoc.isWorkshared,
        active: !!rawDoc.isActive,
        window: rawDoc.window === "headless" ? "headless" : "windowed",
        modified,
        holdings: mapHoldings(rawSess, openId),
        selector: row.selector,
      });
    }
  }

  return {
    mode: "live",
    installedYears,
    sessions,
    docs,
    sources,
    acquisitions: [],
    tape: [],
  };
}

export function useLiveCensus(): LiveCensus {
  const { reading, fixture: machineFixture } = useMachine();
  const recentsEnv = useEnvironmentReading<Recents>({ kind: "sdk", read: "recents" });
  const machine = machineOf(reading);
  const recentsData = previousOf(recentsEnv.reading);

  return useMemo(() => {
    const world = buildLiveWorld(machine, recentsData);
    const hasLiveData =
      reading.state === "ready" &&
      !machineFixture &&
      (world.sessions.length > 0 || world.sources.length > 0 || world.installedYears.length > 0);
    const hostLabel = machine?.host
      ? `${machine.host.payload === "installed" ? "Installed" : "Dev"} ${machine.host.version}`
      : null;
    return {
      readingState: reading.state,
      machineFixture,
      hostLabel,
      hasLiveData,
      world,
    };
  }, [machine, recentsData, reading.state, machineFixture]);
}
