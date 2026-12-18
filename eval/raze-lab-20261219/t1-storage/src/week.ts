/**
 * One simulated week, two designers and a lead, no server. The same script runs against each
 * challenger; every id it produces must match across the three.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { type Backend, SHARE_EXT, initStore, openStore } from "./backends.ts";
import { type Obj, blob, record, sha256 } from "./canon.ts";
import { Project, targetKey } from "./domain.ts";
import type { Aabb, Actor, CommitRecord, ContentRecord, Store } from "./model.ts";
import { type Capture, type Element, ORIGIN, REGION, buildModel, capture, chunkOf, ductSnapshots, evolveModel } from "./payload.ts";
import { type Needle, canaryNeedles, hitCount, idNeedles, scanBuffer, scanFile, scanTree } from "./scan.ts";

export const CANARY = "PE-CANARY-7f3a9c41 ALICE PRIVATE: client may cut the FC-4 budget, do not circulate";
const PRIVATE_LINE = "local/explore/ahu-swap-draft";

export const ALICE: Actor = { id: "alice", kind: "human", name: "Alice" };
export const BOB: Actor = { id: "bob", kind: "human", name: "Bob" };
export const CAROL: Actor = { id: "carol", kind: "human", name: "Carol" };
export const PEA: Actor = { id: "pea", kind: "agent", name: "Pea", onBehalfOf: "alice" };

export const PROJECT_ID = "0d3c1a52-7b1e-4f0a-9c55-2f6f1f6a8e01";
export const MODEL_ID = "5b8f0e77-1c2d-4e9a-8a41-93a7c0d2b6f4";
const SCOPE = "model";

/** Real ids from the Chadds FC-4 extension fixture. */
const DUCT = "c3e4a173-1e66-446c-a6f7-716d658aab43-0067ede7"; // duct 6811111, the 21"x20" return duct on the extension
const FC4 = "30e1ec43-ea2c-4cb6-88a5-a404a5ba8387-005c135f"; // equipment 6034271
const AHU2 = "d943f3f0-18f2-4782-9c34-3c82c6297b23-0061ba79"; // equipment 6404729

const CAPTURE_RULES: ContentRecord["captureRules"] = {
  ruleVersion: "pe.space-capture/lab1",
  detail: "mesh",
  categories: ["Ducts", "Duct Fittings", "Pipes", "Pipe Fittings", "Mechanical Equipment", "Air Terminals", "Duct Accessories", "Structural Framing", "Walls"],
  // What the capture looked at, never what a designer later decides with it.
  tolerances: { candidateBoxIn: 36 },
};

export interface Inputs {
  elements: number;
  capA1: Capture;
  capB1: Capture;
  capA2: Capture;
  capPrivate: Capture;
  privateElement: Element;
  snaps: ReturnType<typeof ductSnapshots>;
  boxA: Aabb;
  boxB: Aabb;
}

export function buildInputs(elements: number): Inputs {
  const v1 = buildModel("chadds-r25", elements);
  const v2 = evolveModel(v1, "friday", 0.1, 0.02, 0.02);
  const [x, y, z] = ORIGIN;
  const boxA: Aabb = [x, y, z, x + 70, y + REGION.y, z + REGION.z];
  const boxB: Aabb = [x + 45, y, z, x + REGION.x, y + REGION.y, z + REGION.z];
  const privateElement: Element = { ...buildModel("alice-private", 1)[0]!, category: "Mechanical Equipment", tris: 9000, uniqueId: "a11ce000-dead-4bee-a000-c0ffee000001-00ca7a12" };
  const small: Aabb = [x + 10, y + 10, z, x + 22, y + 22, z + REGION.z];
  const priv = capture([...v1, { ...privateElement, box: small }], small, { modelVersion: "v1+draft" });
  return {
    elements,
    capA1: capture(v1, boxA, { modelVersion: "v1" }),
    capB1: capture(v1, boxB, { defer: 3, unreadLink: true, modelVersion: "v1" }),
    capA2: capture(v2, boxA, { modelVersion: "v2" }),
    capPrivate: priv,
    privateElement,
    snaps: ductSnapshots(),
    boxA,
    boxB,
  };
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const ms = () => performance.now();
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export async function runWeek(backend: Backend, work: string, inp: Inputs, log: (s: string) => void) {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    detail = detail?.replace(/\s+/g, " ");
    checks.push({ name, ok, detail });
    log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };
  const root = path.join(work, backend);
  fs.rmSync(root, { recursive: true, force: true });
  const mail = path.join(root, "mail");
  fs.mkdirSync(mail, { recursive: true });
  const dirs = {
    alice: path.join(root, "alice-pc", "Users", "alice", "Documents", "Chadds Ford.pe"),
    bob: path.join(root, "bob-pc", "D", "Jobs", "2026-041 Chadds", "project.pe"),
    carol: path.join(root, "carol-laptop", "home", "carol", "chadds.pe"),
  };
  const moved = path.join(root, "alice-new-laptop", "Work", "Chadds Ford (moved).pe");
  const ingest: any[] = [];
  const shares: any[] = [];
  const timings: Record<string, number> = {};
  const ids: Record<string, string> = {};
  const snapContent = inp.snaps.map((s) => ({ role: s.role, bytes: s.content }));
  const session = Object.fromEntries(inp.snaps.map((s) => [s.role, s.session]));

  const observe = async (p: Project, line: string, who: Actor, what: string, cap: Capture, at: string, openId: string, documentKey: string, snaps = snapContent) => {
    const r = await p.observe(line, { author: who, at, modelId: MODEL_ID, capture: cap, snapshots: snaps, captureRules: CAPTURE_RULES, opening: { incarnationId: `${who.id}-revit-2025`, openId, keyEpoch: 1 }, documentKey, revision: 1, session });
    const contentBytes = (await p.store.get(r.contentId))!.bytes.byteLength;
    const sightingBytes = (await p.store.get(r.sightingId))!.bytes.byteLength;
    ingest.push({ who: who.id, what, elements: cap.chunks.length, contentRecordBytes: contentBytes, sightingRecordBytes: sightingBytes, offeredBytes: r.offeredBytes, newBytes: r.newBytes, offeredObjects: r.offeredObjects, newObjects: r.newObjects, duplicateByteRate: round(1 - r.newBytes / r.offeredBytes, 4), writeMs: round(r.writeMs), contentId: r.contentId, sessionBoundId: r.sessionBoundId });
    return r;
  };
  const sendShare = async (label: string, from: Project, peer: string, lines: string[]) => {
    const file = path.join(mail, `${label}.${SHARE_EXT[backend]}`);
    const t = ms();
    const st = await from.share(file, { lines, peer });
    const exportMs = ms() - t;
    if (!st) return null;
    const bytes = fs.statSync(file).size;
    shares.push({ label, bytes, gzipBytes: zlib.gzipSync(fs.readFileSync(file), { level: 6 }).length, objects: st.objects, exportMs: round(exportMs) });
    return file;
  };
  const takeShare = async (label: string, to: Project, from: string, file: string) => {
    const t = ms();
    const r = await to.receive(file, { from });
    const row = shares.find((s) => s.label === label);
    const importMs = round(ms() - t);
    if (row && row.importMs === undefined) Object.assign(row, { importMs, newObjects: r.newObjects, knownObjects: r.knownObjects });
    return { ...r, importMs };
  };
  const aliceKey = "rvt:file:c:/users/alice/documents/chadds/mep_yoramlepairarchitects_chaddsford_r25.rvt";
  const bobKey = "rvt:cloud:US:b.4f1e2a7c-91d3-4a0b-8c1e-7d55a2c0f913:9a1b6c2e-0f4d-4b7a-a3de-51c8e2f7b604";

  // ── Monday: Alice starts the project, records the firm rule, reads the model, shares it ──
  let t = ms();
  let aliceStore = await initStore(backend, dirs.alice);
  timings.initMs = ms() - t;
  let alice = await Project.create(aliceStore, { projectId: PROJECT_ID, modelId: MODEL_ID, name: "Chadds Ford", line: "alice/main", author: ALICE, at: "2026-12-14T09:00:00.000Z" });
  const firm3 = await alice.addRules("alice/main", { author: ALICE, at: "2026-12-14T09:05:00.000Z", activate: true, message: "Adopt firm duct rules v3", rules: { family: "firm/ducts", version: "3", scope: "firm", values: { autoJoinGapIn: 3 }, basedOn: null, owner: "firm" } });
  const a1 = await observe(alice, "alice/main", ALICE, "O1 mechanical room, model v1 (first read)", inp.capA1, "2026-12-14T09:30:00.000Z", "open-a1", aliceKey);
  const dA = await alice.derive("alice/main", { author: ALICE, at: "2026-12-14T09:40:00.000Z", contentId: a1.contentId });
  check("rule v3 (3 in) leaves the 3.954 in gap an open end", (dA.result as any).issues[0].verdict === "open-end" && Math.abs((dA.result as any).issues[0].nearest.gapIn - 3.9537) < 1e-3, JSON.stringify((dA.result as any).issues[0]));
  const share0 = (await sendShare("mon-alice-to-bob-full", alice, "bob", ["alice/main"]))!;
  const bobStore = await initStore(backend, dirs.bob);
  const bob = new Project(bobStore, PROJECT_ID);
  const r0 = await takeShare("mon-alice-to-bob-full", bob, "alice", share0);
  check("Bob opens the project from one file, no server", r0.ok && r0.moved.includes("alice/main"), r0.problem);
  await bobStore.write([], [{ name: "bob/main", expect: null, to: (await bob.head("alice/main"))! }], "start bob/main");

  // ── Tuesday: the same model read again by both, then an overlapping area ──
  const a1b = await observe(alice, "alice/main", ALICE, "O1 again, new opening, same model state", inp.capA1, "2026-12-15T08:10:00.000Z", "open-a2", aliceKey);
  const b1 = await observe(bob, "bob/main", BOB, "O1 by Bob on his PC, cloud key, same model state", inp.capA1, "2026-12-15T08:45:00.000Z", "open-b1", bobKey);
  check("identical model content is one record across openings, people and document keys", a1b.contentId === a1.contentId && b1.contentId === a1.contentId);
  check("each reading is still its own sighting", new Set([a1.sightingId, a1b.sightingId, b1.sightingId]).size === 3);
  check("a session-bound manifest id (today's shape) would have made three records", new Set([a1.sessionBoundId, a1b.sessionBoundId, b1.sessionBoundId]).size === 3);
  const b2 = await observe(bob, "bob/main", BOB, "O2 corridor, overlaps O1, 3 deferred + unread link", inp.capB1, "2026-12-15T10:00:00.000Z", "open-b1", bobKey);
  check("an overlapping area with other bounds is a different content record", b2.contentId !== a1.contentId);

  // ── Wednesday: rule versions diverge; both size the same duct; an agent edit is undone ──
  const mine4 = await bob.addRules("bob/main", { author: BOB, at: "2026-12-16T09:00:00.000Z", activate: true, message: "Try a 4 in auto-join gap (personal fork of firm v3)", rules: { family: "firm/ducts", version: "4-bob", scope: "personal", values: { autoJoinGapIn: 4 }, basedOn: firm3, owner: "bob" } });
  const dB = await bob.derive("bob/main", { author: BOB, at: "2026-12-16T09:10:00.000Z", contentId: a1.contentId });
  check("rule v4 (4 in) joins the same 3.954 in gap", (dB.result as any).issues[0].verdict === "auto-join");
  check("two rule versions over one observation are two derived records", dB.derivationId !== dA.derivationId && !dB.reused);
  const dA2 = await alice.derive("alice/main", { author: ALICE, at: "2026-12-16T09:15:00.000Z", contentId: a1.contentId });
  check("the same tool, inputs and rules resolve to the record already held", dA2.reused && dA2.derivationId === dA.derivationId);
  // A rule that asks further than the capture looked: the saved capture must say it cannot answer.
  await bobStore.write([], [{ name: "local/scratch/far-rule", expect: null, to: (await bob.head("bob/main"))! }], "scratch");
  await bob.addRules("local/scratch/far-rule", { author: BOB, at: "2026-12-16T09:20:00.000Z", activate: true, message: "what if 40 in", rules: { family: "firm/ducts", version: "40-what-if", scope: "personal", values: { autoJoinGapIn: 40 }, basedOn: firm3, owner: "bob" } });
  const far = await bob.derive("local/scratch/far-rule", { author: BOB, at: "2026-12-16T09:21:00.000Z", contentId: a1.contentId });
  check("a rule beyond what the capture searched (40 in vs 36 in) answers 'unanswerable', never a guess", (far.result as any).issues[0].verdict === "unanswerable" && far.omissions.length === 1, far.omissions[0]);
  await bobStore.write([], [{ name: "local/scratch/far-rule", to: null }], "drop scratch");
  await bob.setParams("bob/main", { author: BOB, at: "2026-12-16T10:00:00.000Z", scope: SCOPE, message: "Upsize return duct now that it joins the unit", values: [{ uniqueId: DUCT, parameter: "Size", value: '22"x20"' }], because: [dB.derivationId] });
  await bob.setParams("bob/main", { author: BOB, at: "2026-12-16T10:05:00.000Z", scope: SCOPE, message: "Raise AHU-2 design flow", values: [{ uniqueId: AHU2, parameter: "PE_M_Fan_AirFlowDesign", value: 1250 }] });
  await alice.setParams("alice/main", { author: ALICE, at: "2026-12-16T10:30:00.000Z", scope: SCOPE, message: "Downsize return duct, the end stays open", values: [{ uniqueId: DUCT, parameter: "Size", value: '20"x18"' }], because: [dA.derivationId] });
  const agentEdit = await alice.setParams("alice/main", { author: PEA, at: "2026-12-16T11:00:00.000Z", scope: SCOPE, message: "Set FC-4 terminal flow from schedule", values: [{ uniqueId: FC4, parameter: "PE_M_Grd_AirFlow", value: 450 }] });
  const undone = await alice.undo("alice/main", { author: ALICE, at: "2026-12-16T11:05:00.000Z", commit: agentEdit });
  const afterUndo = (await alice.workAt(await alice.head("alice/main")))[`parameter-values/${SCOPE}`]!.doc.targets;
  check("a person undoes an agent's edit with a new commit; the duct size survives", undone.kind === "undone" && !(targetKey(FC4, "PE_M_Grd_AirFlow") in afterUndo) && afterUndo[targetKey(DUCT, "Size")].value === '20"x18"');

  // ── Thursday: Alice explores privately, publishes one clean change, shares ──
  const publicBefore = (await alice.head("alice/main"))!;
  await aliceStore.write([], [{ name: PRIVATE_LINE, expect: null, to: publicBefore }], "start private exploration");
  const attachment = Buffer.concat([inp.capA1.scene.subarray(0, 60_000), Buffer.from(CANARY, "utf8"), Buffer.from(CANARY, "utf16le"), inp.capA1.scene.subarray(60_000)]);
  const att = blob(attachment);
  const note = record({ kind: "note", text: `Draft only. ${CANARY}`, attachments: [{ sha256: att.id, sizeBytes: attachment.byteLength }] });
  await alice.setParams(PRIVATE_LINE, { author: ALICE, at: "2026-12-17T09:00:00.000Z", scope: SCOPE, message: "draft: swap FC-4 for the bigger unit", values: [{ uniqueId: FC4, parameter: "Type", value: "Mortex MSVT24" }, { uniqueId: FC4, parameter: "Comments", value: CANARY }], note: { top: [note.id], objs: [att, note] } });
  const privSnap = [...snapContent, { role: "draft-markup", bytes: Buffer.from(JSON.stringify({ markup: CANARY, redlines: Array.from({ length: 400 }, (_, i) => ({ id: i, at: [i * 1.37, i * 0.91], text: "check clearance" })) })) }];
  await observe(alice, PRIVATE_LINE, ALICE, "private: draft equipment + markup", inp.capPrivate, "2026-12-17T09:30:00.000Z", "open-a3", aliceKey, privSnap);
  ingest.pop(); // private reading is not part of the shared-duplicate table
  await alice.setParams(PRIVATE_LINE, { author: PEA, at: "2026-12-17T09:45:00.000Z", scope: SCOPE, message: "draft: agent resizes the duct for the bigger unit", values: [{ uniqueId: DUCT, parameter: "Size", value: '26"x22"' }] });
  const privateHead = (await alice.head(PRIVATE_LINE))!;
  const cleanCommit = await alice.setParams("alice/main", { author: ALICE, at: "2026-12-17T11:00:00.000Z", scope: SCOPE, act: "publish", message: "Swap FC-4 for Mortex MSVT24", values: [{ uniqueId: FC4, parameter: "Type", value: "Mortex MSVT24" }] });
  // Where the clean commit really came from stays on this machine, outside every hashed record.
  await aliceStore.write([], [{ name: `local/origin/${cleanCommit.slice(0, 16)}`, expect: null, to: privateHead }], "remember private origin");
  const clean = await alice.read<CommitRecord>(cleanCommit);
  check("the clean commit names only its published parent", clean.parents.length === 1 && clean.parents[0] === publicBefore);
  const privateIds = await aliceStore.closure([privateHead], [publicBefore]);
  const privateObjs = (await aliceStore.getMany(privateIds)).filter(Boolean) as Obj[];
  check("the private exploration holds real bytes that must not travel", privateObjs.length >= 8 && privateObjs.reduce((n, o) => n + o.bytes.byteLength, 0) > 300_000, `${privateObjs.length} objects, ${privateObjs.reduce((n, o) => n + o.bytes.byteLength, 0)} bytes`);
  const needles: Needle[] = [...canaryNeedles(CANARY), ...idNeedles("private object", privateObjs), { label: "private line name", bytes: Buffer.from("ahu-swap-draft") }, { label: "private element id", bytes: Buffer.from(inp.privateElement.uniqueId) }];
  const refused = await alice.share(path.join(mail, "never"), { lines: [PRIVATE_LINE], peer: "bob" }).catch((e) => e as Error);
  check("a private line cannot be named in a share", refused instanceof Error);

  const leak: Record<string, unknown> = {};
  // Worst case for git: repack first, so private and public objects sit in one pack as deltas.
  await aliceStore.compact();
  if (backend === "git") {
    // Is the dangerous layout really present? Count public objects that Alice's pack physically
    // stores as a delta against a private object: the bytes a careless export would drag along.
    const sha1 = (o: Obj) => createHash("sha1").update(`blob ${o.bytes.byteLength}\0`).update(o.bytes).digest("hex");
    const priv = new Set(privateObjs.map(sha1));
    const vp = spawnSync("bash", ["-c", `for i in "${path.join(dirs.alice, "project.git")}"/objects/pack/*.idx; do git verify-pack -v "$i"; done`], { encoding: "utf8", maxBuffer: 1 << 28 });
    const rows = vp.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((c) => c.length === 7);
    leak.gitPackLayout = { deltasInPack: rows.length, publicStoredAsDeltaOfPrivate: rows.filter((c) => priv.has(c[6]!) && !priv.has(c[0]!)).length, privateStoredAsDeltaOfPublic: rows.filter((c) => !priv.has(c[6]!) && priv.has(c[0]!)).length };
  }
  const control = scanTree(dirs.alice, needles);
  leak.positiveControl = { what: "Alice's own store, private line still present", files: control.files, bytes: control.bytes, rawHits: hitCount(control.rawHits), inflatedHits: hitCount(control.inflatedHits), streams: control.streams };
  check("scanner control: the canary IS found in Alice's own store", hitCount(control.rawHits, control.inflatedHits) > 0, `raw ${hitCount(control.rawHits)}, inside compressed streams ${hitCount(control.inflatedHits)}`);
  const share1 = (await sendShare("thu-alice-to-bob-incremental", alice, "bob", ["alice/main"]))!;
  const shareCarol = (await sendShare("thu-alice-to-carol-full", alice, "carol", ["alice/main"]))!;
  const shareB1 = (await sendShare("thu-bob-to-alice-incremental", bob, "alice", ["bob/main"]))!;
  const scans = [];
  for (const [label, file] of [["thu-alice-to-bob-incremental", share1], ["thu-alice-to-carol-full", shareCarol]] as const) {
    const s = scanFile(file, needles);
    scans.push({ share: label, bytes: s.bytes, compressedStreamsOpened: s.streams, inflatedBytes: s.inflatedBytes, rawHits: s.rawHits, inflatedHits: s.inflatedHits });
    check(`no private byte or private object name in ${label}`, hitCount(s.rawHits, s.inflatedHits) === 0, `${s.bytes} bytes scanned raw, ${s.streams} compressed streams inflated (${s.inflatedBytes} bytes)`);
  }
  const rb1 = await takeShare("thu-alice-to-bob-incremental", bob, "alice", share1);
  const ra1 = await takeShare("thu-bob-to-alice-incremental", alice, "bob", shareB1);
  check("Thursday shares import both ways", rb1.ok && ra1.ok && rb1.moved.includes("alice/main") && ra1.moved.includes("bob/main"), rb1.problem ?? ra1.problem);
  await bobStore.compact();
  const bobScan = scanTree(dirs.bob, needles);
  let nativeHits = 0;
  if (backend === "git") {
    // Every object git holds on Bob's side, reachable or not, fully decompressed by git itself.
    const all = spawnSync("git", ["--git-dir", path.join(dirs.bob, "project.git"), "cat-file", "--batch-all-objects", "--batch", "--unordered"], { maxBuffer: 1 << 30 });
    nativeHits = hitCount(scanBuffer(all.stdout, needles));
    leak.gitAllObjectsBytes = all.stdout.length;
  }
  leak.receiverStore = { what: "Bob's whole store after importing", files: bobScan.files, bytes: bobScan.bytes, rawHits: bobScan.rawHits, inflatedHits: bobScan.inflatedHits, nativeEnumerationHits: nativeHits };
  check("nothing private anywhere in Bob's store after import", hitCount(bobScan.rawHits, bobScan.inflatedHits) + nativeHits === 0, `${bobScan.files} files, ${bobScan.bytes} bytes`);
  leak.shares = scans;

  // ── Friday: the model moves on; Alice discards the exploration for good ──
  const a2 = await observe(alice, "alice/main", ALICE, "O1 on model v2 (10% re-versioned, 2% removed, 2% added)", inp.capA2, "2026-12-18T09:00:00.000Z", "open-a4", aliceKey);
  await alice.derive("alice/main", { author: ALICE, at: "2026-12-18T09:10:00.000Z", contentId: a2.contentId });
  await bob.setParams("bob/main", { author: BOB, at: "2026-12-18T10:00:00.000Z", scope: SCOPE, message: "Go one size up again after coordination", values: [{ uniqueId: DUCT, parameter: "Size", value: '24"x20"' }], because: [dB.derivationId] });
  await aliceStore.write([], [{ name: PRIVATE_LINE, to: null }, { name: `local/origin/${cleanCommit.slice(0, 16)}`, to: null }], "discard private exploration");
  t = ms();
  const gc = await aliceStore.gc();
  timings.gcMs = ms() - t;
  const afterGc = scanTree(dirs.alice, needles);
  const allHits = Object.entries({ ...afterGc.rawHits, ...afterGc.inflatedHits });
  const isBytes = ([k]: [string, number]) => k.startsWith("canary") || k.startsWith("private element");
  const bytesLeft = allHits.filter(isBytes).reduce((n, [, v]) => n + v, 0);
  const namesLeft = allHits.filter((h) => !isBytes(h));
  leak.afterDiscard = { removedObjects: gc.removed, canaryHits: bytesLeft, leftoverNamesOnly: Object.fromEntries(namesLeft) };
  check("after discard and gc the private bytes are gone from Alice's own disk", bytesLeft === 0, `${gc.removed} objects removed; names still in local logs: ${namesLeft.map(([k, v]) => `${k} x${v}`).join(", ") || "none"}`);
  const vA = await aliceStore.verify();
  check("Alice's store verifies after gc", vA.problems.length === 0, vA.problems.slice(0, 2).join("; "));

  // ── Saturday: Alice moves to another PC; second round of shares; repeats and out of order ──
  await aliceStore.close();
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(dirs.alice, moved);
  t = ms();
  aliceStore = await openStore(backend, moved);
  alice = new Project(aliceStore, PROJECT_ID);
  const headAfterMove = await alice.head("alice/main");
  timings.moveReopenMs = ms() - t;
  t = ms();
  const vMoved = await aliceStore.verify();
  timings.moveVerifyMs = ms() - t;
  const oldPath = scanTree(moved, [{ label: "old absolute path", bytes: Buffer.from(dirs.alice) }, { label: "old folder name", bytes: Buffer.from("alice-pc") }]);
  check("the project opens from a renamed path on another PC, every byte verified", !!headAfterMove && vMoved.problems.length === 0, `${vMoved.objects} objects re-hashed`);
  check("no absolute path of the old location is stored anywhere", hitCount(oldPath.rawHits, oldPath.inflatedHits) === 0);
  await alice.setParams("alice/main", { author: ALICE, at: "2026-12-19T09:00:00.000Z", scope: SCOPE, message: "Note the FC-4 clearance check", values: [{ uniqueId: FC4, parameter: "Comments", value: "Confirm 24 in service clearance" }] });
  const share2 = (await sendShare("sat-alice-to-bob-incremental", alice, "bob", ["alice/main"]))!;
  const share2c = (await sendShare("sat-alice-to-carol-incremental", alice, "carol", ["alice/main"]))!;
  const shareB2 = (await sendShare("sat-bob-to-alice-incremental", bob, "alice", ["bob/main"]))!;
  const shareBc = (await sendShare("sat-bob-to-carol-full", bob, "carol", ["bob/main"]))!;
  const s2scan = scanFile(share2, needles);
  check("no private byte in Saturday's share either", hitCount(s2scan.rawHits, s2scan.inflatedHits) === 0);
  const rb2 = await takeShare("sat-alice-to-bob-incremental", bob, "alice", share2);
  const ra2 = await takeShare("sat-bob-to-alice-incremental", alice, "bob", shareB2);
  check("Saturday shares import both ways", rb2.ok && ra2.ok, rb2.problem ?? ra2.problem);
  const refsBefore = JSON.stringify(await bobStore.refs());
  const again1 = await takeShare("repeat", bob, "alice", share1);
  const again2 = await takeShare("repeat", bob, "alice", share2);
  check("importing an old share and the same share again changes nothing", again1.ok && again2.ok && again1.newObjects === 0 && again2.newObjects === 0 && JSON.stringify(await bobStore.refs()) === refsBefore, `known objects skipped: ${again1.knownObjects} + ${again2.knownObjects}`);
  timings.repeatImportMs = again2.importMs;

  const carolStore = await initStore(backend, dirs.carol);
  const carol = new Project(carolStore, PROJECT_ID);
  const early = await takeShare("out-of-order", carol, "alice", share2c);
  const carolEmpty = Object.keys(await carolStore.refs()).length === 0 && (await carolStore.listKind("commit")).length === 0;
  check("an incremental share that arrives before its base is refused whole", !early.ok && carolEmpty, early.problem?.slice(0, 140));
  const torn = path.join(mail, `torn.${SHARE_EXT[backend]}`);
  fs.writeFileSync(torn, fs.readFileSync(shareCarol).subarray(0, Math.floor(fs.statSync(shareCarol).size * 0.6)));
  const tornR = await takeShare("torn", carol, "alice", torn);
  check("a share file cut off in transit is refused whole", !tornR.ok && Object.keys(await carolStore.refs()).length === 0, tornR.problem?.slice(0, 140));
  const foreign = path.join(root, "foreign");
  const fStore = await initStore(backend, foreign);
  const fProj = await Project.create(fStore, { projectId: "ffffffff-0000-4000-a000-000000000000", modelId: "m", name: "Other job", line: "alice/main", author: ALICE, at: "2026-12-14T09:00:00.000Z" });
  const fFile = path.join(mail, `foreign.${SHARE_EXT[backend]}`);
  await fProj.share(fFile, { lines: ["alice/main"], peer: "carol" });
  await fStore.close();
  const fR = await takeShare("foreign", carol, "alice", fFile);
  check("a share from another project is refused", !fR.ok && Object.keys(await carolStore.refs()).length === 0, fR.problem?.slice(0, 100));
  const c1 = await takeShare("thu-alice-to-carol-full", carol, "alice", shareCarol);
  const c2 = await takeShare("sat-alice-to-carol-incremental", carol, "alice", share2c);
  const c3 = await takeShare("sat-bob-to-carol-full", carol, "bob", shareBc);
  check("Carol builds the whole project from three files", c1.ok && c2.ok && c3.ok, c1.problem ?? c2.problem ?? c3.problem);

  // ── Sunday: Carol, offline, no Revit: why, compare, adopt ──
  const [hA, hB] = [(await carol.head("alice/main"))!, (await carol.head("bob/main"))!];
  t = ms();
  const exA = await carol.explain(hA);
  const exB = await carol.explain(hB);
  timings.explainBothMs = ms() - t;
  const activeA = exA.derived.filter((d) => d.underActiveRules);
  const activeB = exB.derived.filter((d) => d.underActiveRules);
  const sharedInput = activeA.find((d) => d.inputs[0]!.content === a1.contentId);
  const sameInputB = activeB.find((d) => d.inputs[0]!.content === a1.contentId);
  check("offline: Alice's result traces to firm v3 and Bob's to his v4 fork of it, over the same observation", !!sharedInput && !!sameInputB && sharedInput.rules[0]!.version === "3" && sameInputB.rules.map((r) => r.version).join(">") === "4-bob>3" && (sharedInput.result as any).issues[0].verdict === "open-end" && (sameInputB.result as any).issues[0].verdict === "auto-join");
  check("offline: the shared observation names who saw it, when, through which opening and key", sameInputB!.inputs[0]!.sightings.length === 2 && new Set(sameInputB!.inputs[0]!.sightings.map((s) => s.documentKey)).size === 2, sameInputB!.inputs[0]!.sightings.map((s) => `${s.by}@${s.observedAt.slice(0, 10)}/${s.openId}`).join(", "));
  const obs2 = exB.derived.length >= 1 ? await carol.read<ContentRecord>(b2.contentId) : null;
  check("offline: coverage is explicit: searched box, 3 deferred elements, an unread link", !!obs2 && obs2.searches[0]!.boxes[0]![0] === inp.boxB[0] && obs2.coverage.some((g) => g.reason === "deferred" && g.count === 3) && obs2.coverage.some((g) => g.reason === "source-unread"));
  t = ms();
  const cmp = await carol.compare(hA, hB);
  timings.compareMs = ms() - t;
  const sizeRow = cmp.rows.find((r) => r.target === targetKey(DUCT, "Size"));
  check("compare shows the duct size as the one true conflict", sizeRow?.status === "conflict" && (sizeRow.a as any).value === '20"x18"' && (sizeRow.b as any).value === '24"x20"' && cmp.rows.filter((r) => r.status === "conflict").length === 1, cmp.rows.map((r) => `${r.target.split("#")[1] || r.workKey}:${r.status}`).join(", "));
  await carolStore.write([], [{ name: "carol/main", expect: null, to: hA }], "start carol/main at Alice's design");
  const before = { refs: JSON.stringify(await carolStore.refs()), commits: (await carolStore.listKind("commit")).length };
  const tryAdopt = await carol.adopt("carol/main", { author: CAROL, at: "2026-12-20T10:00:00.000Z", chosen: hB, resolutions: [] });
  check("adopting with an unresolved conflict writes nothing and returns the conflict", tryAdopt.kind === "conflicts" && tryAdopt.conflicts.length === 1 && JSON.stringify(await carolStore.refs()) === before.refs && (await carolStore.listKind("commit")).length === before.commits);
  t = ms();
  const adopted = await carol.adopt("carol/main", { author: CAROL, at: "2026-12-20T10:05:00.000Z", chosen: hB, message: "Adopt Bob's joined-duct design; keep Alice's FC-4 swap", resolutions: [{ workKey: `parameter-values/${SCOPE}`, target: targetKey(DUCT, "Size"), take: "chosen" }] });
  timings.adoptMs = ms() - t;
  const cw = (await carol.workAt(await carol.head("carol/main")))[`parameter-values/${SCOPE}`]!.doc.targets;
  check("the adoption takes Bob's duct and flow, keeps Alice's unit swap and note, in one commit with both parents", adopted.kind === "adopted" && cw[targetKey(DUCT, "Size")].value === '24"x20"' && cw[targetKey(AHU2, "PE_M_Fan_AirFlowDesign")].value === 1250 && cw[targetKey(FC4, "Type")].value === "Mortex MSVT24" && cw[targetKey(FC4, "Comments")].value === "Confirm 24 in service clearance");
  check("both alternatives are still there after adoption", (await carol.head("alice/main")) === hA && (await carol.head("bob/main")) === hB);
  t = ms();
  const why = await carol.why((await carol.head("carol/main"))!, SCOPE, DUCT, "Size");
  timings.whyMs = ms() - t;
  check("why(duct size) on the adopted line: Bob set it, because of the v4 result, Carol adopted it", why.setBy.by === "bob" && why.setBy.at.startsWith("2026-12-18") && why.adoptedVia[0]?.by === "carol" && why.adoptedVia[0]?.take === "chosen" && why.because[0]?.rules[0]?.version === "4-bob" && why.because[0]?.inputs[0]?.sightings.length === 3);
  const dC = await carol.derive("carol/main", { author: CAROL, at: "2026-12-20T10:10:00.000Z", contentId: a1.contentId });
  check("the adopted line's rule is Bob's v4, and its result is the record Bob already made", dC.reused && dC.derivationId === dB.derivationId);
  const adoptCommit = adopted.kind === "adopted" ? adopted.commit : "";
  const u1 = await carol.undo("carol/main", { author: CAROL, at: "2026-12-20T10:20:00.000Z", commit: adoptCommit });
  const uw = (await carol.workAt(await carol.head("carol/main")))[`parameter-values/${SCOPE}`]!.doc.targets;
  const u2 = u1.kind === "undone" ? await carol.undo("carol/main", { author: CAROL, at: "2026-12-20T10:25:00.000Z", commit: u1.commit }) : u1;
  const rw = (await carol.workAt(await carol.head("carol/main")))[`parameter-values/${SCOPE}`]!.doc.targets;
  check("the adoption can be undone and redone; every step stays on the timeline", u1.kind === "undone" && uw[targetKey(DUCT, "Size")].value === '20"x18"' && u2.kind === "undone" && rw[targetKey(DUCT, "Size")].value === '24"x20"');
  t = ms();
  const tl = await carol.timeline((await carol.head("carol/main"))!);
  timings.timelineMs = ms() - t;
  check("one timeline holds people and the agent, undo and adopt, from all three designers", tl.some((c) => c.kind === "agent" && c.by === "pea" && c.onBehalfOf === "alice") && tl.some((c) => c.act === "undo" && c.undoes === agentEdit) && tl.filter((c) => c.act === "adopt").length === 1 && new Set(tl.map((c) => c.by)).size === 4, `${tl.length} commits`);
  check("the private exploration is on nobody's timeline", !tl.some((c) => c.message.startsWith("draft")) && !privateIds.some((id) => tl.some((c) => c.id === id)));

  // Freeze Carol's store at this point for the ordinary-tools test.
  await carolStore.compact();
  const frozen = path.join(root, "app-is-gone");
  await carolStore.close();
  fs.cpSync(dirs.carol, frozen, { recursive: true });
  const carolStore2 = await openStore(backend, dirs.carol);
  const carol2 = new Project(carolStore2, PROJECT_ID);

  // Carol sends the adopted line back; both designers take it; everyone converges.
  const cs1 = (await sendShare("sun-carol-to-alice", carol2, "alice", ["carol/main"]))!;
  const cs2 = (await sendShare("sun-carol-to-bob", carol2, "bob", ["carol/main"]))!;
  const fa = await takeShare("sun-carol-to-alice", alice, "carol", cs1);
  const fb = await takeShare("sun-carol-to-bob", bob, "carol", cs2);
  const hc = (await carol2.head("carol/main"))!;
  const adA = await alice.adopt("alice/main", { author: ALICE, at: "2026-12-20T12:00:00.000Z", chosen: hc, resolutions: [], message: "Take the adopted design" });
  const adB = await bob.adopt("bob/main", { author: BOB, at: "2026-12-20T12:10:00.000Z", chosen: hc, resolutions: [], message: "Take the adopted design" });
  check("both designers take the adopted line with no conflict", fa.ok && fb.ok && adA.kind === "adopted" && adB.kind === "adopted", [fa.problem, fb.problem, adA.kind, adB.kind].filter(Boolean).join(" "));
  const stores: [string, Project][] = [["alice", alice], ["bob", bob], ["carol", carol2]];
  for (const [from, p] of stores)
    for (const [to, q] of stores) {
      if (from === to) continue;
      const f = await sendShare(`final-${from}-to-${to}`, p, to, [`${from}/main`]);
      if (f) await takeShare(`final-${from}-to-${to}`, q, from, f);
    }
  const digests: Record<string, string> = {};
  const workIds: Record<string, string> = {};
  for (const [name, p] of stores) {
    const refs = Object.fromEntries(Object.entries(await p.store.refs()).filter(([k]) => !k.startsWith("local/")));
    const all = (await p.store.closure(Object.values(refs), [])).sort();
    digests[name] = sha256(JSON.stringify([refs, all]));
    ids[`${name}.publicObjects`] = String(all.length);
    workIds[name] = JSON.stringify((await p.read<CommitRecord>(refs[`${name === "carol" ? "carol" : name}/main`]!)).work);
  }
  check("all three replicas hold the same published lines and the same objects", new Set(Object.values(digests)).size === 1);
  check("Alice's and Bob's Work are identical after adopting", workIds.alice === workIds.bob);
  ids.stateDigest = digests.alice!;
  ids.aliceHead = (await alice.head("alice/main"))!;
  ids.bobHead = (await bob.head("bob/main"))!;
  ids.carolHead = hc;
  ids.sharedContent = a1.contentId;
  ids.derivationV3 = dA.derivationId;
  ids.derivationV4 = dB.derivationId;
  ids.cleanCommit = cleanCommit;

  const final: Record<string, unknown> = {};
  for (const [name, p] of stores) {
    const v = await p.store.verify();
    check(`${name}'s store verifies at the end of the week`, v.problems.length === 0, v.problems.slice(0, 2).join("; "));
    const beforeCompact = p.store.disk();
    t = ms();
    await p.store.compact();
    const compactMs = ms() - t;
    final[name] = { uniqueObjects: v.objects, uniqueBytes: v.bytes, disk: beforeCompact, diskAfterHousekeeping: p.store.disk(), housekeepingMs: round(compactMs) };
  }
  for (const [, p] of stores) await p.store.close();

  return {
    backend,
    checks,
    ingest,
    shares,
    timings: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, round(v, 2)])),
    leak,
    ids,
    final,
    dirs: { ...dirs, alice: moved, frozen, mail },
    receipts: { explainAlice: exA, explainBob: exB, compare: cmp, why, timeline: tl, adopt: tryAdopt },
    crashSeed: { chunkBytes: chunkOf(inp.privateElement).bytes.byteLength },
  };
}

export type WeekResult = Awaited<ReturnType<typeof runWeek>>;
export type { Store };
