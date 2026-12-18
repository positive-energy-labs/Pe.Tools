/**
 * The data-model settlement under test. Six things that today's contracts blend are separate
 * records here, and every challenger stores exactly these bytes:
 *
 *  identity        `project` and `model` ids are minted once and never derived from a path, a
 *                  machine, an Autodesk GUID or a Revit document key.
 *  authorship      lives only on a `commit` (who, human or agent, on whose behalf, when).
 *  model content   a `content` record: what was read, where it was searched, what was omitted.
 *                  No time, no opening, no document key, no reader. Two readings of the same
 *                  model state are the same record.
 *  opening/session a `sighting`: who saw that content, when, through which opening and which
 *                  (path-bearing, Autodesk-shaped) document key.
 *  known ancestry  `commit.parents` names only ancestors the author chose to publish. Private
 *                  ancestry is a local-only ref and never enters a hashed record.
 *  rule versions   a `rules` record with an explicit `basedOn` lineage. A `derivation` is keyed
 *                  by (tool, inputs, rules) alone, so two people who compute the same thing get
 *                  the same record and two rule versions over one observation get two.
 *  coverage        on `content`: the exact searched boxes, the capture's own rule limits and
 *                  every gap. A derivation that asks beyond them answers with a gap.
 */
import { type Obj, parse } from "./canon.ts";

export interface Actor {
  readonly id: string;
  readonly kind: "human" | "agent";
  readonly name: string;
  /** An agent acts for a person; the person is still named. */
  readonly onBehalfOf?: string;
}

export interface BlobRef {
  readonly sha256: string;
  readonly sizeBytes: number;
}
export type Aabb = readonly [number, number, number, number, number, number];

export interface ProjectRecord {
  kind: "project";
  format: "pe.project/lab1";
  projectId: string;
  name: string;
}
export interface ModelRecord {
  kind: "model";
  projectId: string;
  modelId: string;
  name: string;
}
export interface ChunkRef extends BlobRef {
  uniqueId: string;
  versionGuid: string;
  representation: "native-mesh" | "native-curves";
}
export interface ContentRecord {
  kind: "content";
  schema: "pe.observation-content/lab1";
  modelId: string;
  /** Digest of every (uniqueId, versionGuid) the capture resolved: the model state it stands for. */
  modelState: string;
  captureRules: {
    ruleVersion: string;
    detail: "outline" | "mesh" | "mesh-with-curves";
    categories: string[];
    /** Limits baked into the capture. A later question past them cannot be answered from it. */
    tolerances: Record<string, number>;
  };
  searches: { boxes: Aabb[]; detail: string }[];
  coverage: { placement: string; subjectUniqueId: string | null; reason: string; count: number; box: Aabb | null }[];
  sources: { placement: string; availability: "loaded" | "unloaded"; toHost: number[]; sourceVersion: string | null }[];
  chunks: ChunkRef[];
  snapshots: ({ role: string } & BlobRef)[];
  scene: BlobRef | null;
}
export interface SightingRecord {
  kind: "sighting";
  content: string;
  observedAt: string;
  by: string;
  /** Revit's opening fence (ADR 0060): dies on every reopen. */
  opening: { incarnationId: string; openId: string; keyEpoch: number };
  /** The SDK document key: embeds a path or Autodesk cloud GUIDs. Evidence, never identity. */
  documentKey: string;
  revision: number;
  session: Record<string, unknown>;
}
export interface RulesRecord {
  kind: "rules";
  family: string;
  version: string;
  scope: "firm" | "personal";
  values: Record<string, number>;
  basedOn: string | null;
  owner: string;
}
export interface DerivationRecord {
  kind: "derivation";
  tool: { name: string; version: string };
  inputs: { role: string; content: string }[];
  rules: string;
  result: unknown;
  omissions: string[];
}
export interface WorkRecord {
  kind: "work";
  route: string;
  scope: string;
  doc: any;
  /** Other records this Work names (the active rule set), so reachability follows them. */
  refs?: string[];
}
export interface NoteRecord {
  kind: "note";
  text: string;
  attachments: BlobRef[];
}
export interface CommitRecord {
  kind: "commit";
  projectId: string;
  parents: string[];
  author: Actor;
  at: string;
  act: "init" | "observe" | "derive" | "edit" | "publish" | "adopt" | "undo";
  message: string;
  /** The whole Work at this point: key -> work record id. */
  work: Record<string, string>;
  /** Evidence this commit introduces (sightings, rules, derivations, notes, models). */
  adds: string[];
  /** The derivations this change was made because of. */
  because: string[];
  undoes?: string;
  adopt?: {
    base: string | null;
    current: string;
    chosen: string;
    resolutions: { workKey: string; target: string; take: "chosen" | "current"; current: unknown; chosen: unknown }[];
  };
}

/** The one definition of reachability. Every store's closure agrees with this. */
export function refsOf(o: Obj): string[] {
  if (o.kind === "blob") return [];
  const r = parse<any>(o);
  switch (o.kind) {
    case "commit":
      return [...r.parents, ...Object.values<string>(r.work), ...r.adds, ...r.because];
    case "sighting":
      return [r.content];
    case "content":
      return [
        ...r.chunks.map((c: BlobRef) => c.sha256),
        ...r.snapshots.map((s: BlobRef) => s.sha256),
        ...(r.scene ? [r.scene.sha256] : []),
      ];
    case "derivation":
      return [...r.inputs.map((i: { content: string }) => i.content), r.rules];
    case "rules":
      return r.basedOn ? [r.basedOn] : [];
    case "note":
      return r.attachments.map((a: BlobRef) => a.sha256);
    case "work":
      return r.refs ?? [];
    default:
      return [];
  }
}

export const RECORD_KINDS = ["project", "model", "content", "sighting", "rules", "derivation", "work", "note", "commit"] as const;

export interface RefUpdate {
  name: string;
  /** Compare-and-swap: undefined skips the check, null requires absence. */
  expect?: string | null;
  /** null deletes. */
  to: string | null;
}

export interface ShareStats {
  file: string;
  bytes: number;
  objects: number;
  heads: Record<string, string>;
}
export interface ImportResult {
  /** `ok` false means nothing was changed. */
  ok: boolean;
  problem?: string;
  heads: Record<string, string>;
  newObjects: number;
  knownObjects: number;
  newBytes: number;
}
export interface DiskStats {
  files: number;
  apparentBytes: number;
  allocatedBytes: number;
}

/**
 * What a challenger must do. Graph walks, queries, export and import are deliberately on the
 * store, so each backend answers them with its own machinery (file walks, recursive SQL, git
 * plumbing) and pays its own price.
 */
export interface Store {
  readonly backend: "cas" | "sqlite" | "git" | "hybrid";
  readonly dir: string;
  /** All objects durable, then all ref moves, or nothing visible. At most one commit per call. */
  write(objs: Obj[], refs: RefUpdate[], note: string): Promise<void>;
  has(id: string): Promise<boolean>;
  get(id: string): Promise<Obj | null>;
  getMany(ids: string[]): Promise<(Obj | null)[]>;
  refs(prefix?: string): Promise<Record<string, string>>;
  listKind(kind: string): Promise<string[]>;
  /** Every object reachable from `heads` and not reachable from `haves`. */
  closure(heads: string[], haves: string[]): Promise<string[]>;
  /** Commit ids, the commit itself first. */
  ancestors(commit: string): Promise<string[]>;
  mergeBase(a: string, b: string): Promise<string | null>;
  /** Records of `kind` that reference `id` directly. */
  referrers(id: string, kind: string): Promise<string[]>;
  exportShare(file: string, heads: Record<string, string>, haves: string[]): Promise<ShareStats>;
  /** Verifies every byte and every dependency before anything becomes visible. Moves no ref. */
  importShare(file: string): Promise<ImportResult>;
  /** Re-hash everything; never repairs. */
  verify(): Promise<{ objects: number; bytes: number; problems: string[] }>;
  /** Bring a store that was killed mid-write back to a writable state. */
  recover(): Promise<string[]>;
  /** Drop everything no ref reaches, and its bytes. */
  gc(): Promise<{ removed: number }>;
  /** Housekeeping the backend wants (repack, checkpoint). */
  compact(): Promise<void>;
  disk(): DiskStats;
  close(): Promise<void>;
}

export function diskOf(dir: string, fs: typeof import("node:fs"), path: typeof import("node:path")): DiskStats {
  const out = { files: 0, apparentBytes: 0, allocatedBytes: 0 };
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const s = fs.statSync(p);
        out.files++;
        out.apparentBytes += s.size;
        out.allocatedBytes += s.blocks * 512;
      }
    }
  };
  if (fs.existsSync(dir)) {
    if (fs.statSync(dir).isDirectory()) walk(dir);
    else {
      const s = fs.statSync(dir);
      out.files = 1;
      out.apparentBytes = s.size;
      out.allocatedBytes = s.blocks * 512;
    }
  }
  return out;
}
