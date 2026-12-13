/**
 * Unified Studio State for Round 2 Plane 2: Structure (`/proto-r2-family`).
 * Connects:
 * - Source switcher (`live` Revit vs `fixture` HCB / CAP), auto-defaulting to `live` when Revit connects
 * - Three integrated studio modes (`bench` | `matrix` | `proof`)
 * - Shared staged Work (`Map<type\0param, { value, by }>`) and JSON slice edits
 * - Causal part selection, live formula evaluation, Gut Check findings, Proof Sheet audit queue & letter map
 * - 5-station Foundry bottom rail (`Capture → Check → Plan → Build → Verify`) with honest rev/stale state
 */
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "@tanstack/react-router";
import { addressHref, correctAddress, historyOf, rawQuery } from "#/route/url";
import { useLiveRevitFamilies, type LiveRevitState } from "./live-revit";
import {
  CAP,
  FIXTURE_SPECS,
  HCB,
  buildPartSlices,
  cellKey,
  findingsOf,
  revOf,
  shown,
  usesOf,
  type Env,
  type FamilySpec,
  type Finding,
  type FixtureSpecId,
  type PartSlice,
  type Use,
} from "./model";
import {
  DEFAULT_LETTERS,
  evidenceOf,
  proposalsOf,
  type Evidence,
  type LetterMap,
  type Proposal,
} from "./provenance";

export type StudioMode = "bench" | "matrix" | "proof";
export type SourceMode = "live" | "fixture";
export type StagedBy = "human" | "pea";
export type SlicePart = "connectors" | "forms" | "nested";
export type AuditVerdict = "kept" | "dropped" | "estimated";

export interface StagedEdit {
  readonly value: string;
  readonly by: StagedBy;
}

export interface StationRun {
  readonly rev: string;
  readonly text: string;
  readonly tone?: "done" | "caution" | "alarm";
  readonly at: string;
}

export interface ProofJumpTarget {
  readonly page?: number;
  readonly tableId?: string;
  readonly letter?: string;
  readonly param?: string;
  readonly nonce: number;
}

export interface MatrixJumpTarget {
  readonly param: string;
  readonly type: string;
  readonly nonce: number;
}

interface StudioContextValue {
  readonly mode: StudioMode;
  readonly setMode: (m: StudioMode) => void;
  readonly sourceMode: SourceMode;
  readonly setSourceMode: (s: SourceMode) => void;
  readonly fixtureId: FixtureSpecId;
  readonly setFixtureId: (id: FixtureSpecId) => void;
  readonly live: LiveRevitState;
  readonly isUsingLiveSpec: boolean;
  readonly spec: FamilySpec;
  readonly specKey: string;
  readonly types: readonly string[];
  readonly activeType: string;
  readonly setActiveType: (t: string) => void;
  readonly instance: Readonly<Record<string, boolean>>;
  readonly setInstance: (name: string, val: boolean) => void;
  readonly discharge: number;
  readonly setDischarge: (code: number) => void;
  readonly staged: ReadonlyMap<string, StagedEdit>;
  readonly stage: (type: string, param: string, value: string, by: StagedBy) => void;
  readonly unstage: (type: string, param: string) => void;
  readonly discardAll: () => void;
  readonly setSliceJson: (part: SlicePart, id: string, value: unknown) => void;
  readonly sliceEditCount: number;
  readonly env: (type?: string) => Env;
  readonly text: (param: string, type?: string) => string;
  readonly literal: (param: string, type?: string) => string | undefined;
  readonly evidence: (param: string, type?: string) => Evidence;
  readonly uses: ReadonlyMap<string, readonly Use[]>;
  readonly findings: readonly Finding[];
  readonly slices: readonly PartSlice[];
  readonly activeSliceId: string;
  readonly setActiveSliceId: (id: string) => void;
  readonly activeSlice: PartSlice;
  readonly selectedParam: string | null;
  readonly setSelectedParam: (param: string | null) => void;
  readonly selectedConnector: string | null;
  readonly setSelectedConnector: (id: string | null) => void;
  readonly letters: LetterMap;
  readonly setLetter: (key: string, param: string | null) => void;
  readonly proposals: readonly Proposal[];
  readonly verdicts: Readonly<Record<string, AuditVerdict>>;
  readonly decideProposal: (p: Proposal, verdict: AuditVerdict | null) => void;
  readonly rev: string;
  readonly runs: Readonly<Partial<Record<"plan" | "build" | "verify", StationRun>>>;
  readonly busyStation: "plan" | "build" | "verify" | null;
  readonly runStation: (station: "plan" | "build" | "verify") => Promise<void>;
  readonly verifyOpen: boolean;
  readonly setVerifyOpen: (open: boolean) => void;
  readonly proofJump: ProofJumpTarget | null;
  readonly jumpToProof: (target: Omit<ProofJumpTarget, "nonce">) => void;
  readonly matrixJump: MatrixJumpTarget | null;
  readonly jumpToMatrix: (param: string, type?: string) => void;
}

const StudioCtx = createContext<StudioContextValue | null>(null);
export const useStudio = (): StudioContextValue => use(StudioCtx)!;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseMode(raw: string | null): StudioMode {
  if (raw === "bench" || raw === "matrix" || raw === "proof") return raw;
  return "bench";
}

export function StudioProvider({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const [mode, setModeRaw] = useState<StudioMode>(() => parseMode(rawQuery(router).get("mode")));
  const [sourceMode, setSourceModeRaw] = useState<SourceMode>("fixture");
  const userToggledSourceRef = useRef(false);
  const [fixtureId, setFixtureIdRaw] = useState<FixtureSpecId>("hcb");

  const setMode = useCallback(
    (next: StudioMode) => {
      setModeRaw(next);
      correctAddress(historyOf(router), (loc) => {
        const q = new URLSearchParams(loc.search);
        q.set("mode", next);
        return addressHref(loc.pathname, q, loc.hash);
      });
    },
    [router],
  );

  const setSourceMode = useCallback((next: SourceMode) => {
    userToggledSourceRef.current = true;
    setSourceModeRaw(next);
  }, []);

  const live = useLiveRevitFamilies(sourceMode === "live");

  // Default to Live Revit automatically when a connected Revit session appears (unless user chose Fixture).
  useEffect(() => {
    if (live.connected && !userToggledSourceRef.current) {
      setSourceModeRaw("live");
    }
  }, [live.connected]);

  const isUsingLiveSpec = sourceMode === "live" && live.captured !== null;
  const baseSpec: FamilySpec = isUsingLiveSpec ? live.captured!.spec : FIXTURE_SPECS[fixtureId];
  const specKey = isUsingLiveSpec
    ? `live:${live.captured!.familyId ?? live.captured!.familyName}`
    : `fixture:${fixtureId}`;

  const [sliceOverrides, setSliceOverrides] = useState<Readonly<Record<string, unknown>>>({});
  const spec = useMemo<FamilySpec>(() => {
    const prefix = `${specKey}/`;
    const mine = Object.entries(sliceOverrides).filter(([k]) => k.startsWith(prefix));
    if (!mine.length) return baseSpec;
    const next: FamilySpec = {
      ...baseSpec,
      connectors: { ...baseSpec.connectors },
      forms: { ...baseSpec.forms },
      nested: { ...baseSpec.nested },
    };
    for (const [k, val] of mine) {
      const [, part, ...idParts] = k.slice(prefix.length - 1).split("/");
      const id = idParts.join("/");
      if (part === "connectors" || part === "forms" || part === "nested") {
        (next[part] as Record<string, unknown>)[id] = val;
      }
    }
    return next;
  }, [baseSpec, sliceOverrides, specKey]);

  const types = useMemo(() => Object.keys(spec.types), [spec]);
  const [typeBySpec, setTypeBySpec] = useState<Readonly<Record<string, string>>>({
    "fixture:hcb": "HCB 40",
    "fixture:cap": Object.keys(CAP.types)[2] ?? Object.keys(CAP.types)[0]!,
  });
  const activeType = useMemo(() => {
    const chosen = typeBySpec[specKey];
    if (chosen && types.includes(chosen)) return chosen;
    return types[0] ?? "Default";
  }, [specKey, typeBySpec, types]);

  const setActiveType = useCallback(
    (t: string) => setTypeBySpec((prev) => ({ ...prev, [specKey]: t })),
    [specKey],
  );

  const [instance, setInstanceMap] = useState<Readonly<Record<string, boolean>>>({
    "Mixing Box": false,
    "Mixing Box OA Top": false,
  });
  const setInstance = useCallback(
    (name: string, val: boolean) => setInstanceMap((prev) => ({ ...prev, [name]: val })),
    [],
  );

  const [discharge, setDischarge] = useState<number>(3);

  const [stagedBySpec, setStagedBySpec] = useState<
    Readonly<Record<string, ReadonlyMap<string, StagedEdit>>>
  >({});
  const staged = useMemo(
    () => stagedBySpec[specKey] ?? new Map<string, StagedEdit>(),
    [specKey, stagedBySpec],
  );

  const stagedStrings = useMemo(() => {
    const out = new Map<string, string>();
    for (const [k, s] of staged) out.set(k, s.value);
    return out;
  }, [staged]);

  const stage = useCallback(
    (t: string, param: string, value: string, by: StagedBy) => {
      setStagedBySpec((all) => {
        const next = new Map(all[specKey] ?? []);
        const baseVal = spec.types[t]?.[param] ?? "";
        if (value === baseVal) next.delete(cellKey(t, param));
        else next.set(cellKey(t, param), { value, by });
        return { ...all, [specKey]: next };
      });
    },
    [spec, specKey],
  );

  const unstage = useCallback(
    (t: string, param: string) => {
      setStagedBySpec((all) => {
        const next = new Map(all[specKey] ?? []);
        next.delete(cellKey(t, param));
        return { ...all, [specKey]: next };
      });
    },
    [specKey],
  );

  const [verdicts, setVerdicts] = useState<Readonly<Record<string, AuditVerdict>>>({});
  const [flaggedEstimatedParams, setFlaggedEstimatedParams] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const discardAll = useCallback(() => {
    setStagedBySpec((all) => ({ ...all, [specKey]: new Map() }));
    setSliceOverrides((all) => {
      const prefix = `${specKey}/`;
      return Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(prefix)));
    });
    if (specKey === "fixture:hcb") {
      setVerdicts({});
      setFlaggedEstimatedParams(new Set());
    }
  }, [specKey]);

  const setSliceJson = useCallback(
    (part: SlicePart, id: string, value: unknown) => {
      const key = `${specKey}/${part}/${id}`;
      setSliceOverrides((all) => {
        if (value === null) {
          const { [key]: _, ...rest } = all;
          return rest;
        }
        return { ...all, [key]: value };
      });
    },
    [specKey],
  );

  const sliceEditCount = useMemo(
    () => Object.keys(sliceOverrides).filter((k) => k.startsWith(`${specKey}/`)).length,
    [sliceOverrides, specKey],
  );

  const [letters, setLetters] = useState<LetterMap>(DEFAULT_LETTERS);
  const setLetter = useCallback(
    (key: string, param: string | null) => setLetters((prev) => ({ ...prev, [key]: param })),
    [],
  );

  const env = useCallback(
    (t: string = activeType): Env => ({
      spec,
      type: t,
      staged: stagedStrings,
      instance,
      discharge,
    }),
    [spec, activeType, stagedStrings, instance, discharge],
  );

  const text = useCallback((param: string, t?: string) => shown(env(t), param), [env]);
  const literal = useCallback(
    (param: string, t: string = activeType) =>
      stagedStrings.get(cellKey(t, param)) ?? spec.types[t]?.[param],
    [activeType, spec, stagedStrings],
  );

  const evidence = useCallback(
    (param: string, t: string = activeType) =>
      evidenceOf(
        spec,
        letters,
        param,
        t,
        literal(param, t),
        flaggedEstimatedParams,
        isUsingLiveSpec,
      ),
    [spec, letters, activeType, literal, flaggedEstimatedParams, isUsingLiveSpec],
  );

  const uses = useMemo(() => usesOf(spec), [spec]);

  const findings = useMemo(
    () =>
      findingsOf(
        { spec, staged: stagedStrings, instance, discharge },
        isUsingLiveSpec ? (live.captured?.issues ?? []) : [],
        isUsingLiveSpec ? (live.captured?.unmodeledCount ?? 0) : 0,
      ),
    [spec, stagedStrings, instance, discharge, isUsingLiveSpec, live.captured],
  );

  const slices = useMemo(() => buildPartSlices(env(), uses), [env, uses]);
  const [activeSliceId, setActiveSliceIdRaw] = useState<string>("cabinet");
  const [selectedParam, setSelectedParam] = useState<string | null>(null);
  const [selectedConnector, setSelectedConnector] = useState<string | null>(null);

  const activeSlice = useMemo(
    () => slices.find((s) => s.id === activeSliceId) ?? slices[1] ?? slices[0]!,
    [slices, activeSliceId],
  );

  const setActiveSliceId = useCallback((id: string) => {
    setActiveSliceIdRaw(id);
    if (id.startsWith("duct-") || id.startsWith("pipe-") || id.startsWith("electrical-")) {
      setSelectedConnector(id);
    } else {
      setSelectedConnector(null);
    }
  }, []);

  const setFixtureId = useCallback((id: FixtureSpecId) => {
    setFixtureIdRaw(id);
    setActiveSliceIdRaw(id === "cap" ? "duct-supplyair" : "cabinet");
    setSelectedParam(null);
    setSelectedConnector(null);
  }, []);

  const proposals = useMemo(
    () =>
      !isUsingLiveSpec && spec.family.name === HCB.family.name ? proposalsOf(spec, letters) : [],
    [isUsingLiveSpec, spec, letters],
  );

  const decideProposal = useCallback(
    (p: Proposal, verdict: AuditVerdict | null) => {
      setVerdicts((prev) => {
        if (!verdict) {
          const { [p.id]: _, ...rest } = prev;
          return rest;
        }
        return { ...prev, [p.id]: verdict };
      });
      if (verdict === "kept") {
        stage(p.type, p.param, p.value, "pea");
        setFlaggedEstimatedParams((prev) => {
          const next = new Set(prev);
          next.delete(p.param);
          return next;
        });
      } else if (verdict === "estimated") {
        stage(p.type, p.param, p.value, "pea");
        setFlaggedEstimatedParams((prev) => new Set(prev).add(p.param));
      } else {
        unstage(p.type, p.param);
        setFlaggedEstimatedParams((prev) => {
          const next = new Set(prev);
          next.delete(p.param);
          return next;
        });
      }
    },
    [stage, unstage],
  );

  const rev = useMemo(
    () =>
      revOf(
        JSON.stringify([
          specKey,
          [...staged],
          sliceEditCount,
          isUsingLiveSpec ? live.captured?.capturedAt : "",
        ]),
      ),
    [specKey, staged, sliceEditCount, isUsingLiveSpec, live.captured?.capturedAt],
  );

  const [runsBySpec, setRunsBySpec] = useState<
    Readonly<Record<string, Partial<Record<"plan" | "build" | "verify", StationRun>>>>
  >({});
  const runs = useMemo(() => runsBySpec[specKey] ?? {}, [runsBySpec, specKey]);
  const [busyStation, setBusyStation] = useState<"plan" | "build" | "verify" | null>(null);
  const [verifyOpen, setVerifyOpen] = useState(false);

  const runStation = useCallback(
    async (station: "plan" | "build" | "verify") => {
      setBusyStation(station);
      await delay(station === "plan" ? 320 : 620);
      const changes = staged.size + sliceEditCount;
      const blockingCount = findings.filter((f) => f.blocking).length;
      const warningsCount = findings.filter((f) => f.id.startsWith("dangle") || f.blocking).length;
      const at = new Date().toISOString().slice(11, 19);
      let nextRun: StationRun;
      if (station === "plan") {
        nextRun = {
          rev,
          at,
          text: `${changes} staged · basis ${rev}`,
          tone: "done",
        };
      } else if (station === "build") {
        nextRun = {
          rev,
          at,
          text: blockingCount ? `built · residue ${blockingCount}` : "converged · residue 0",
          tone: blockingCount ? "caution" : "done",
        };
      } else {
        nextRun = {
          rev,
          at,
          text: `4 views · ${warningsCount} load warnings`,
          tone: warningsCount ? "caution" : "done",
        };
        setVerifyOpen(true);
      }
      setRunsBySpec((prev) => ({
        ...prev,
        [specKey]: { ...prev[specKey], [station]: nextRun },
      }));
      setBusyStation(null);
    },
    [findings, rev, sliceEditCount, specKey, staged.size],
  );

  const [proofJump, setProofJump] = useState<ProofJumpTarget | null>(null);
  const jumpToProof = useCallback(
    (target: Omit<ProofJumpTarget, "nonce">) => {
      setProofJump({ ...target, nonce: Date.now() });
      setMode("proof");
    },
    [setMode],
  );

  const [matrixJump, setMatrixJump] = useState<MatrixJumpTarget | null>(null);
  const jumpToMatrix = useCallback(
    (param: string, type?: string) => {
      const targetType = type ?? activeType;
      setActiveType(targetType);
      setSelectedParam(param);
      setMatrixJump({ param, type: targetType, nonce: Date.now() });
      setMode("matrix");
    },
    [activeType, setActiveType, setMode],
  );

  const value: StudioContextValue = {
    mode,
    setMode,
    sourceMode,
    setSourceMode,
    fixtureId,
    setFixtureId,
    live,
    isUsingLiveSpec,
    spec,
    specKey,
    types,
    activeType,
    setActiveType,
    instance,
    setInstance,
    discharge,
    setDischarge,
    staged,
    stage,
    unstage,
    discardAll,
    setSliceJson,
    sliceEditCount,
    env,
    text,
    literal,
    evidence,
    uses,
    findings,
    slices,
    activeSliceId,
    setActiveSliceId,
    activeSlice,
    selectedParam,
    setSelectedParam,
    selectedConnector,
    setSelectedConnector,
    letters,
    setLetter,
    proposals,
    verdicts,
    decideProposal,
    rev,
    runs,
    busyStation,
    runStation,
    verifyOpen,
    setVerifyOpen,
    proofJump,
    jumpToProof,
    matrixJump,
    jumpToMatrix,
  };

  return <StudioCtx value={value}>{children}</StudioCtx>;
}
