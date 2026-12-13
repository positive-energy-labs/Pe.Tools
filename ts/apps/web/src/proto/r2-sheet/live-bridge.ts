/**
 * Live Revit bridge for `/proto-r2-sheet` (Chadds R25 & any connected Revit session).
 *
 * Reads connected Revit sessions and open project documents from `useMachine()` and calls the real
 * Host operations through `callHostOp`:
 *   - `revit.catalog.schedules`
 *   - `revit.detail.schedules`
 *   - `schedule.capture`
 *   - `revit.catalog.loaded-families`
 *
 * House Rule 8: never fabricates live numbers. When disconnected, empty, or errored, surfaces the
 * exact honest state and lets the person switch to Fixture or retry cleanly.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  RevitCatalogLoadedFamilies,
  RevitCatalogSchedules,
  RevitDetailSchedules,
  ScheduleCapture,
} from "@pe/host-contracts/generated";
import { readOp } from "#/frame/host-call";
import { machineOf } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";

export interface LiveScope {
  readonly bridgeSessionId: string;
  readonly documentKey: string | null;
}

export interface LiveDocumentTarget {
  readonly id: string;
  readonly title: string;
  readonly bridgeSessionId: string;
  readonly documentKey: string | null;
  readonly revitVersion: string | null;
  readonly isActive: boolean;
  readonly isFamilyDocument: boolean;
}

export type LiveConnectionStatus =
  | "checking"
  | "connected"
  | "no-doc"
  | "no-revit"
  | "fixture-host";

export interface LiveRevitConnection {
  readonly status: LiveConnectionStatus;
  readonly documents: readonly LiveDocumentTarget[];
  readonly selectedDoc: LiveDocumentTarget | null;
  readonly selectDoc: (id: string) => void;
  readonly scope: LiveScope | null;
  readonly label: string;
}

/** Discover open Revit project documents from the live Machine reading. */
export function useLiveRevitConnection(): LiveRevitConnection {
  const { reading, fixture: machineIsFixture } = useMachine();
  const machine = machineOf(reading);

  const documents = useMemo<readonly LiveDocumentTarget[]>(() => {
    if (!machine || machineIsFixture) return [];
    const seen = new Set<string>();
    const out: LiveDocumentTarget[] = [];
    const pushAttachment = (
      sessionId: string,
      revitVersion: string | null,
      docs:
        | readonly {
            readonly openId: string;
            readonly title: string;
            readonly key?: string | null;
            readonly isActive: boolean;
            readonly isFamilyDocument: boolean;
          }[]
        | null,
    ) => {
      if (!docs) return;
      for (const doc of docs) {
        if (doc.isFamilyDocument) continue;
        const id = `${sessionId}::${doc.openId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          title: doc.title,
          bridgeSessionId: sessionId,
          documentKey: doc.key ?? null,
          revitVersion,
          isActive: doc.isActive,
          isFamilyDocument: doc.isFamilyDocument,
        });
      }
    };

    for (const session of machine.revit.sessions ?? []) {
      const year =
        "year" in session.row && typeof session.row.year === "number"
          ? `R${String(session.row.year).slice(-2)}`
          : null;
      if (session.attachment) {
        pushAttachment(session.attachment.session, year, session.attachment.documents);
      }
    }
    for (const attachment of machine.revit.unclassifiedAttachments ?? []) {
      pushAttachment(attachment.session, null, attachment.documents);
    }
    return out.toSorted((a, b) => Number(b.isActive) - Number(a.isActive));
  }, [machine, machineIsFixture]);

  const [pickedId, setPickedId] = useState<string | null>(null);
  const selectedDoc = useMemo(
    () => documents.find((d) => d.id === pickedId) ?? documents[0] ?? null,
    [documents, pickedId],
  );

  const scope = useMemo<LiveScope | null>(() => {
    if (!selectedDoc) return null;
    return {
      bridgeSessionId: selectedDoc.bridgeSessionId,
      documentKey: selectedDoc.documentKey,
    };
  }, [selectedDoc]);

  const status: LiveConnectionStatus = useMemo(() => {
    if (machineIsFixture) return "fixture-host";
    if (reading.state === "absent") return "checking";
    if (documents.length > 0) return "connected";
    const hasActiveRevit = (machine?.revit.sessions ?? []).some(
      (s) => s.row.case === "controlled-active" || s.row.case === "observed-active",
    );
    return hasActiveRevit ? "no-doc" : "no-revit";
  }, [machineIsFixture, reading.state, documents.length, machine]);

  const label = useMemo(() => {
    if (selectedDoc) {
      return selectedDoc.revitVersion
        ? `${selectedDoc.title} (${selectedDoc.revitVersion})`
        : selectedDoc.title;
    }
    if (status === "checking") return "Checking Revit…";
    if (status === "no-doc") return "Revit open · no project";
    return "No Revit connected";
  }, [selectedDoc, status]);

  return {
    status,
    documents,
    selectedDoc,
    selectDoc: setPickedId,
    scope,
    label,
  };
}

/* ------------------------------------------------------------------ typed op callers */

export type LiveScheduleCatalogEntry = RevitCatalogSchedules.Res.ScheduleCatalogEntry;
export type LiveScheduleDetailEntry = RevitDetailSchedules.Res.ScheduleRenderedScheduleEntry;
export type LiveScheduleColumn = RevitDetailSchedules.Res.ScheduleRenderedColumn;
export type LiveScheduleRow = RevitDetailSchedules.Res.ScheduleRenderedRow;
export type LiveScheduleCellBinding = RevitDetailSchedules.Res.ScheduleCellBinding;
export type LiveLoadedFamilyEntry = RevitCatalogLoadedFamilies.Res.LoadedFamilyCatalogEntry;
export type LiveLoadedFamiliesResponse = RevitCatalogLoadedFamilies.Res.Response;
export type LiveScheduleCaptureResult = ScheduleCapture.Res.Response;

export async function fetchLiveSchedulesCatalog(
  scope: LiveScope,
): Promise<readonly LiveScheduleCatalogEntry[]> {
  const res = (await readOp(
    "revit.catalog.schedules",
    {
      projection: {
        view: "Summary",
        includeSheetPlacements: true,
        includeParameterUsages: true,
        includeFilters: true,
      },
      budget: { maxEntries: 500 },
    } satisfies RevitCatalogSchedules.Req.Request,
    scope.documentKey,
    scope.bridgeSessionId,
  )) as RevitCatalogSchedules.Res.Response;
  return (res.entries ?? [])
    .filter((entry) => !entry.isTemplate)
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

export async function fetchLiveScheduleDetail(
  scheduleId: number,
  scope: LiveScope,
): Promise<LiveScheduleDetailEntry | null> {
  const res = (await readOp(
    "revit.detail.schedules",
    {
      query: {
        kind: "ScheduleReferences",
        scheduleIds: [scheduleId],
        projection: {
          view: "Rows",
          includeColumns: true,
          includeRows: true,
          includeCellValues: true,
          includeBindings: true,
          includeSubjects: true,
        },
        budget: { maxRowsPerEntry: 500 },
      },
    } satisfies RevitDetailSchedules.Req.Request,
    scope.documentKey,
    scope.bridgeSessionId,
  )) as RevitDetailSchedules.Res.Response;
  return res.entries?.[0] ?? null;
}

export async function captureLiveScheduleSpec(
  scheduleId: number,
  scope: LiveScope,
): Promise<LiveScheduleCaptureResult> {
  return (await readOp(
    "schedule.capture",
    { scheduleId } satisfies ScheduleCapture.Req.Request,
    scope.documentKey,
    scope.bridgeSessionId,
  )) as LiveScheduleCaptureResult;
}

export async function fetchLiveLoadedFamilies(
  scope: LiveScope,
): Promise<LiveLoadedFamiliesResponse> {
  return (await readOp(
    "revit.catalog.loaded-families",
    {
      filter: {},
      projection: { view: "Rows" },
      budget: { maxEntries: 500, maxSamplesPerEntry: 50 },
    } satisfies RevitCatalogLoadedFamilies.Req.Request,
    scope.documentKey,
    scope.bridgeSessionId,
  )) as LiveLoadedFamiliesResponse;
}

/* ------------------------------------------------------------------ live hooks */

export type AsyncState<T> =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly data?: T }
  | { readonly kind: "ready"; readonly data: T }
  | { readonly kind: "error"; readonly message: string; readonly data?: T };

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function useLiveSchedulesCatalog(enabled: boolean, scope: LiveScope | null) {
  const [state, setState] = useState<AsyncState<readonly LiveScheduleCatalogEntry[]>>({
    kind: "idle",
  });
  const [nonce, setNonce] = useState(0);
  const scopeKey = scope ? `${scope.bridgeSessionId}|${scope.documentKey ?? ""}` : "";

  useEffect(() => {
    if (!enabled || !scope) {
      setState({ kind: "idle" });
      return;
    }
    let cancelled = false;
    setState((prev) => ({ kind: "loading", data: "data" in prev ? prev.data : undefined }));
    fetchLiveSchedulesCatalog(scope)
      .then((entries) => {
        if (!cancelled) setState({ kind: "ready", data: entries });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: errorMessage(err) });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed cleanly by scopeKey + nonce
  }, [enabled, scopeKey, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return { state, refresh };
}

export function useLiveScheduleDetail(
  enabled: boolean,
  scheduleId: number | null,
  scope: LiveScope | null,
) {
  const [state, setState] = useState<AsyncState<LiveScheduleDetailEntry | null>>({ kind: "idle" });
  const [nonce, setNonce] = useState(0);
  const scopeKey = scope ? `${scope.bridgeSessionId}|${scope.documentKey ?? ""}` : "";

  useEffect(() => {
    if (!enabled || !scope || scheduleId === null) {
      setState({ kind: "idle" });
      return;
    }
    let cancelled = false;
    setState((prev) => ({ kind: "loading", data: "data" in prev ? prev.data : undefined }));
    fetchLiveScheduleDetail(scheduleId, scope)
      .then((entry) => {
        if (!cancelled) setState({ kind: "ready", data: entry });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: errorMessage(err) });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed cleanly by scheduleId + scopeKey + nonce
  }, [enabled, scheduleId, scopeKey, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return { state, refresh };
}

export function useLiveLoadedFamilies(enabled: boolean, scope: LiveScope | null) {
  const [state, setState] = useState<AsyncState<LiveLoadedFamiliesResponse>>({ kind: "idle" });
  const [nonce, setNonce] = useState(0);
  const scopeKey = scope ? `${scope.bridgeSessionId}|${scope.documentKey ?? ""}` : "";

  useEffect(() => {
    if (!enabled || !scope) {
      setState({ kind: "idle" });
      return;
    }
    let cancelled = false;
    setState((prev) => ({ kind: "loading", data: "data" in prev ? prev.data : undefined }));
    fetchLiveLoadedFamilies(scope)
      .then((res) => {
        if (!cancelled) setState({ kind: "ready", data: res });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: errorMessage(err) });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed cleanly by scopeKey + nonce
  }, [enabled, scopeKey, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return { state, refresh };
}
