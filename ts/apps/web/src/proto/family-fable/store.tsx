/**
 * One stand-in Work for the whole round, shared by every variant, so an edit staged in one
 * concept is still staged when the switcher moves to the next (the variants sit under one light).
 * Stands in for Host Work: staged cells with human / Pea provenance, written cells, selection.
 */
import { createContext, use, useCallback, useMemo, useState, type ReactNode } from "react";
import {
  SPECS,
  cellKey,
  findingsOf,
  shown,
  usesOf,
  type Env,
  type FamilySpec,
  type Finding,
  type SpecId,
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

export type By = "human" | "pea";
export type SlicePart = "connectors" | "forms" | "nested";
/** Staged structural edits (a connector, a form, a nested family), keyed `spec/part/id`. */
type Slices = Readonly<Record<string, unknown>>;
export interface Staged {
  readonly value: string;
  readonly by: By;
}
export type Sel =
  | { readonly kind: "param"; readonly id: string }
  | { readonly kind: "connector"; readonly id: string }
  | { readonly kind: "toggle"; readonly id: string }
  | { readonly kind: "form"; readonly id: string }
  | { readonly kind: "nested"; readonly id: string }
  | { readonly kind: "verify"; readonly id: string }
  | null;

interface Store {
  readonly specId: SpecId;
  readonly spec: FamilySpec;
  readonly setSpecId: (id: SpecId) => void;
  readonly type: string;
  readonly setType: (type: string) => void;
  readonly types: readonly string[];
  readonly staged: ReadonlyMap<string, Staged>;
  readonly stage: (type: string, param: string, value: string, by: By) => void;
  readonly unstage: (type: string, param: string) => void;
  /** The stand-in host write: staged cells become the family's values. */
  readonly write: () => number;
  readonly discard: () => void;
  readonly instance: Readonly<Record<string, boolean>>;
  readonly setInstance: (name: string, value: boolean) => void;
  readonly letters: LetterMap;
  readonly setLetter: (key: string, param: string | null) => void;
  readonly sel: Sel;
  readonly setSel: (sel: Sel) => void;
  readonly decided: Readonly<Record<string, "kept" | "dropped">>;
  readonly decide: (proposal: Proposal, verdict: "kept" | "dropped" | null) => void;
  readonly proposals: readonly Proposal[];
  readonly env: (type?: string) => Env;
  readonly text: (param: string, type?: string) => string;
  readonly evidence: (param: string, type?: string) => Evidence;
  readonly uses: ReadonlyMap<string, readonly Use[]>;
  readonly findings: readonly Finding[];
  /** Staged project values on loaded families (the fleet), keyed `family / type / param`. */
  /** Stage one structural slice edited as JSON; null restores the captured one. */
  readonly setSlice: (part: SlicePart, id: string, value: unknown | null) => void;
  readonly sliceCount: number;
  /** Changes whenever anything staged changes: what a plan, a build and a verify stand on. */
  readonly rev: string;
  readonly fleetStaged: ReadonlyMap<string, Staged>;
  readonly stageFleet: (key: string, value: string | null, by: By) => void;
}
export const fleetKey = (family: string, type: string, param: string) =>
  `${family}\u0000${type}\u0000${param}`;

const Ctx = createContext<Store | null>(null);
export const useFoundry = (): Store => use(Ctx)!;

export function FoundryProvider({ children }: { children: ReactNode }) {
  const [specId, setSpec] = useState<SpecId>("hcb");
  const [slices, setSlices] = useState<Slices>({});
  const spec = useMemo((): FamilySpec => {
    const base = SPECS[specId];
    const mine = Object.entries(slices).filter(([k]) => k.startsWith(`${specId}/`));
    if (!mine.length) return base;
    const next = {
      ...base,
      connectors: { ...base.connectors },
      forms: { ...base.forms },
      nested: { ...base.nested },
    };
    for (const [k, v] of mine) {
      const [, part, id] = k.split("/") as [string, SlicePart, string];
      (next[part] as Record<string, unknown>)[id] = v;
    }
    return next;
  }, [specId, slices]);
  const types = useMemo(() => Object.keys(spec.types), [spec]);
  const [typeOf, setTypeOf] = useState<Partial<Record<SpecId, string>>>({ hcb: "HCB 40" });
  const type = typeOf[specId] ?? types[0]!;
  const [stagedOf, setStagedOf] = useState<Record<SpecId, ReadonlyMap<string, Staged>>>({
    hcb: new Map(),
    cap: new Map(),
  });
  const [writtenOf, setWrittenOf] = useState<Record<SpecId, ReadonlyMap<string, string>>>({
    hcb: new Map(),
    cap: new Map(),
  });
  const [instance, setInst] = useState<Record<string, boolean>>({
    "Mixing Box": false,
    "Mixing Box OA Top": false,
  });
  const [letters, setLetters] = useState<LetterMap>(DEFAULT_LETTERS);
  const [sel, setSel] = useState<Sel>(null);
  const [decided, setDecided] = useState<Record<string, "kept" | "dropped">>({});
  const [staged, written] = [stagedOf[specId], writtenOf[specId]];
  const [fleetStaged, setFleetStaged] = useState<ReadonlyMap<string, Staged>>(new Map());
  const stageFleet = useCallback(
    (key: string, value: string | null, by: By) =>
      setFleetStaged((all) => {
        const next = new Map(all);
        if (value === null) next.delete(key);
        else next.set(key, { value, by });
        return next;
      }),
    [],
  );

  /** Written values under staged ones: what the evaluator and every cell read. */
  const values = useMemo(() => {
    const out = new Map(written);
    for (const [k, s] of staged) out.set(k, s.value);
    return out;
  }, [staged, written]);

  const stage = useCallback(
    (t: string, param: string, value: string, by: By) =>
      setStagedOf((all) => {
        const next = new Map(all[specId]);
        const base = writtenOf[specId].get(cellKey(t, param)) ?? spec.types[t]?.[param] ?? "";
        if (value === base) next.delete(cellKey(t, param));
        else next.set(cellKey(t, param), { value, by });
        return { ...all, [specId]: next };
      }),
    [spec, specId, writtenOf],
  );
  const unstage = useCallback(
    (t: string, param: string) =>
      setStagedOf((all) => {
        const next = new Map(all[specId]);
        next.delete(cellKey(t, param));
        return { ...all, [specId]: next };
      }),
    [specId],
  );
  const write = useCallback(() => {
    const n = staged.size;
    setWrittenOf((all) => ({ ...all, [specId]: values }));
    setStagedOf((all) => ({ ...all, [specId]: new Map() }));
    return n;
  }, [specId, staged, values]);
  const discard = useCallback(() => {
    setStagedOf((all) => ({ ...all, [specId]: new Map() }));
    setDecided({});
  }, [specId]);

  const env = useCallback(
    (t: string = type): Env => ({ spec, type: t, staged: values, instance }),
    [spec, type, values, instance],
  );
  const text = useCallback((param: string, t?: string) => shown(env(t), param), [env]);
  const literal = useCallback(
    (param: string, t: string) => values.get(cellKey(t, param)) ?? spec.types[t]?.[param],
    [spec, values],
  );
  const evidence = useCallback(
    (param: string, t: string = type) => evidenceOf(spec, letters, param, t, literal(param, t)),
    [spec, letters, type, literal],
  );
  const uses = useMemo(() => usesOf(spec), [spec]);
  const findings = useMemo(
    () => findingsOf({ spec, staged: values, instance }),
    [spec, values, instance],
  );
  const proposals = useMemo(
    () => (specId === "hcb" ? proposalsOf(spec, letters) : []),
    [spec, specId, letters],
  );
  const decide = useCallback(
    (p: Proposal, verdict: "kept" | "dropped" | null) => {
      setDecided((d) => {
        const { [p.id]: _, ...rest } = d;
        return verdict ? { ...rest, [p.id]: verdict } : rest;
      });
      if (verdict === "kept") stage(p.type, p.param, p.value, "pea");
      else unstage(p.type, p.param);
    },
    [stage, unstage],
  );

  const store: Store = {
    specId,
    spec,
    setSpecId: (id) => (setSpec(id), setSel(null)),
    type,
    setType: (t) => setTypeOf((all) => ({ ...all, [specId]: t })),
    types,
    staged,
    stage,
    unstage,
    write,
    discard,
    instance,
    setInstance: (name, value) => setInst((i) => ({ ...i, [name]: value })),
    letters,
    setLetter: (key, param) => setLetters((l) => ({ ...l, [key]: param })),
    sel,
    setSel,
    decided,
    decide,
    proposals,
    env,
    text,
    evidence,
    uses,
    findings,
    setSlice: (part, id, value) =>
      setSlices((all) => {
        const { [`${specId}/${part}/${id}`]: _, ...rest } = all;
        return value === null ? rest : { ...rest, [`${specId}/${part}/${id}`]: value };
      }),
    sliceCount: Object.keys(slices).filter((k) => k.startsWith(`${specId}/`)).length,
    rev: revOf(JSON.stringify([specId, [...staged], [...written], slices])),
    fleetStaged,
    stageFleet,
  };
  return <Ctx value={store}>{children}</Ctx>;
}

/** A short stable hash for plan bases and receipts (FNV-1a, 7 hex). */
export const revOf = (text: string) => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0).toString(16) + "0000000").slice(0, 7);
};

/** The stand-in host answers after a beat, so pending and settled states are both visible. */
export const hostBeat = (ms = 500) => new Promise<void>((done) => setTimeout(done, ms));
