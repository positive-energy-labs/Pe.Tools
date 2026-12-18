/**
 * The project as a designer or an agent uses it, written once over the `Store` interface so
 * all three challengers run the same acts and must end with the same ids.
 *
 * Lines are refs: `<designer>/main` is published, anything under `local/` never leaves the
 * machine. A share names published lines only.
 */
import { type Obj, blob, canon, parse, record } from "./canon.ts";
import type { Actor, CommitRecord, ContentRecord, DerivationRecord, ImportResult, RulesRecord, ShareStats, SightingRecord, Store, WorkRecord } from "./model.ts";
import type { Capture } from "./payload.ts";

export const TOOL = { name: "ducts.open-end-join", version: "lab1" };
const PARAMS_ROUTE = "parameter-values";

export interface Conflict {
  workKey: string;
  target: string;
  base: unknown;
  current: unknown;
  chosen: unknown;
}
export type Resolution = { workKey: string; target: string; take: "chosen" | "current" };

const same = (a: unknown, b: unknown) => (a === undefined) === (b === undefined) && canon(a ?? null) === canon(b ?? null);
const keyOf = (w: { route: string; scope: string }) => `${w.route}/${w.scope}`;
export const targetKey = (uniqueId: string, parameter: string) => `${uniqueId}#${parameter}`;

/** The comparable units of one Work: each target of a parameter Work, else the whole document. */
function units(w: WorkRecord | undefined): Record<string, unknown> {
  if (!w) return {};
  return w.route === PARAMS_ROUTE ? (w.doc.targets as Record<string, unknown>) : { "": w.doc };
}

/**
 * The decision a saved duct capture supports: is the open end's nearest vacant, opposed port
 * within the firm's auto-join gap? A proxy for the real walk (Track 4 owns that); what matters
 * here is that the answer is a pure function of (capture, rules) and says so when the capture
 * cannot support the rule asked.
 */
export function classifyOpenEnds(snapshot: any, rules: Record<string, number>, captured: Record<string, number>) {
  const limit = rules.autoJoinGapIn!;
  const omissions: string[] = [];
  const answerable = limit <= (captured.candidateBoxIn ?? Infinity);
  if (!answerable) omissions.push(`the capture only looked for candidates within ${captured.candidateBoxIn} in; a ${limit} in rule cannot be answered from it`);
  const vacant = (elementId: number, connector: number) =>
    [...snapshot.nodes, ...snapshot.segments].find((n: any) => n.id === elementId)?.connectors.find((c: any) => c.index === connector)?.connectedTo == null;
  const issues = (snapshot.issues as any[])
    .filter((i) => i.kind === "open-end")
    .map((i) => {
      const best = (i.near.ports as any[]).filter((p) => p.opposed && vacant(p.elementId, p.connector)).sort((a, b) => a.gapIn - b.gapIn)[0];
      return {
        port: `${i.elementId}:${i.connector}`,
        nearest: best ? { port: `${best.elementId}:${best.connector}`, gapIn: best.gapIn } : null,
        limitIn: limit,
        verdict: !answerable ? "unanswerable" : best && best.gapIn <= limit ? "auto-join" : "open-end",
      };
    });
  return { result: { issues }, omissions };
}

export class Project {
  readonly store: Store;
  readonly projectId: string;
  constructor(store: Store, projectId: string) {
    this.store = store;
    this.projectId = projectId;
  }

  static async create(store: Store, o: { projectId: string; modelId: string; name: string; line: string; author: Actor; at: string }) {
    const p = new Project(store, o.projectId);
    const proj = record({ kind: "project", format: "pe.project/lab1", projectId: o.projectId, name: o.name });
    const model = record({ kind: "model", projectId: o.projectId, modelId: o.modelId, name: o.name });
    await p.commit(o.line, { author: o.author, at: o.at, act: "init", message: `Create project ${o.name}`, adds: { top: [proj.id, model.id], objs: [proj, model] } });
    return p;
  }

  async head(line: string): Promise<string | null> {
    return (await this.store.refs(line))[line] ?? null;
  }
  async read<T>(id: string): Promise<T> {
    const o = await this.store.get(id);
    if (!o) throw new Error(`object ${id} is not in this store`);
    return parse<T>(o);
  }
  async workAt(commit: string | null): Promise<Record<string, WorkRecord>> {
    if (!commit) return {};
    const c = await this.read<CommitRecord>(commit);
    const keys = Object.keys(c.work);
    const got = await this.store.getMany(keys.map((k) => c.work[k]!));
    return Object.fromEntries(keys.map((k, i) => [k, parse<WorkRecord>(got[i]!)]));
  }

  async commit(
    line: string,
    o: {
      author: Actor;
      at: string;
      act: CommitRecord["act"];
      message: string;
      work?: WorkRecord[];
      adds?: { top: string[]; objs: Obj[] };
      because?: string[];
      parents?: string[];
      undoes?: string;
      adopt?: CommitRecord["adopt"];
    },
  ): Promise<string> {
    if (Number.isNaN(Date.parse(o.at)) || new Date(o.at).toISOString() !== o.at) throw new Error(`commit time ${o.at} is not a canonical UTC instant`);
    const cur = await this.head(line);
    const parents = o.parents ?? (cur ? [cur] : []);
    const work: Record<string, string> = parents[0] ? { ...(await this.read<CommitRecord>(parents[0])).work } : {};
    const workObjs = (o.work ?? []).map((w) => record(w));
    (o.work ?? []).forEach((w, i) => (work[keyOf(w)] = workObjs[i]!.id));
    const c = record<CommitRecord>({
      kind: "commit",
      projectId: this.projectId,
      parents,
      author: o.author,
      at: o.at,
      act: o.act,
      message: o.message,
      work,
      adds: [...(o.adds?.top ?? [])].sort(),
      because: [...(o.because ?? [])].sort(),
      undoes: o.undoes,
      adopt: o.adopt,
    });
    await this.store.write([...(o.adds?.objs ?? []), ...workObjs, c], [{ name: line, expect: cur, to: c.id }], `${o.act}: ${o.message}`);
    return c.id;
  }

  /** One reading of the model. Content and sighting are separate records by construction. */
  async observe(
    line: string,
    o: {
      author: Actor;
      at: string;
      modelId: string;
      capture: Capture;
      snapshots: { role: string; bytes: Buffer }[];
      captureRules: ContentRecord["captureRules"];
      opening: SightingRecord["opening"];
      documentKey: string;
      revision: number;
      session: Record<string, unknown>;
    },
  ) {
    const blobs = [...o.capture.chunks.map((c) => blob(c.bytes)), ...o.snapshots.map((s) => blob(s.bytes)), blob(o.capture.scene)];
    const snaps = blobs.slice(o.capture.chunks.length, -1);
    const scene = blobs[blobs.length - 1]!;
    const content = record<ContentRecord>({
      kind: "content",
      schema: "pe.observation-content/lab1",
      modelId: o.modelId,
      modelState: o.capture.modelState,
      captureRules: o.captureRules,
      searches: o.capture.searches,
      coverage: o.capture.coverage,
      sources: o.capture.sources,
      chunks: o.capture.chunks.map(({ bytes: _b, ...ref }) => ref),
      snapshots: o.snapshots.map((s, i) => ({ role: s.role, sha256: snaps[i]!.id, sizeBytes: s.bytes.byteLength })),
      scene: { sha256: scene.id, sizeBytes: o.capture.scene.byteLength },
    });
    const sighting = record<SightingRecord>({
      kind: "sighting",
      content: content.id,
      observedAt: o.at,
      by: o.author.onBehalfOf ?? o.author.id,
      opening: o.opening,
      documentKey: o.documentKey,
      revision: o.revision,
      session: o.session,
    });
    const objs = [...blobs, content, sighting];
    const unique = new Map(objs.map((x) => [x.id, x]));
    let newBytes = 0;
    let newObjects = 0;
    for (const x of unique.values())
      if (!(await this.store.has(x.id))) {
        newBytes += x.bytes.byteLength;
        newObjects++;
      }
    const t0 = performance.now();
    const commit = await this.commit(line, { author: o.author, at: o.at, act: "observe", message: `Observe ${o.capture.chunks.length} elements`, adds: { top: [sighting.id], objs: [...unique.values()] } });
    return {
      commit,
      contentId: content.id,
      sightingId: sighting.id,
      offeredBytes: objs.reduce((n, x) => n + x.bytes.byteLength, 0),
      offeredObjects: objs.length,
      newBytes,
      newObjects,
      writeMs: performance.now() - t0,
      /** What Living Project's manifest id would be: it binds time, opening and document key. */
      sessionBoundId: record({ kind: "lp-manifest", content: parse(content), observedAt: o.at, opening: o.opening, documentKey: o.documentKey } as any).id,
    };
  }

  async addRules(line: string, o: { author: Actor; at: string; rules: Omit<RulesRecord, "kind">; activate: boolean; message: string }) {
    const r = record<RulesRecord>({ kind: "rules", ...o.rules });
    await this.commit(line, {
      author: o.author,
      at: o.at,
      act: "edit",
      message: o.message,
      adds: { top: [r.id], objs: [r] },
      work: o.activate ? [{ kind: "work", route: "criteria", scope: "ducts", doc: { rules: r.id, version: o.rules.version, values: o.rules.values }, refs: [r.id] }] : [],
    });
    return r.id;
  }

  /** Derive under the line's active rules (or `rulesId`). Same tool, inputs and rules: same record. */
  async derive(line: string, o: { author: Actor; at: string; contentId: string; rulesId?: string }) {
    const head = await this.head(line);
    const rulesId = o.rulesId ?? (await this.workAt(head))["criteria/ducts"]!.doc.rules;
    const content = await this.read<ContentRecord>(o.contentId);
    const rules = await this.read<RulesRecord>(rulesId);
    const snap = content.snapshots.find((s) => s.role === "ducts-fc4-extension")!;
    const snapshot = JSON.parse(Buffer.from((await this.store.get(snap.sha256))!.bytes).toString());
    const { result, omissions } = classifyOpenEnds(snapshot, rules.values, content.captureRules.tolerances);
    const d = record<DerivationRecord>({ kind: "derivation", tool: TOOL, inputs: [{ role: "ducts-fc4-extension", content: o.contentId }], rules: rulesId, result, omissions });
    const reused = await this.store.has(d.id);
    const commit = await this.commit(line, { author: o.author, at: o.at, act: "derive", message: `Classify open ends under ${rules.family} v${rules.version}`, adds: { top: [d.id], objs: [d] } });
    return { derivationId: d.id, reused, result, omissions, commit };
  }

  async setParams(
    line: string,
    o: { author: Actor; at: string; message: string; scope: string; values: { uniqueId: string; parameter: string; value: unknown }[]; because?: string[]; act?: CommitRecord["act"]; note?: { top: string[]; objs: Obj[] } },
  ) {
    const cur = (await this.workAt(await this.head(line)))[`${PARAMS_ROUTE}/${o.scope}`];
    const targets: Record<string, unknown> = { ...(cur?.doc.targets ?? {}) };
    for (const v of o.values) {
      const k = targetKey(v.uniqueId, v.parameter);
      if (v.value === null) delete targets[k];
      else targets[k] = { target: { uniqueId: v.uniqueId, parameter: v.parameter }, value: v.value };
    }
    return this.commit(line, { author: o.author, at: o.at, act: o.act ?? "edit", message: o.message, work: [{ kind: "work", route: PARAMS_ROUTE, scope: o.scope, doc: { targets } }], because: o.because, adds: o.note });
  }

  /** Every commit behind `head`, oldest first: the one timeline people and agents share. */
  async timeline(head: string) {
    const ids = await this.store.ancestors(head);
    const got = await this.store.getMany(ids);
    return ids
      .map((id, i) => ({ id, ...parse<CommitRecord>(got[i]!) }))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1))
      .map((c) => ({ id: c.id, at: c.at, by: c.author.id, kind: c.author.kind, onBehalfOf: c.author.onBehalfOf ?? null, act: c.act, message: c.message, undoes: c.undoes ?? null, parents: c.parents.length }));
  }

  /** Reverse one commit's Work changes with a new commit. Nothing is rewritten. */
  async undo(line: string, o: { author: Actor; at: string; commit: string }) {
    const c = await this.read<CommitRecord>(o.commit);
    const before = await this.workAt(c.parents[0] ?? null);
    const after = await this.workAt(o.commit);
    const now = await this.workAt(await this.head(line));
    const out: WorkRecord[] = [];
    const blocked: Conflict[] = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const [b, a, n] = [units(before[key]), units(after[key]), units(now[key])];
      const next = { ...n };
      let touched = false;
      for (const t of new Set([...Object.keys(b), ...Object.keys(a)])) {
        if (same(b[t], a[t])) continue;
        if (!same(n[t], a[t])) blocked.push({ workKey: key, target: t, base: a[t], current: n[t], chosen: b[t] });
        else {
          touched = true;
          if (b[t] === undefined) delete next[t];
          else next[t] = b[t];
        }
      }
      const shape = now[key] ?? after[key]!;
      if (touched) out.push(shape.route === PARAMS_ROUTE ? { ...shape, doc: { targets: next } } : { ...(before[key] ?? shape) });
    }
    if (blocked.length) return { kind: "blocked" as const, blocked };
    return { kind: "undone" as const, commit: await this.commit(line, { author: o.author, at: o.at, act: "undo", message: `Undo: ${c.message}`, work: out, undoes: o.commit }) };
  }

  /**
   * Adopt another line's design into `line` (ADR 0075): three-way by target against the merge
   * base. Either every affected Work lands in one commit with both parents, or nothing is
   * written and the conflicts come back. The chosen line is never consumed.
   */
  async adopt(line: string, o: { author: Actor; at: string; chosen: string; resolutions: Resolution[]; message?: string }) {
    const current = (await this.head(line))!;
    const base = await this.store.mergeBase(current, o.chosen);
    const [b, l, c] = await Promise.all([this.workAt(base), this.workAt(current), this.workAt(o.chosen)]);
    const conflicts: Conflict[] = [];
    const taken: NonNullable<CommitRecord["adopt"]>["resolutions"] = [];
    const out: WorkRecord[] = [];
    for (const key of [...new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(c)])].sort()) {
      const [ub, ul, uc] = [units(b[key]), units(l[key]), units(c[key])];
      const next = { ...ul };
      let touched = false;
      const set = (t: string, v: unknown) => {
        touched = true;
        if (v === undefined) delete next[t];
        else next[t] = v;
      };
      for (const t of [...new Set([...Object.keys(ub), ...Object.keys(ul), ...Object.keys(uc)])].sort()) {
        if (same(ul[t], uc[t]) || same(uc[t], ub[t])) continue;
        if (same(ul[t], ub[t])) set(t, uc[t]);
        else {
          const r = o.resolutions.find((x) => x.workKey === key && x.target === t);
          if (!r) conflicts.push({ workKey: key, target: t, base: ub[t], current: ul[t], chosen: uc[t] });
          else {
            taken.push({ workKey: key, target: t, take: r.take, current: ul[t] ?? null, chosen: uc[t] ?? null });
            if (r.take === "chosen") set(t, uc[t]);
          }
        }
      }
      const shape = (l[key] ?? c[key])!;
      if (touched) out.push(shape.route === PARAMS_ROUTE ? { ...shape, doc: { targets: next } } : { ...c[key]! });
    }
    if (conflicts.length) return { kind: "conflicts" as const, base, conflicts };
    const commit = await this.commit(line, {
      author: o.author,
      at: o.at,
      act: "adopt",
      message: o.message ?? "Adopt alternative",
      parents: [current, o.chosen],
      work: out,
      adopt: { base, current, chosen: o.chosen, resolutions: taken },
    });
    return { kind: "adopted" as const, base, commit, resolved: taken.length };
  }

  /** Everything behind a derivation: its rules and their lineage, its inputs, who saw them and what they did not cover. */
  private async explainDerivation(id: string, visible: Set<string>) {
    const d = await this.read<DerivationRecord>(id);
    const lineage: { id: string; version: string; scope: string; owner: string; values: Record<string, number> }[] = [];
    for (let r: string | null = d.rules; r; ) {
      const rr: RulesRecord = await this.read<RulesRecord>(r);
      lineage.push({ id: r, version: rr.version, scope: rr.scope, owner: rr.owner, values: rr.values });
      r = rr.basedOn;
    }
    const inputs = [];
    for (const i of d.inputs) {
      const c = await this.read<ContentRecord>(i.content);
      const seen = (await this.store.referrers(i.content, "sighting")).filter((s) => visible.has(s));
      const sightings = (await this.store.getMany(seen)).map((s) => parse<SightingRecord>(s!)).map((s) => ({ by: s.by, observedAt: s.observedAt, openId: s.opening.openId, documentKey: s.documentKey }));
      inputs.push({
        content: i.content,
        modelId: c.modelId,
        modelState: c.modelState,
        captureLimits: c.captureRules.tolerances,
        searched: c.searches.flatMap((s) => s.boxes),
        gaps: c.coverage.map((g) => `${g.reason} x${g.count} (${g.placement})`),
        elements: c.chunks.length,
        sightings: sightings.sort((a, b) => (a.observedAt < b.observedAt ? -1 : 1)),
      });
    }
    return { derivation: id, tool: d.tool, result: d.result, omissions: d.omissions, rules: lineage, inputs };
  }

  /** Why does this line hold what it holds: its active rules, every derived result, and the evidence under each. */
  async explain(head: string) {
    const visible = new Set(await this.store.closure([head], []));
    const work = await this.workAt(head);
    const active = work["criteria/ducts"]?.doc.rules as string | undefined;
    const derivations = (await this.store.listKind("derivation")).filter((d) => visible.has(d));
    const explained = [];
    for (const d of derivations) explained.push(await this.explainDerivation(d, visible));
    return { head, activeRules: active ?? null, derived: explained.map((e) => ({ ...e, underActiveRules: e.rules[0]!.id === active })) };
  }

  /** Who set this value, when, as what kind of act, through which adoption, and because of what. */
  async why(head: string, scope: string, uniqueId: string, parameter: string) {
    const key = `${PARAMS_ROUTE}/${scope}`;
    const t = targetKey(uniqueId, parameter);
    const valueAt = async (c: string) => units((await this.workAt(c))[key])[t];
    const value = await valueAt(head);
    const via: { commit: string; by: string; at: string; take: string | null }[] = [];
    let cur = head;
    for (;;) {
      const c = await this.read<CommitRecord>(cur);
      const carried = [];
      for (const p of c.parents) if (same(await valueAt(p), value)) carried.push(p);
      if (carried.length === 0) {
        const visible = new Set(await this.store.closure([head], []));
        const because = [];
        for (const d of c.because) because.push(await this.explainDerivation(d, visible));
        return { target: t, value, setBy: { commit: cur, by: c.author.id, kind: c.author.kind, onBehalfOf: c.author.onBehalfOf ?? null, at: c.at, act: c.act, message: c.message }, adoptedVia: via, because };
      }
      if (c.act === "adopt") via.push({ commit: cur, by: c.author.id, at: c.at, take: c.adopt?.resolutions.find((r) => r.target === t)?.take ?? null });
      cur = c.act === "adopt" && carried.includes(c.adopt!.chosen) && !same(await valueAt(c.adopt!.current), value) ? c.adopt!.chosen : carried[0]!;
    }
  }

  /** Two alternatives side by side against their common base. */
  async compare(a: string, b: string) {
    const base = await this.store.mergeBase(a, b);
    const [wb, wa, wbb] = await Promise.all([this.workAt(base), this.workAt(a), this.workAt(b)]);
    const rows: { workKey: string; target: string; base: unknown; a: unknown; b: unknown; status: string }[] = [];
    for (const key of [...new Set([...Object.keys(wb), ...Object.keys(wa), ...Object.keys(wbb)])].sort()) {
      const [ub, ua, uc] = [units(wb[key]), units(wa[key]), units(wbb[key])];
      for (const t of [...new Set([...Object.keys(ub), ...Object.keys(ua), ...Object.keys(uc)])].sort()) {
        const status = same(ua[t], uc[t]) ? (same(ua[t], ub[t]) ? "unchanged" : "both-same") : same(ua[t], ub[t]) ? "b-only" : same(uc[t], ub[t]) ? "a-only" : "conflict";
        if (status !== "unchanged") rows.push({ workKey: key, target: t, base: ub[t] ?? null, a: ua[t] ?? null, b: uc[t] ?? null, status });
      }
    }
    const [ca, cb] = await Promise.all([this.store.closure([a], []), this.store.closure([b], [])]);
    const [sa, sb] = [new Set(ca), new Set(cb)];
    const kindCount = async (ids: string[]) => {
      const out: Record<string, number> = {};
      const set = new Set(ids);
      for (const kind of ["sighting", "content", "derivation", "rules"]) out[kind] = (await this.store.listKind(kind)).filter((i) => set.has(i)).length;
      return out;
    };
    const onlyA = ca.filter((i) => !sb.has(i));
    const onlyB = cb.filter((i) => !sa.has(i));
    return { base, rows, evidence: { onlyA: await kindCount(onlyA), onlyB: await kindCount(onlyB), shared: ca.length - onlyA.length } };
  }

  /** Export published lines for a peer, leaving out what the peer is already known to hold. */
  async share(file: string, o: { lines: string[]; peer: string }): Promise<ShareStats | null> {
    const heads: Record<string, string> = {};
    for (const l of o.lines) {
      if (l.startsWith("local/")) throw new Error(`${l} is a private line and cannot be shared`);
      const h = await this.head(l);
      if (h) heads[l] = h;
    }
    const haves = [...new Set(Object.values(await this.store.refs(`local/peer/${o.peer}/`)))];
    if ((await this.store.closure(Object.values(heads), haves)).length === 0) return null;
    const stats = await this.store.exportShare(file, heads, haves);
    await this.store.write([], Object.entries(heads).map(([l, h]) => ({ name: `local/peer/${o.peer}/${l}`, to: h })), `share to ${o.peer}`);
    return stats;
  }

  /** Import a share. Heads only ever move forward; a rewritten line is refused, not followed. */
  async receive(file: string, o: { from: string }): Promise<ImportResult & { moved: string[]; refused: string[] }> {
    const r = await this.store.importShare(file);
    const moved: string[] = [];
    const refused: string[] = [];
    if (!r.ok) return { ...r, moved, refused };
    const updates = [];
    for (const [line, id] of Object.entries(r.heads)) {
      const c = await this.read<CommitRecord>(id);
      if (c.projectId !== this.projectId) return { ...r, ok: false, problem: `share belongs to project ${c.projectId}, not ${this.projectId}`, moved, refused };
      if (line.startsWith("local/")) return { ...r, ok: false, problem: `share tries to set private line ${line}`, moved, refused };
      const cur = await this.head(line);
      if (cur === id) {
        updates.push({ name: `local/peer/${o.from}/${line}`, to: id });
        continue;
      }
      if (cur && !(await this.store.ancestors(id)).includes(cur)) {
        refused.push(line);
        continue;
      }
      updates.push({ name: line, expect: cur, to: id }, { name: `local/peer/${o.from}/${line}`, to: id });
      moved.push(line);
    }
    if (updates.length) await this.store.write([], updates, `receive from ${o.from}`);
    return { ...r, moved, refused };
  }
}
