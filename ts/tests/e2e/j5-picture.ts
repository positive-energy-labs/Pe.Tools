// J5 · One picture: open a dated picture, orbit, cut, pick a crossing, hide the obstruction (view
// state only), pin it, restart host and browser, reopen the pin identically, then lose the scene
// bytes and see the gap named. Real host (checkout or `--built` p3), real headless Chromium, trusted
// CDP input; the observation is seeded through the host's own Space ingest (`apps/host/scripts/j5-seed.ts`).
//   J5_SCENE=<chadds-rv7.psc1> J5_OUT=<dir> node --import jiti/register tests/e2e/j5-picture.ts [--built]
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserPage, BrowserSession } from "@pe/browser";
import {
  drag,
  drawn,
  log,
  middle,
  openPage as openOwnedPage,
  pick as pickIn,
  press,
  read,
  SEEN,
  shot as shotTo,
  startHost as startOwnedHost,
  until,
  type Box,
} from "./crossing-page.ts";
import { exited, stopOwned } from "./owned-runtime.ts";

const built = process.argv.includes("--built");
const SCENE = process.env.J5_SCENE;
if (!SCENE) throw Error("PRECONDITION: J5_SCENE names the Chadds RV-7 PSC1 (see the J5 recipe)");
const OUT = process.env.J5_OUT ?? join(process.cwd(), "../.artifacts/j5-picture");
mkdirSync(OUT, { recursive: true });
const RV7 = "UniqueId:c2628c11-4138-4b64-a140-8eb1604fb551-006a1b7c";

const root = await mkdtemp(join(tmpdir(), "pe-j5-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_LANE: "dev",
  PE_HOST_RUNTIME_ROOT: join(root, "state"),
  PE_TOOLS_PRODUCT_HOME: join(root, "home"),
  PE_TOOLS_SHARED_ROOT: join(root, "firm"),
  LOCALAPPDATA: join(root, "local"),
  APPDATA: join(root, "appdata"),
  // The seed and the host are one `--no-revit` checkout host: same service name, same pe.db.
  PE_DEV_NO_REVIT: "1",
};
for (const key of [
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_SERVICE_LEASE_PATH",
  "PE_TEST_HOME_ROOT",
])
  delete env[key];
for (const dir of ["state", "home", "firm"]) mkdirSync(join(root, dir), { recursive: true });
const hostDir = new URL("../../apps/host/", import.meta.url);

/* ── Seed: one retained observation, through the host's ingest ─────────────────────────────── */
const seed = JSON.parse(
  execFileSync(process.execPath, ["--import", "jiti/register", "scripts/j5-seed.ts", SCENE], {
    cwd: fileURLToPath(hostDir),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim(),
) as { observationId: string; scene: string; basis: unknown; subject: string };
assert.equal(seed.subject, RV7);
log(`seed observation ${seed.observationId} scene ${seed.scene}`);
const startHost = () => startOwnedHost(hostDir, env, built);
const openPage = (origin: string, profile: string) => openOwnedPage(origin, join(root, profile));
const shot = (page: BrowserPage, name: string) => shotTo(page, OUT, name);
/** The scene's own element boxes (PSC1 metadata), host feet: where a person would aim. */
const sceneBytes = readFileSync(SCENE);
const sceneMeta = JSON.parse(
  sceneBytes.subarray(8, 8 + sceneBytes.readUInt32LE(4)).toString("utf8"),
) as {
  bounds: Box;
  elements: { handle: { uniqueId: string; linkInstanceUniqueId: string | null }; bounds: Box }[];
};
const pick = (
  page: BrowserPage,
  boxes: Box[],
  accept: Parameters<typeof pickIn>[3],
  redo?: () => Promise<unknown>,
  covered?: Box,
) => pickIn(page, sceneMeta.bounds, boxes, accept, redo, covered);

let host: ChildProcess | undefined;
let browser: BrowserSession | undefined;
let current: { page: BrowserPage; errors: string[] } | undefined;
const verdict: Record<string, unknown> = { built, seed };
try {
  /* ── 1. Open, orbit, cut, pick, hide, pin ───────────────────────────────────────────────── */
  let started = await startHost();
  host = started.host;
  let opened = await openPage(started.origin, "browser-1");
  browser = opened.browser;
  let page = opened.page;
  current = opened;
  const selection = {
    basis: seed.basis,
    observationId: seed.observationId,
  };
  const docKey = (seed.basis as { key: string }).key;
  const sceneAsk = {
    ...selection,
    question: {
      kind: "scene" as const,
      scene: {
        focus: [
          {
            documentKey: docKey,
            placement: { hostDocumentKey: docKey, linkUniqueId: null },
            subjectUniqueId: RV7.replace(/^UniqueId:/, ""),
          },
        ],
        contextPaddingFt: 15,
        contextRepresentation: "meshes",
      },
    },
  };
  const openUrl = `${started.origin}/crossing?ask=${encodeURIComponent(JSON.stringify(sceneAsk))}`;
  const t0 = performance.now();
  await page.send("Page.navigate", { url: openUrl });
  let s = await drawn(page);
  verdict.openMs = Math.round(performance.now() - t0);
  assert.equal(s.mode, "open");
  assert.match(String(s.scene ?? ""), /^[0-9a-f]{64}$/);
  assert.equal(s.instances, 1, "the frame mounts the crossing once");
  log(`opened in ${verdict.openMs} ms; omissions ${JSON.stringify(s.omissions)}`);
  // Missing sources are visible omissions from the start.
  assert.equal((s.omissions as unknown[]).length, 3, "three unloaded links are named omissions");
  await shot(page, "j5-1-open.png");

  const c = s.canvas!;
  const mid: [number, number] = [c.x + c.width / 2, c.y + c.height / 2];
  const cameraBefore = JSON.stringify(s.camera);
  await drag(page, [mid[0] - 120, mid[1]], [mid[0] + 60, mid[1] - 40]);
  s = await until(
    "an orbit to commit",
    async () => {
      const now = await read(page);
      return JSON.stringify(now.camera) !== cameraBefore ? now : false;
    },
    10_000,
  );
  log(`orbited: ${JSON.stringify(s.camera)}`);

  // Pick RV-7 (the subject) where the picture draws it.
  const rv7 = sceneMeta.elements.find(
    (e) => !e.handle.linkInstanceUniqueId && `UniqueId:${e.handle.uniqueId}` === RV7,
  )!;
  const pickSubject = () => pick(page, [rv7.bounds], (now) => now.subject === RV7);
  s = await pickSubject();
  log(`picked subject ${s.subject}`);

  // Cut a box around the subject: what the person sees is now the subject's neighbourhood.
  await press(page, { role: "radio", name: "box", within: `${SEEN} [aria-label="Section"]` });
  s = await until("a section", async () => ((await read(page)).section ? read(page) : false));
  assert.equal((s.section as { kind: string }).kind, "box");
  await shot(page, "j5-2-cut.png");

  // The second pick: the nearest host neighbour inside the cut.
  const cut = (s.section as { kind: "box"; bounds: Box }).bounds;
  const inside = (b: Box) =>
    b.maxX >= cut.minX &&
    b.minX <= cut.maxX &&
    b.maxY >= cut.minY &&
    b.minY <= cut.maxY &&
    b.maxZ >= cut.minZ &&
    b.minZ <= cut.maxZ;
  const near = sceneMeta.elements
    .filter((e) => e !== rv7 && !e.handle.linkInstanceUniqueId && inside(e.bounds))
    .sort(
      (a, b) =>
        Math.hypot(...middle(a.bounds).map((v, i) => v - middle(rv7.bounds)[i]!)) -
        Math.hypot(...middle(b.bounds).map((v, i) => v - middle(rv7.bounds)[i]!)),
    )
    .map((e) => e.bounds);
  // It must land outside the subject and meet an element on the way, so hiding has something to hide.
  const outside = (p: number[]) =>
    p[0]! < rv7.bounds.minX - 0.01 ||
    p[0]! > rv7.bounds.maxX + 0.01 ||
    p[1]! < rv7.bounds.minY - 0.01 ||
    p[1]! > rv7.bounds.maxY + 0.01 ||
    p[2]! < rv7.bounds.minZ - 0.01 ||
    p[2]! > rv7.bounds.maxZ + 0.01;
  s = await pick(
    page,
    near.slice(0, 40),
    (now) => Array.isArray(now.path) && outside((now.path as number[][])[1]!),
    async () => {
      await press(page, { role: "button", name: "Clear picks", within: SEEN });
      await pickSubject();
    },
    rv7.bounds,
  );
  assert.equal(s.subject, RV7);
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  s = await until(
    "sweep measurement",
    async () => {
      const now = await read(page);
      return now.measurement ? now : false;
    },
    10_000,
  );
  const measured = s.measurement as {
    valueFt: number | null;
    verdict: string;
    method: string;
    obstructions?: unknown[];
  };
  log(`crossing ${JSON.stringify(s.path)} measured ${JSON.stringify(measured)}`);
  await shot(page, "j5-3-picked.png");

  // Hide the obstruction: view state only; the measurement cannot move.
  await press(page, { role: "button", name: "Hide obstruction", within: SEEN });
  const hidden = await until(
    "the obstruction hidden",
    async () => {
      const now = await read(page);
      return now.body.includes("Show obstruction") ? now : false;
    },
    10_000,
  );
  assert.deepEqual(hidden.measurement, s.measurement, "hiding changes no answer");
  await shot(page, "j5-4-hidden.png");
  await press(page, { role: "button", name: "Show obstruction", within: SEEN });
  assert.deepEqual((await read(page)).measurement, s.measurement, "showing changes no answer");
  verdict.hidden = { measurement: hidden.measurement };

  const glBefore = (await read(page)).gl.length;
  await press(page, { role: "button", name: "Pin crossing", within: SEEN });
  const pinned = await until("the pin to reopen", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && (now.gaps as unknown[] | null) ? now : false;
  });
  const pinId = new URL(pinned.url).searchParams.get("pin")!;
  assert.match(pinId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(pinned.gaps, [], "every retained input present");
  // The pinned view replaced the open one: the old WebGL context is released and detached.
  const gl = pinned.gl.slice(0, glBefore);
  assert.ok(
    gl.length > 0 && gl.every((g) => g.lost && !g.attached),
    `released ${JSON.stringify(pinned.gl)}`,
  );
  assert.ok(
    pinned.cache &&
      pinned.cache.decodedScenes <= 32 &&
      pinned.cache.decodedBytes <= pinned.cache.maxDecodedBytes,
  );
  const saved = {
    subject: pinned.subject,
    path: pinned.path,
    section: pinned.section,
    camera: pinned.camera,
    measurement: pinned.measurement,
    omissions: pinned.omissions,
  };
  assert.equal(saved.subject, RV7);
  assert.deepEqual(saved.section, s.section);
  assert.deepEqual((saved.measurement as { valueFt: number }).valueFt, measured.valueFt);
  verdict.pin = { id: pinId, ...saved, gl: pinned.gl, cache: pinned.cache };
  await shot(page, "j5-5-pinned.png");
  log(`pinned ${pinId}`);

  /* ── 2. Restart host and browser; reopen the pin ────────────────────────────────────────── */
  await browser.close();
  browser = undefined;
  await stopOwned(host);
  host = undefined;
  started = await startHost();
  host = started.host;
  opened = await openPage(started.origin, "browser-2");
  browser = opened.browser;
  page = opened.page;
  current = opened;
  await page.send("Page.navigate", { url: `${started.origin}/crossing?pin=${pinId}` });
  const reopened = await until("the reopened pin", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && now.canvas && (now.gaps as unknown[] | null)
      ? now
      : false;
  });
  for (const key of Object.keys(saved) as (keyof typeof saved)[])
    assert.deepEqual(reopened[key], saved[key], `reopened ${key} is identical`);
  assert.deepEqual(reopened.gaps, []);
  verdict.reopenedIdentical = true;
  await shot(page, "j5-6-reopened.png");

  /* ── 3. Lose the scene bytes: the gap is named, nothing reads as clear ──────────────────── */
  await browser.close();
  browser = undefined;
  await stopOwned(host);
  host = undefined;
  const blobs = join(root, "state");
  const lost = (readdirSync(blobs, { recursive: true }) as string[]).filter((p) =>
    p.endsWith(seed.scene),
  );
  assert.ok(lost.length, "the retained scene blob is on disk");
  for (const p of lost) rmSync(join(blobs, p));
  started = await startHost();
  host = started.host;
  opened = await openPage(started.origin, "browser-3");
  browser = opened.browser;
  page = opened.page;
  current = opened;
  await page.send("Page.navigate", { url: `${started.origin}/crossing?pin=${pinId}` });
  const gapped = await until("the named scene gap", async () => {
    const now = await read(page);
    return now.mode === "pinned" && (now.gaps as unknown[] | null)?.length ? now : false;
  });
  assert.deepEqual(gapped.gaps, [{ role: "scene", sha256: seed.scene, reason: "missing" }]);
  assert.ok(
    gapped.alerts.some((a) => a.includes(`scene ${seed.scene.slice(0, 8)} missing`)),
    JSON.stringify(gapped.alerts),
  );
  assert.deepEqual(gapped.measurement, saved.measurement, "the saved answer stays inspectable");
  assert.deepEqual(gapped.omissions, saved.omissions);
  verdict.missingSceneNamed = gapped.alerts;
  await shot(page, "j5-7-scene-missing.png");
  verdict.pageErrors = opened.errors;
  verdict.outcome = "pass";
  log("J5 PASS");
} catch (error) {
  verdict.outcome = "fail";
  verdict.error = String(error instanceof Error ? error.stack : error);
  if (current) {
    verdict.lastState = await read(current.page).catch((e) => String(e));
    verdict.pageErrors = current.errors;
    verdict.body = await current.page
      .evaluate(() => document.body.innerText.slice(0, 2000))
      .catch((e) => String(e));
    await shot(current.page, "j5-failure.png").catch(() => {});
  }
  throw error;
} finally {
  writeFileSync(join(OUT, "j5-verdict.json"), JSON.stringify(verdict, null, 2));
  await browser?.close().catch(() => {});
  if (host) {
    await stopOwned(host);
    await exited(host, 5000).catch(() => {});
  }
  rmSync(root, { recursive: true, force: true });
}
