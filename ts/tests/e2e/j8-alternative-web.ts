// J8 · Ask about an unbuilt design, in the web. The real-host J8 world (apps/host/scripts/j8-seed.ts:
// one host duct, one fan seen through an east and a west link placement, one History point, and two
// alternatives forked from it: A with no edits, B moving the east fan into the aisle, replacing the
// duct and adding a pipe across the replacement) is served by a real host with no Revit. In headless
// Chromium the crossing opens Observed reality, a person picks a path and sweeps it, then picks
// Alternative B: the picture draws the three proposals marked proposed, the same path is blocked by
// the moved fan exactly as the Pea CLI answers, the pipe crosses the replacement duct (a clash
// between proposals, named by the engine), and the west fan stays where it was observed. Observed
// reality comes back with the same picture and answer; a reload restores the design and answers.
//   J8_OUT=<dir> node --import jiti/register tests/e2e/j8-alternative-web.ts [--built]
import assert from "node:assert/strict";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { BrowserPage, BrowserSession } from "@pe/browser";
import {
  drawn,
  log,
  openPage,
  pick,
  press,
  read,
  SEEN,
  shot,
  startHost,
  until,
  type Box,
} from "./crossing-page.ts";
import { exited, stopOwned } from "./owned-runtime.ts";

const built = process.argv.includes("--built");
const OUT = process.env.J8_OUT ?? join(process.cwd(), "../.artifacts/j8-alternative-web");
mkdirSync(OUT, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "pe-j8w-"));
// The seed's in-process host, the real host and the Pea CLI share one product home and firm root,
// and so one default state root (the CLI finds its host's receipt only there).
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_LANE: "dev",
  PE_TOOLS_PRODUCT_HOME: join(root, "user-home"),
  PE_TOOLS_SHARED_ROOT: join(root, "firm"),
  LOCALAPPDATA: join(root, "local"),
  APPDATA: join(root, "appdata"),
  PE_DEV_NO_REVIT: "1",
};
for (const key of [
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_SERVICE_LEASE_PATH",
  "PE_HOST_RUNTIME_ROOT",
  "PE_TEST_HOME_ROOT",
  "PE_CONTEXT",
  "T3CODE_PE_AGENT_SHELL",
])
  delete env[key];
const hostDir = new URL("../../apps/host/", import.meta.url);
const tsDir = fileURLToPath(new URL("../../", import.meta.url));
const save = (name: string, value: unknown) =>
  writeFileSync(join(OUT, name), JSON.stringify(value, null, 2));

type Ref = { id: string; revision: number };
const seed = JSON.parse(
  execFileSync(process.execPath, ["--import", "jiti/register", "scripts/j8-seed.ts", root], {
    cwd: fileURLToPath(hostDir),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  })
    .trim()
    .split("\n")
    .at(-1)!,
) as {
  stateDir: string;
  document: string;
  observationIds: string[];
  basis: { key: string };
  point: string;
  alternatives: { A: Ref; B: Ref };
  edits: { id: string }[];
};
save("j8w-seed.json", seed);
log(
  `seed observations ${seed.observationIds.join(", ")}; B ${seed.alternatives.B.id} r${seed.alternatives.B.revision}`,
);

/**
 * The Pea CLI, as a person's terminal runs it against this host (`pea host call`). It verifies
 * `--host` against the receipt of the service it names; a no-Revit host serves under its own name
 * (`…-no-revit`), which the CLI is told, read from the receipt holding this host's port.
 */
const cliEnv = (origin: string): NodeJS.ProcessEnv => {
  const dir = join(seed.stateDir, "state", "service");
  const port = Number(new URL(origin).port);
  const receipt = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .find((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).port === port);
  assert.ok(receipt, `no service receipt for port ${port} in ${dir}`);
  return { ...env, PE_TOOLS_HOST_SERVICE_NAME: receipt.slice(0, -".json".length) };
};
async function peaCli(origin: string, input: object, name: string) {
  const file = join(root, `${name}.json`);
  writeFileSync(file, JSON.stringify(input));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "jiti/register",
      "apps/pea/src/main.ts",
      "host",
      "call",
      "--host",
      origin,
      "--key",
      "space.query",
      "--request-file",
      file,
      "--json",
    ],
    { cwd: tsDir, env: cliEnv(origin), timeout: 60_000, maxBuffer: 16 << 20 },
  );
  const result = JSON.parse(stdout) as {
    kind: string;
    result: { kind: string; data: SpaceResult };
  };
  assert.equal(result.kind, "executed", stdout);
  save(`j8w-pea-${name}.json`, { input, output: result.result.data });
  return result.result.data;
}
type Obstruction = {
  subject: { subjectUniqueId: string; placement: { linkUniqueId?: string | null } };
  handle?: { proposal?: string | null };
  distanceFt: number;
};
type SpaceResult = {
  provenance: { observationIds: string[] };
  status: string;
  gap: unknown;
  selection: { origin: string; alternative: (Ref & { proposalsSha256: string | null }) | null };
  answer: any;
};

const withoutTimings = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutTimings)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !/(^ms$|Ms$)/.test(k))
            .map(([k, v]) => [k, withoutTimings(v)]),
        )
      : value;
/** Who blocks, as the engine names it: subject, placement and the proposed edit it comes from. */
const named = (answer: { obstructions?: Obstruction[] }) =>
  (answer.obstructions ?? []).map(
    (o) =>
      `${o.subject.subjectUniqueId || "(added)"}@${o.subject.placement.linkUniqueId ?? "host"}${o.handle?.proposal ? ` proposed ${o.handle.proposal}` : ""}`,
  );

/** The crossing's design, proposals and sweep, read from its own copy. */
const design = async (page: BrowserPage) =>
  JSON.parse(
    (await page.evaluate((sel: string) => {
      const root = document.querySelector(sel);
      const attr = (q: string, name: string) => root?.querySelector(q)?.getAttribute(name) ?? null;
      return JSON.stringify({
        drawn: JSON.parse(attr("[data-design-drawn]", "data-design-drawn") ?? "null"),
        selected: attr("[data-design]", "data-design"),
        label: (root?.querySelector("[data-design-drawn]") as HTMLElement | null)?.innerText ?? "",
        proposals: JSON.parse(attr("[data-crossing-proposals]", "data-crossing-proposals") ?? "[]"),
        sweep: JSON.parse(attr("[data-crossing-sweep]", "data-crossing-sweep") ?? "null"),
        obstructions: JSON.parse(
          attr("[data-crossing-obstructions]", "data-crossing-obstructions") ?? "[]",
        ),
        obstructionText:
          (root?.querySelector("[data-crossing-obstructions]") as HTMLElement | null)?.innerText ??
          "",
        pinRefusal:
          [...(root?.querySelectorAll("button") ?? [])]
            .find((b) => b.textContent?.includes("Pin crossing"))
            ?.getAttribute("aria-disabled") ?? null,
      });
    }, SEEN)) as string,
  ) as {
    drawn: { origin: string; alternative: Ref | null } | null;
    selected: string | null;
    label: string;
    proposals: { key: string; edit: string; category: string; subject: string | null }[];
    sweep: { asks: number; answer: any; gap: unknown } | null;
    obstructions: string[];
    obstructionText: string;
    pinRefusal: string | null;
  };

let host: ChildProcess | undefined;
let browser: BrowserSession | undefined;
let current: { page: BrowserPage; errors: string[] } | undefined;
const verdict: Record<string, unknown> = { built, seed };
try {
  const started = await startHost(hostDir, env, built);
  host = started.host;
  const origin = started.origin;
  // The host's own address (the page may be served by the checkout's Vite frontend instead).
  const hostOrigin = await until("the host's service address", async () => {
    const port = /pe-host service claim acquired pid=\d+ port=(\d+)/.exec(started.output())?.[1];
    return port ? `http://127.0.0.1:${port}` : false;
  });
  const opened = await openPage(origin, join(root, "browser"));
  browser = opened.browser;
  const page = opened.page;
  current = opened;
  const seen: { headers?: Record<string, string> } = {};
  await page.send("Network.enable");
  page.subscribe(({ method, params }) => {
    const request = (params as { request?: { headers: Record<string, string> } }).request;
    if (method === "Network.requestWillBeSent" && request?.headers["x-pe-runtime-service"])
      seen.headers ??= request.headers;
  });
  await page.send("Page.navigate", { url: `${origin}/` });
  await until("the app to call its host", async () => !!seen.headers);
  const headers = seen.headers!;
  const header = async (digest: string) => {
    const response = await fetch(`${hostOrigin}/pe/space/scenes/${digest}/artifact`, { headers });
    assert.equal(response.status, 200, `scene ${digest}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    return JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString()) as {
      bounds: Box;
      elements: { handle: Record<string, any>; bounds: Box; focus: boolean }[];
    };
  };
  const boxOf = (
    metadata: Awaited<ReturnType<typeof header>>,
    uniqueId: string,
    link: string | null,
  ) =>
    metadata.elements.find(
      (e) => e.handle.uniqueId === uniqueId && (e.handle.linkInstanceUniqueId ?? null) === link,
    );

  /* ── 1. Observed reality: the crossing opens the dated picture Pea draws ────────────────── */
  const focus = (subjectUniqueId: string, link: string | null) => ({
    documentKey: link ? `${seed.document}-link` : seed.document,
    placement: { hostDocumentKey: seed.document, linkUniqueId: link },
    subjectUniqueId,
  });
  const scene = {
    kind: "scene" as const,
    scene: {
      focus: [focus("duct", null), focus("fan", "east"), focus("fan", "west")],
      contextPaddingFt: 12,
      contextRepresentation: "meshes",
    },
  };
  const observedAsk = { basis: seed.basis, question: scene };
  const observedScene = await peaCli(hostOrigin, observedAsk, "observed-scene");
  assert.equal(observedScene.status, "answered", JSON.stringify(observedScene.gap));
  assert.equal(observedScene.selection.origin, "observed");
  assert.deepEqual(observedScene.provenance.observationIds, seed.observationIds);
  const observedDigest: string = observedScene.answer.artifact.id;
  const crossingUrl = `${origin}/crossing?ask=${encodeURIComponent(JSON.stringify(observedAsk))}`;
  await page.send("Page.navigate", { url: crossingUrl });
  let s = await drawn(page);
  assert.equal(s.scene, observedDigest, "the crossing draws Pea's observed picture");
  let d = await design(page);
  assert.equal(d.drawn?.origin, "observed");
  assert.equal(d.label, "Observed reality");
  assert.deepEqual(d.proposals, [], "nothing proposed in observed reality");
  const observedMeta = await header(observedDigest);
  save("j8w-observed-scene-header.json", observedMeta);
  await shot(page, OUT, "j8w-1-observed.png");
  log(`observed picture ${observedDigest}; camera ${JSON.stringify(s.camera)}`);

  /* ── 2. Pick a path and sweep it in Observed reality ────────────────────────────────────── */
  const box = (meta: typeof observedMeta, uid: string, link: string | null) =>
    boxOf(meta, uid, link)!.bounds;
  const westFan = box(observedMeta, "fan", "west");
  const observedDuct = box(observedMeta, "duct", null);
  const pickPath = async (meta: typeof observedMeta) => {
    await pick(
      page,
      meta.bounds,
      [westFan],
      (now) => now.subject === "UniqueId:fan@doc-space-offline/west",
    );
    return (await pick(page, meta.bounds, [observedDuct], (now) => Array.isArray(now.path)))
      .path as number[][];
  };
  const sweepOf = (n: number) =>
    until(`sweep ${n}`, async () => {
      const now = await design(page);
      return now.sweep?.asks === n && (now.sweep.answer || now.sweep.gap) ? now : false;
    });
  s = await read(page);
  log(`subject before picks: ${s.subject}`);
  const path = await pickPath(observedMeta);
  log(`path ${JSON.stringify(path)}`);
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const observedSweep = await sweepOf(1);
  log(`observed sweep ${JSON.stringify(named(observedSweep.sweep!.answer))}`);
  save("j8w-web-observed-sweep.json", observedSweep);
  const PROFILE = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
  const sweepAsk = (polyline: number[][]) => ({
    kind: "clearance" as const,
    clearance: { ...PROFILE, polyline },
  });
  const peaObserved = await peaCli(
    hostOrigin,
    { observationIds: seed.observationIds, basis: seed.basis, question: sweepAsk(path) },
    "observed-sweep",
  );
  assert.equal(peaObserved.selection.origin, "observed");
  assert.deepEqual(withoutTimings(observedSweep.sweep!.answer), withoutTimings(peaObserved.answer));
  await shot(page, OUT, "j8w-2-observed-swept.png");
  verdict.observed = {
    digest: observedDigest,
    path,
    sweep: withoutTimings(observedSweep.sweep!.answer),
  };

  /* ── 3. Pick Alternative B: the proposals are drawn and marked proposed ─────────────────── */
  const B = seed.alternatives.B;
  await press(page, {
    role: "radio",
    name: `Alternative B · r${B.revision}`,
    within: `${SEEN} [aria-label="Design"]`,
  });
  const proposedScene = await peaCli(
    hostOrigin,
    { alternative: B, documentKey: seed.document, question: scene },
    "proposed-scene",
  );
  assert.equal(proposedScene.selection.origin, "proposed");
  const proposedDigest: string = proposedScene.answer.artifact.id;
  assert.notEqual(proposedDigest, observedDigest);
  s = await until("the proposed picture", async () => {
    const now = await read(page);
    return now.scene === proposedDigest && !now.busy && now.canvas ? now : false;
  });
  d = await design(page);
  log(`proposed label "${d.label}", url ${s.url}`);
  assert.equal(d.drawn?.origin, "proposed");
  assert.deepEqual(
    d.drawn?.alternative && { id: d.drawn.alternative.id, revision: d.drawn.alternative.revision },
    B,
  );
  assert.equal(d.label, `Proposed · Alternative B, revision ${B.revision}`);
  assert.deepEqual(
    d.proposals.map((p) => p.edit).sort(),
    ["move-fan", "new-pipe", "reroute-duct"],
    "every proposed edit is drawn and named",
  );
  assert.ok(new URL(s.url).searchParams.get("design") === `${B.id}:${B.revision}`);
  const proposedMeta = await header(proposedDigest);
  save("j8w-proposed-scene-header.json", proposedMeta);
  // The west placement is untouched: same box, no proposal tag. The east one moved +10 ft in x.
  assert.deepEqual(box(proposedMeta, "fan", "west"), westFan);
  assert.equal(boxOf(proposedMeta, "fan", "west")!.handle.proposal ?? null, null);
  assert.equal(boxOf(proposedMeta, "fan", "east")!.handle.proposal, "move-fan");
  assert.equal(box(proposedMeta, "fan", "east").minX, box(observedMeta, "fan", "east").minX + 10);
  await shot(page, OUT, "j8w-3-proposed.png");

  /* ── 4. The same path over B: blocked by the moved fan, as Pea answers ──────────────────── */
  assert.deepEqual(s.path, path, "the person's path stays across designs");
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const proposedSweep = await sweepOf(1);
  const proposedAsk = (polyline: number[][]) => ({
    alternative: B,
    documentKey: seed.document,
    question: sweepAsk(polyline),
  });
  const peaProposed = await peaCli(hostOrigin, proposedAsk(path), "proposed-sweep");
  log(
    `proposed sweep web ${JSON.stringify(named(proposedSweep.sweep!.answer))} pea ${JSON.stringify(named(peaProposed.answer))}`,
  );
  save("j8w-web-proposed-sweep.json", proposedSweep);
  assert.equal(peaProposed.selection.origin, "proposed");
  assert.equal(proposedSweep.sweep!.answer.verdict, peaProposed.answer.verdict);
  assert.deepEqual(
    named(proposedSweep.sweep!.answer),
    named(peaProposed.answer),
    "Pea and the web agree",
  );
  assert.deepEqual(withoutTimings(proposedSweep.sweep!.answer), withoutTimings(peaProposed.answer));
  assert.equal(proposedSweep.sweep!.answer.verdict, "full-blocked");
  assert.ok(
    named(proposedSweep.sweep!.answer).includes("fan@east proposed move-fan"),
    "the moved fan blocks the aisle",
  );
  assert.match(proposedSweep.obstructionText, /\(proposed: move-fan\)/);
  assert.equal(proposedSweep.pinRefusal, "true", "a proposed picture is never offered for pinning");
  await shot(page, OUT, "j8w-4-proposed-swept.png");
  verdict.proposed = {
    digest: proposedDigest,
    label: d.label,
    proposals: d.proposals,
    sweep: withoutTimings(proposedSweep.sweep!.answer),
    pea: named(peaProposed.answer),
  };

  /* ── 5. Back to Observed reality: the same picture and the same answer ──────────────────── */
  await press(page, {
    role: "radio",
    name: "Observed reality",
    within: `${SEEN} [aria-label="Design"]`,
  });
  s = await until("the observed picture again", async () => {
    const now = await read(page);
    return now.scene === observedDigest && !now.busy && now.canvas ? now : false;
  });
  d = await design(page);
  assert.equal(d.drawn?.origin, "observed");
  assert.equal(new URL(s.url).searchParams.get("design"), null);
  assert.deepEqual(
    d.sweep?.answer,
    observedSweep.sweep!.answer,
    "the observed answer is shown unchanged",
  );
  await press(page, { role: "button", name: "Sweep again", within: SEEN });
  const again = await sweepOf(2);
  assert.deepEqual(
    withoutTimings(again.sweep!.answer),
    withoutTimings(observedSweep.sweep!.answer),
  );
  await shot(page, OUT, "j8w-5-observed-again.png");
  verdict.restored = { digest: s.scene, sweep: withoutTimings(again.sweep!.answer) };

  /* ── 6. Pick B again and reload: the address restores the design and its picture ────────── */
  await press(page, {
    role: "radio",
    name: `Alternative B · r${B.revision}`,
    within: `${SEEN} [aria-label="Design"]`,
  });
  await until("the proposed picture before reload", async () => {
    const now = await read(page);
    return now.scene === proposedDigest && !now.busy ? now : false;
  });
  // Mark this document: the reload has happened once a read no longer sees the mark.
  await page.evaluate(() => ((window as unknown as { j8Before?: true }).j8Before = true));
  await page.send("Page.reload");
  s = await until("the proposed picture after reload", async () => {
    const fresh = await page.evaluate(() => !(window as unknown as { j8Before?: true }).j8Before);
    const now = fresh && (await read(page));
    return now && now.scene === proposedDigest && !now.busy && now.canvas ? now : false;
  });
  d = await design(page);
  assert.equal(d.drawn?.origin, "proposed");
  assert.equal(d.label, `Proposed · Alternative B, revision ${B.revision}`);
  assert.equal(new URL(s.url).searchParams.get("design"), `${B.id}:${B.revision}`);
  assert.equal(s.path, null, "picks are the person's, not the address's");
  assert.equal(d.pinRefusal, "true", "a reloaded proposed picture is never offered for pinning");
  await shot(page, OUT, "j8w-6-reloaded-proposed.png");

  /* ── 7. A clash between proposals: from the proposed pipe toward the replacement duct ───── */
  const pipeBox = proposedMeta.elements.find((e) => e.handle.proposal === "new-pipe")!.bounds;
  const ductBox = proposedMeta.elements.find((e) => e.handle.proposal === "reroute-duct")!.bounds;
  // Aim at the pipe's run short of the duct it crosses: its middle is inside the duct.
  const pipeShort = { ...pipeBox, minX: pipeBox.minX + 0.5, maxX: ductBox.minX - 0.75 };
  const pickPipe = () =>
    pick(page, proposedMeta.bounds, [pipeShort], (now) => now.subject === "proposal:new-pipe");
  await pickPipe();
  s = await pick(
    page,
    proposedMeta.bounds,
    [ductBox],
    (now) => Array.isArray(now.path),
    async () => {
      await press(page, { role: "button", name: "Clear picks", within: SEEN });
      await pickPipe();
    },
  );
  const clashPath = s.path as number[][];
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const clash = await sweepOf(1);
  const peaClash = await peaCli(hostOrigin, proposedAsk(clashPath), "proposed-clash");
  log(
    `clash path ${JSON.stringify(clashPath)} web ${JSON.stringify(named(clash.sweep!.answer))} pea ${JSON.stringify(named(peaClash.answer))}`,
  );
  save("j8w-web-proposed-clash.json", clash);
  assert.deepEqual(
    withoutTimings(clash.sweep!.answer),
    withoutTimings(peaClash.answer),
    "Pea and the web agree",
  );
  assert.equal(clash.sweep!.answer.verdict, "full-blocked");
  assert.ok(
    named(clash.sweep!.answer).includes("duct@host proposed reroute-duct"),
    "the proposed pipe meets the replacement duct",
  );
  await shot(page, OUT, "j8w-7-proposed-clash.png");
  verdict.clash = { path: clashPath, web: named(clash.sweep!.answer), pea: named(peaClash.answer) };

  /* ── 8. After the reload the same path gives the same answers on both sides ─────────────── */
  await press(page, { role: "button", name: "Clear picks", within: SEEN });
  await press(page, {
    role: "radio",
    name: "Observed reality",
    within: `${SEEN} [aria-label="Design"]`,
  });
  await until("the observed picture after reload", async () => {
    const now = await read(page);
    return now.scene === observedDigest && !now.busy && now.canvas ? now : false;
  });
  const repicked = await pickPath(observedMeta);
  assert.deepEqual(repicked, path, "the same picks on the same picture give the same path");
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const observedAgain = await sweepOf(1);
  assert.deepEqual(
    withoutTimings(observedAgain.sweep!.answer),
    withoutTimings(observedSweep.sweep!.answer),
  );
  await press(page, {
    role: "radio",
    name: `Alternative B · r${B.revision}`,
    within: `${SEEN} [aria-label="Design"]`,
  });
  await until("the proposed picture with the path", async () => {
    const now = await read(page);
    return now.scene === proposedDigest && !now.busy && now.canvas ? now : false;
  });
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const proposedAgain = await sweepOf(1);
  assert.deepEqual(withoutTimings(proposedAgain.sweep!.answer), withoutTimings(peaProposed.answer));
  await shot(page, OUT, "j8w-8-reloaded-proposed-swept.png");
  verdict.reloaded = {
    observed: withoutTimings(observedAgain.sweep!.answer),
    proposed: withoutTimings(proposedAgain.sweep!.answer),
  };

  // The same composed observed picture can be cut, pinned and re-swept by the person.
  await press(page, {
    role: "radio",
    name: "Observed reality",
    within: `${SEEN} [aria-label="Design"]`,
  });
  await until("observed picture for pin", async () => (await read(page)).scene === observedDigest);
  await press(page, { role: "radio", name: "box", within: `${SEEN} [aria-label="Section"]` });
  await until("section for pin", async () => !!(await read(page)).section);
  await press(page, { role: "button", name: "Pin crossing", within: SEEN });
  const pinned = await until("composed pin", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && now.canvas ? now : false;
  });
  assert.equal(pinned.scene, observedDigest);
  assert.deepEqual(pinned.gaps, []);
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const pinnedSweep = await sweepOf(1);
  assert.deepEqual(withoutTimings(pinnedSweep.sweep!.answer), withoutTimings(peaObserved.answer));
  verdict.pin = { url: pinned.url, measurement: pinned.measurement, sweep: pinnedSweep.sweep };
  verdict.pageErrors = opened.errors;
  verdict.outcome = "pass";
  log("J8 web PASS");
} catch (error) {
  verdict.outcome = "fail";
  verdict.error = String(error instanceof Error ? error.stack : error);
  if (current) {
    verdict.lastState = await read(current.page).catch((e) => String(e));
    verdict.lastDesign = await design(current.page).catch((e) => String(e));
    verdict.pageErrors = current.errors;
    await shot(current.page, OUT, "j8w-failure.png").catch(() => {});
  }
  throw error;
} finally {
  save("j8w-verdict.json", verdict);
  await browser?.close().catch(() => {});
  if (host) {
    await stopOwned(host);
    await exited(host, 5000).catch(() => {});
  }
  rmSync(root, { recursive: true, force: true });
}
