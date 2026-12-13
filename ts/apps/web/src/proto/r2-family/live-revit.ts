/**
 * Live Revit bridge hook for `/proto-r2-family`.
 * Reads connected Revit sessions/documents via `useMachine()` and executes real Host operations:
 * - `revit.catalog.loaded-families` (lists all loaded families in an open `.rvt` project)
 * - `families.capture` (captures any selected loaded family into real `family.json` `modelJson`)
 * - `family.capture` (captures an open `.rfa` family document directly)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readOp } from "#/frame/host-call";
import { machineOf } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";
import { normalizeFamilySpec, type FamilySpec, type LiveCaptureIssue } from "./model";

export interface LiveDocRef {
  readonly session: string;
  readonly openId: string;
  readonly title: string;
  readonly key: string | null;
  readonly isFamilyDocument: boolean;
  readonly isActive: boolean;
  readonly revitYear: string | null;
}

export interface LiveLoadedFamily {
  readonly familyId: number;
  readonly familyUniqueId: string;
  readonly familyName: string;
  readonly categoryName: string;
  readonly typeCount: number;
  readonly placedInstanceCount: number;
  readonly typeNames: readonly string[];
}

export interface LiveCapturedFamily {
  readonly kind: "loaded" | "rfa";
  readonly familyId: number | null;
  readonly familyName: string;
  readonly categoryName: string;
  readonly placedInstanceCount: number;
  readonly docTitle: string;
  readonly capturedAt: string;
  readonly spec: FamilySpec;
  readonly rawJson: string;
  readonly coverage: Readonly<Record<string, string>>;
  readonly unmodeledCount: number;
  readonly issues: readonly LiveCaptureIssue[];
}

interface CatalogResponse {
  readonly summary?: {
    readonly totalFamilies?: number;
    readonly placedFamilies?: number;
    readonly totalTypes?: number;
    readonly truncated?: boolean;
  };
  readonly families?: readonly {
    readonly familyId: number;
    readonly familyUniqueId?: string;
    readonly familyName: string;
    readonly categoryName?: string | null;
    readonly typeCount?: number;
    readonly placedInstanceCount?: number;
    readonly types?: readonly { readonly typeName?: string }[];
  }[];
  readonly issues?: readonly LiveCaptureIssue[];
}

interface FamiliesCaptureResponse {
  readonly families?: readonly {
    readonly familyId: number;
    readonly familyName?: string | null;
    readonly success: boolean;
    readonly modelJson?: string | null;
    readonly coverage?: Readonly<Record<string, string>>;
    readonly unmodeledCount?: number;
    readonly issues?: readonly LiveCaptureIssue[];
    readonly error?: string | null;
  }[];
  readonly diagnostics?: readonly {
    readonly code: string;
    readonly path: string;
    readonly message: string;
  }[];
}

interface FamilyCaptureResponse {
  readonly observedAt?: string;
  readonly familyName?: string;
  readonly modelJson?: string;
  readonly unmodeledCount?: number;
  readonly coverage?: Readonly<Record<string, string>>;
  readonly issues?: readonly LiveCaptureIssue[];
}

function callDocOp(key: string, request: object, doc: LiveDocRef) {
  return readOp(key, request, doc.key, doc.session);
}

/** Prefer Mechanical Equipment families with types & placed instances when auto-picking. */
function pickDefaultLoadedFamily(list: readonly LiveLoadedFamily[]): LiveLoadedFamily | null {
  if (!list.length) return null;
  const mech = list.filter((f) => /mechanical equipment/i.test(f.categoryName));
  const pool = mech.length ? mech : list;
  const placed = pool.find((f) => f.placedInstanceCount > 0 && f.typeCount > 0);
  return placed ?? pool[0] ?? null;
}

export interface LiveRevitState {
  readonly connected: boolean;
  readonly fixtureEnv: boolean;
  readonly docs: readonly LiveDocRef[];
  readonly activeDoc: LiveDocRef | null;
  readonly selectDoc: (openId: string) => void;
  readonly catalog: readonly LiveLoadedFamily[];
  readonly categories: readonly string[];
  readonly catalogLoading: boolean;
  readonly catalogError: string | null;
  readonly refreshCatalog: () => Promise<void>;
  readonly selectedFamilyId: number | null;
  readonly setSelectedFamilyId: (id: number | null) => void;
  readonly selectedEntry: LiveLoadedFamily | null;
  readonly captured: LiveCapturedFamily | null;
  readonly captureLoading: boolean;
  readonly captureError: string | null;
  readonly captureSelected: (explicitId?: number) => Promise<void>;
  readonly captureActiveRfa: () => Promise<void>;
}

export function useLiveRevitFamilies(enabled: boolean): LiveRevitState {
  const { reading, fixture: fixtureEnv } = useMachine();
  const machine = machineOf(reading);

  const docs = useMemo<readonly LiveDocRef[]>(() => {
    if (!machine || fixtureEnv) return [];
    const attachments = [
      ...(machine.revit.sessions ?? []).flatMap((s) =>
        s.attachment
          ? [
              {
                attachment: s.attachment,
                year:
                  "revitVersion" in s.row &&
                  (typeof s.row.revitVersion === "string" || typeof s.row.revitVersion === "number")
                    ? String(s.row.revitVersion)
                    : null,
              },
            ]
          : [],
      ),
      ...machine.revit.unclassifiedAttachments.map((attachment) => ({ attachment, year: null })),
    ];
    const seen = new Set<string>();
    const out: LiveDocRef[] = [];
    for (const { attachment, year } of attachments) {
      for (const doc of attachment.documents ?? []) {
        const id = `${attachment.session}::${doc.openId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          session: attachment.session,
          openId: doc.openId,
          title: doc.title || "Untitled Revit Document",
          key: doc.key ?? null,
          isFamilyDocument: doc.isFamilyDocument,
          isActive: doc.isActive,
          revitYear: year,
        });
      }
    }
    return out;
  }, [machine, fixtureEnv]);

  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const activeDoc = useMemo<LiveDocRef | null>(() => {
    if (!docs.length) return null;
    if (selectedDocId) {
      const hit = docs.find((d) => d.openId === selectedDocId);
      if (hit) return hit;
    }
    return docs.find((d) => d.isActive) ?? docs[0] ?? null;
  }, [docs, selectedDocId]);

  const connected = docs.length > 0;

  const [catalog, setCatalog] = useState<readonly LiveLoadedFamily[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedFamilyId, setSelectedFamilyId] = useState<number | null>(null);
  const [captured, setCaptured] = useState<LiveCapturedFamily | null>(null);
  const [captureLoading, setCaptureLoading] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);

  const autoCapturedDocRef = useRef<string | null>(null);

  const categories = useMemo<readonly string[]>(() => {
    const counts = new Map<string, number>();
    for (const f of catalog) {
      counts.set(f.categoryName, (counts.get(f.categoryName) ?? 0) + 1);
    }
    return [...counts.keys()].toSorted((a, b) => {
      if (a === "Mechanical Equipment") return -1;
      if (b === "Mechanical Equipment") return 1;
      return (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b);
    });
  }, [catalog]);

  const selectedEntry = useMemo(
    () => catalog.find((f) => f.familyId === selectedFamilyId) ?? null,
    [catalog, selectedFamilyId],
  );

  const captureActiveRfa = useCallback(async () => {
    if (!activeDoc || !activeDoc.isFamilyDocument) return;
    setCaptureLoading(true);
    setCaptureError(null);
    try {
      const res = (await callDocOp("family.capture", {}, activeDoc)) as FamilyCaptureResponse;
      if (!res?.modelJson) {
        throw new Error("family.capture returned no modelJson");
      }
      const parsed = normalizeFamilySpec(
        JSON.parse(res.modelJson),
        res.familyName || activeDoc.title,
      );
      setCaptured({
        kind: "rfa",
        familyId: null,
        familyName: parsed.family.name,
        categoryName: parsed.family.category,
        placedInstanceCount: 0,
        docTitle: activeDoc.title,
        capturedAt: res.observedAt ?? new Date().toISOString(),
        spec: parsed,
        rawJson: res.modelJson,
        coverage: res.coverage ?? {},
        unmodeledCount: res.unmodeledCount ?? 0,
        issues: res.issues ?? [],
      });
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : String(err));
    } finally {
      setCaptureLoading(false);
    }
  }, [activeDoc]);

  const captureSelected = useCallback(
    async (explicitId?: number) => {
      if (!activeDoc) return;
      if (activeDoc.isFamilyDocument) {
        await captureActiveRfa();
        return;
      }
      const targetId = explicitId ?? selectedFamilyId;
      if (targetId === null) return;
      const entry = catalog.find((f) => f.familyId === targetId) ?? null;
      setCaptureLoading(true);
      setCaptureError(null);
      try {
        const res = (await callDocOp(
          "families.capture",
          { familyIds: [targetId] },
          activeDoc,
        )) as FamiliesCaptureResponse;
        const item = res?.families?.find((f) => f.familyId === targetId) ?? res?.families?.[0];
        if (!item) {
          const diag = res?.diagnostics?.map((d) => d.message).join("; ");
          throw new Error(diag || "families.capture returned no family entry");
        }
        if (!item.success || !item.modelJson) {
          throw new Error(item.error || `Could not capture ${entry?.familyName ?? targetId}`);
        }
        const parsed = normalizeFamilySpec(
          JSON.parse(item.modelJson),
          item.familyName || entry?.familyName || `Family ${targetId}`,
        );
        setCaptured({
          kind: "loaded",
          familyId: item.familyId,
          familyName: parsed.family.name,
          categoryName: entry?.categoryName || parsed.family.category,
          placedInstanceCount: entry?.placedInstanceCount ?? 0,
          docTitle: activeDoc.title,
          capturedAt: new Date().toISOString(),
          spec: parsed,
          rawJson: item.modelJson,
          coverage: item.coverage ?? {},
          unmodeledCount: item.unmodeledCount ?? 0,
          issues: item.issues ?? [],
        });
      } catch (err) {
        setCaptureError(err instanceof Error ? err.message : String(err));
      } finally {
        setCaptureLoading(false);
      }
    },
    [activeDoc, captureActiveRfa, catalog, selectedFamilyId],
  );

  const refreshCatalog = useCallback(async () => {
    if (!activeDoc) return;
    if (activeDoc.isFamilyDocument) {
      setCatalog([]);
      setCatalogError(null);
      await captureActiveRfa();
      return;
    }
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = (await callDocOp(
        "revit.catalog.loaded-families",
        {
          filter: { placementScope: "AllLoaded" },
          projection: { view: "Rows" },
          budget: { maxEntries: 5000, maxSamplesPerEntry: 5000 },
        },
        activeDoc,
      )) as CatalogResponse;
      const entries: LiveLoadedFamily[] = (res?.families ?? []).map((f) => ({
        familyId: f.familyId,
        familyUniqueId: f.familyUniqueId ?? String(f.familyId),
        familyName: f.familyName,
        categoryName: f.categoryName || "Uncategorized",
        typeCount: f.typeCount ?? f.types?.length ?? 0,
        placedInstanceCount: f.placedInstanceCount ?? 0,
        typeNames: (f.types ?? []).map((t) => t.typeName ?? "").filter(Boolean),
      }));
      entries.sort((a, b) => {
        const aMech = /mechanical equipment/i.test(a.categoryName) ? 0 : 1;
        const bMech = /mechanical equipment/i.test(b.categoryName) ? 0 : 1;
        return (
          aMech - bMech ||
          b.placedInstanceCount - a.placedInstanceCount ||
          a.familyName.localeCompare(b.familyName)
        );
      });
      setCatalog(entries);

      const docSig = `${activeDoc.session}::${activeDoc.openId}`;
      const best = pickDefaultLoadedFamily(entries);
      if (best) {
        setSelectedFamilyId((prev) =>
          prev !== null && entries.some((e) => e.familyId === prev) ? prev : best.familyId,
        );
        if (autoCapturedDocRef.current !== docSig) {
          autoCapturedDocRef.current = docSig;
          // Auto-capture the first editable Mechanical Equipment family once per live project doc.
          setCaptureLoading(true);
          setCaptureError(null);
          try {
            const capRes = (await callDocOp(
              "families.capture",
              { familyIds: [best.familyId] },
              activeDoc,
            )) as FamiliesCaptureResponse;
            const item =
              capRes?.families?.find((f) => f.familyId === best.familyId) ?? capRes?.families?.[0];
            if (item?.success && item.modelJson) {
              const parsed = normalizeFamilySpec(
                JSON.parse(item.modelJson),
                item.familyName || best.familyName,
              );
              setCaptured({
                kind: "loaded",
                familyId: item.familyId,
                familyName: parsed.family.name,
                categoryName: best.categoryName,
                placedInstanceCount: best.placedInstanceCount,
                docTitle: activeDoc.title,
                capturedAt: new Date().toISOString(),
                spec: parsed,
                rawJson: item.modelJson,
                coverage: item.coverage ?? {},
                unmodeledCount: item.unmodeledCount ?? 0,
                issues: item.issues ?? [],
              });
            } else if (item?.error) {
              setCaptureError(item.error);
            }
          } catch (capErr) {
            setCaptureError(capErr instanceof Error ? capErr.message : String(capErr));
          } finally {
            setCaptureLoading(false);
          }
        }
      }
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : String(err));
    } finally {
      setCatalogLoading(false);
    }
  }, [activeDoc, captureActiveRfa]);

  // Trigger catalog fetch automatically when Live mode is active & a Revit doc connects or changes.
  const activeDocSig = activeDoc ? `${activeDoc.session}::${activeDoc.openId}` : null;
  useEffect(() => {
    if (!enabled || !activeDocSig) return;
    void refreshCatalog();
  }, [enabled, activeDocSig, refreshCatalog]);

  return {
    connected,
    fixtureEnv,
    docs,
    activeDoc,
    selectDoc: setSelectedDocId,
    catalog,
    categories,
    catalogLoading,
    catalogError,
    refreshCatalog,
    selectedFamilyId,
    setSelectedFamilyId,
    selectedEntry,
    captured,
    captureLoading,
    captureError,
    captureSelected,
    captureActiveRfa,
  };
}
