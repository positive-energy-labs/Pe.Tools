// J5 · One picture, engine world: three host solids with their geometry kept (apps/host/scripts/j5-seed.ts
// --world), so Pe.Space answers. Pea asks for the scene; the crossing opens that engine projection,
// picks the duct then the beam, sweeps the path, and Pea's own sweep of the same path names the same
// obstruction. The path starts in free air off the duct's picked face, so the beam alone blocks it and
// the subject is never named. Hiding it and sweeping again gives the same answer; the pin's verdict is
// the host's. A clear pin starting beside its subject says what was checked (the path), never
// "subject clear".
// A restart reopens the pin identically; losing the scene bytes names the gap.
//   J5_OUT=<dir> node --import jiti/register tests/e2e/j5-sweep.ts [--built]
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  sweepOf,
  until,
  type Box,
} from "./crossing-page.ts";
import { exited, stopOwned } from "./owned-runtime.ts";

const built = process.argv.includes("--built");
const OUT = process.env.J5_OUT ?? join(process.cwd(), "../.artifacts/j5-sweep");
mkdirSync(OUT, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "pe-j5w-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_LANE: "dev",
  PE_HOST_RUNTIME_ROOT: join(root, "state"),
  PE_TOOLS_PRODUCT_HOME: join(root, "home"),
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
  "PE_TEST_HOME_ROOT",
  "T3CODE_PE_AGENT_SHELL",
])
  delete env[key];
for (const dir of ["state", "home", "firm"]) mkdirSync(join(root, dir), { recursive: true });
const hostDir = new URL("../../apps/host/", import.meta.url);

const seed = JSON.parse(
  execFileSync(process.execPath, ["--import", "jiti/register", "scripts/j5-seed.ts", "--world"], {
    cwd: fileURLToPath(hostDir),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim(),
) as {
  observationId: string;
  basis: unknown;
  subject: string;
  document: string;
  boxes: Record<"duct-a" | "beam-b" | "pipe-c", Box>;
};
const selection = { basis: seed.basis, observationId: seed.observationId };
const PROFILE = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
log(`seed observation ${seed.observationId}`);

/**
 * Pea's own tool server, `/pe/mcp` on this host (what `pea mcp` proxies to), asking with `pe_read`.
 * Not `pea mcp` itself: its host discovery ignores `PE_HOST_RUNTIME_ROOT`, so it cannot find a host
 * whose state root is overridden, as every owned journey host's is.
 */
function pea(origin: string, headers: Record<string, string>) {
  let session: string | null = null;
  let id = 0;
  const rpc = async (method: string, params?: unknown) => {
    const response = await fetch(`${origin}/pe/mcp`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(params ? { id: ++id } : {}), method, params }),
    });
    session ??= response.headers.get("mcp-session-id");
    const text = await response.text();
    if (!response.ok) throw Error(`Pea ${method}: ${response.status} ${text}`);
    const data = text.startsWith("{")
      ? text
      : (text
          .match(/^data: (.*)$/gm)
          ?.at(-1)
          ?.slice(6) ?? "null");
    return JSON.parse(data);
  };
  const ready = rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "j5-sweep", version: "1" },
  });
  return {
    /** `pe_read op:space.query`, returning the space.query result. */
    ask: async (input: object) => {
      await ready;
      const reply = await rpc("tools/call", {
        name: "pe_read",
        arguments: { key: "op:space.query", input },
      });
      const text = reply?.result?.content?.[0]?.text ?? JSON.stringify(reply);
      if (reply?.error || reply?.result?.isError) throw Error(`Pea: ${text}`);
      const parsed = JSON.parse(text);
      return (parsed.result ?? parsed) as {
        status: string;
        answer: any;
        gap: unknown;
        provenance: { observationId: string } | null;
      };
    },
  };
}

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
const keysOf = (answer: { obstructions?: { subject: { subjectUniqueId: string } }[] }) =>
  (answer.obstructions ?? []).map((o) => `UniqueId:${o.subject.subjectUniqueId}`);

let host: ChildProcess | undefined;
let browser: BrowserSession | undefined;
let current: { page: BrowserPage; errors: string[] } | undefined;
const verdict: Record<string, unknown> = { built, seed };
try {
  let started = await startHost(hostDir, env, built);
  host = started.host;
  let opened = await openPage(started.origin, join(root, "browser-1"));
  browser = opened.browser;
  let page = opened.page;
  current = opened;
  // The app's own host headers (its runtime service), so this drive can call the host as the page does.
  const seen: { headers?: Record<string, string>; pin?: Record<string, string> } = {};
  await page.send("Network.enable");
  page.subscribe(({ method, params }) => {
    const request = (
      params as { request?: { url: string; method: string; headers: Record<string, string> } }
    ).request;
    if (method !== "Network.requestWillBeSent" || !request?.headers["x-pe-runtime-service"]) return;
    seen.headers ??= request.headers;
    // The page's own pin write: its headers carry the person's context.
    if (request.method === "POST" && request.url.endsWith("/pe/space/pins"))
      seen.pin = request.headers;
  });
  await page.send("Page.navigate", { url: `${started.origin}/` });
  await until("the app to call its host", async () => !!seen.headers);
  const headers = { ...seen.headers!, "content-type": "application/json" };
  const peaSession = pea(started.origin, seen.headers!);

  /* ── 1. Pea asks Pe.Space for the scene; the crossing opens that projection ─────────────── */
  const focus = (uniqueId: string) => ({
    documentKey: seed.document,
    placement: { hostDocumentKey: seed.document, linkUniqueId: null },
    subjectUniqueId: uniqueId,
  });
  const projected = await peaSession.ask({
    ...selection,
    question: {
      kind: "scene",
      scene: { focus: [focus("duct-a")], contextPaddingFt: 12, contextRepresentation: "meshes" },
    },
  });
  assert.equal(projected.status, "answered", JSON.stringify(projected.gap));
  const sceneId: string = projected.answer.artifact.id;
  verdict.scene = { id: sceneId, omissions: projected.answer.omissions };
  log(`engine scene ${sceneId}`);
  const openUrl = `${started.origin}/crossing?scene=${sceneId}&selection=${encodeURIComponent(JSON.stringify(selection))}`;
  await page.send("Page.navigate", { url: openUrl });
  let s = await drawn(page);
  assert.equal(s.scene, sceneId);
  const bytes = Buffer.from(
    await (
      await fetch(`${started.origin}/pe/space/scenes/${sceneId}/artifact`, { headers })
    ).arrayBuffer(),
  );
  const sceneBounds = (
    JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString()) as {
      bounds: Box;
    }
  ).bounds;
  log(`opened; ${s.instances} crossing instance(s); omissions ${JSON.stringify(s.omissions)}`);
  assert.equal(s.instances, 1, "the frame mounts the crossing once");
  await shot(page, OUT, "j5w-1-open.png");

  const on = (b: Box, p: number[]) =>
    p[0]! >= b.minX - 0.01 &&
    p[0]! <= b.maxX + 0.01 &&
    p[1]! >= b.minY - 0.01 &&
    p[1]! <= b.maxY + 0.01 &&
    p[2]! >= b.minZ - 0.01 &&
    p[2]! <= b.maxZ + 0.01;
  /* ── 2. Pick the duct, then the beam ────────────────────────────────────────────────────── */
  // Aim at the duct's top face, clear of the beam above it: a crossing up to the beam starts off the
  // face that looks at it (from a side face the path would climb back over the duct's edge).
  const duct = seed.boxes["duct-a"];
  const ductTop = { ...duct, minX: 1, maxX: 4, minZ: duct.maxZ };
  const pickDuct = () => pick(page, sceneBounds, [ductTop], (now) => now.subject === seed.subject);
  s = await pickDuct();
  // The duct is drawn over much of the beam: a pick that lands on the duct again is undone.
  s = await pick(
    page,
    sceneBounds,
    [seed.boxes["beam-b"]],
    (now) => Array.isArray(now.path) && on(seed.boxes["beam-b"], (now.path as number[][])[1]!),
    async () => {
      await press(page, { role: "button", name: "Clear picks", within: SEEN });
      await pickDuct();
    },
  );
  const path = s.path as number[][];
  log(`path ${JSON.stringify(path)}`);
  assert.ok(path[0]![2]! > duct.maxZ, "the path starts in free air, above the duct's top face");

  /* ── 3. Sweep: the engine's answer, and Pea's for the same path ─────────────────────────── */
  await press(page, { role: "button", name: "Sweep", within: SEEN });
  const first = (await sweepOf(page, 1)).sweep!;
  log(`picture sweep ${JSON.stringify(withoutTimings(first.answer))}`);
  const peaSweep = await peaSession.ask({
    ...selection,
    question: { kind: "clearance", clearance: { ...PROFILE, polyline: path } },
  });
  assert.equal(peaSweep.status, "answered", JSON.stringify(peaSweep.gap));
  assert.deepEqual(
    keysOf(peaSweep.answer),
    keysOf(first.answer),
    "Pea names what the picture names",
  );
  assert.deepEqual(withoutTimings(peaSweep.answer), withoutTimings(first.answer));
  assert.equal(first.answer.verdict, "full-blocked");
  assert.deepEqual(keysOf(first.answer), ["UniqueId:beam-b"], "the beam alone; never the subject");
  verdict.sweep = { picture: withoutTimings(first.answer), peaNames: keysOf(peaSweep.answer) };
  await shot(page, OUT, "j5w-2-swept.png");

  /* ── 4. Hide the obstruction the engine names first; sweep again: the same answer ──────── */
  await press(page, { role: "button", name: "Hide obstruction", within: SEEN });
  await until("hidden", async () =>
    (await read(page)).body.includes("Show obstruction") ? true : false,
  );
  await press(page, { role: "button", name: "Sweep again", within: SEEN });
  const again = (await sweepOf(page, 2)).sweep!;
  assert.deepEqual(
    withoutTimings(again.answer),
    withoutTimings(first.answer),
    "hiding changes no answer",
  );
  verdict.resweptEqual = true;
  await shot(page, OUT, "j5w-3-hidden-reswept.png");
  await press(page, { role: "button", name: "Show obstruction", within: SEEN });

  /* ── 5. Cut and pin: the host derives the verdict over the whole observation ────────────── */
  await press(page, { role: "radio", name: "box", within: `${SEEN} [aria-label="Section"]` });
  await until("a section", async () => ((await read(page)).section ? true : false));
  await press(page, { role: "button", name: "Pin crossing", within: SEEN });
  const pinned = await until("the pin", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && (now.gaps as unknown[] | null) ? now : false;
  });
  const measurement = pinned.measurement as Record<string, any>;
  assert.equal(measurement.by, "host");
  assert.equal(measurement.method, "engine-sweep");
  assert.equal(measurement.verdict, first.answer.verdict);
  assert.deepEqual(keysOf(measurement), keysOf(first.answer));
  assert.match(pinned.body, /path, swept 1 × 1 ft with 0 ft clearance: /);
  const pinId = new URL(pinned.url).searchParams.get("pin")!;
  verdict.pin = { id: pinId, measurement };
  await shot(page, OUT, "j5w-4-pinned.png");

  /* ── 6. A clear pin starting in free air beside its subject: the label speaks of the path ── */
  // The crossing's own start rule: off the duct's y = 0 face along its outward normal, past half the
  // profile's diagonal plus its clearance (and 0.01 ft), then 8 ft away from it through open air.
  const startY = -(Math.hypot(PROFILE.widthFt, PROFILE.heightFt) / 2 + PROFILE.clearanceFt + 0.01);
  const far = [
    [6, startY, 0.5],
    [6, -8, 0.5],
  ];
  // Posted from the page, as the person's own write (the page's pin headers and its cookies).
  assert.ok(seen.pin, "the page posted its pin");
  const posted = JSON.parse(
    (await page.evaluate(
      async (headers: Record<string, string>, body: string) => {
        const response = await fetch("/pe/space/pins", { method: "POST", headers, body });
        return JSON.stringify({ status: response.status, body: await response.json() });
      },
      seen.pin!,
      JSON.stringify({
        selection,
        scene: sceneId,
        subject: seed.subject,
        path: far,
        stationFt: 3,
        section: pinned.section,
        camera: pinned.camera,
        measurement: { derive: "clearance", clearance: PROFILE },
        omissions: [],
      }),
    )) as string,
  ) as { status: number; body: { id: string; measurement: { verdict: string } } };
  const farPin = posted.body;
  assert.equal(posted.status, 200, JSON.stringify(farPin));
  assert.equal(farPin.measurement.verdict, "full-clear", JSON.stringify(farPin.measurement));
  assert.deepEqual(
    keysOf(farPin.measurement as never),
    [],
    "nothing named, the subject least of all",
  );
  await page.send("Page.navigate", { url: `${started.origin}/crossing?pin=${farPin.id}` });
  const farShown = await until("the far pin", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && now.canvas && (now.gaps as unknown[] | null)
      ? now
      : false;
  });
  const label = (await page.evaluate(
    (sel: string) =>
      (document.querySelector(`${sel} [data-crossing-measurement]`) as HTMLElement).innerText,
    SEEN,
  )) as string;
  assert.equal(
    label,
    `The ${(8 + startY).toFixed(3)} ft path, swept 1 × 1 ft with 0 ft clearance: clear, no surface within the profile and clearance anywhere along it`,
  );
  assert.doesNotMatch(label, /subject|duct/i);
  verdict.farPin = { id: farPin.id, label, subject: farShown.subject };
  await shot(page, OUT, "j5w-5-far-pin.png");

  /* ── 7. Restart host and browser; the derived pin reopens identically ───────────────────── */
  await browser.close();
  browser = undefined;
  await stopOwned(host);
  host = undefined;
  started = await startHost(hostDir, env, built);
  host = started.host;
  opened = await openPage(started.origin, join(root, "browser-2"));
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
  for (const key of ["subject", "path", "section", "camera", "measurement", "omissions"] as const)
    assert.deepEqual(reopened[key], pinned[key], `reopened ${key} is identical`);
  await shot(page, OUT, "j5w-6-reopened.png");

  /* ── 8. Lose the scene bytes: the gap is named, the saved answer stays, nothing reads as clear ── */
  await browser.close();
  browser = undefined;
  await stopOwned(host);
  host = undefined;
  const state = join(root, "state");
  const lost = (readdirSync(state, { recursive: true }) as string[]).filter((p) =>
    p.endsWith(sceneId),
  );
  assert.ok(lost.length, "the retained scene blob is on disk");
  for (const p of lost) rmSync(join(state, p));
  started = await startHost(hostDir, env, built);
  host = started.host;
  opened = await openPage(started.origin, join(root, "browser-3"));
  browser = opened.browser;
  page = opened.page;
  current = opened;
  await page.send("Page.navigate", { url: `${started.origin}/crossing?pin=${pinId}` });
  const gapped = await until("the named scene gap", async () => {
    const now = await read(page);
    return now.mode === "pinned" && (now.gaps as unknown[] | null)?.length ? now : false;
  });
  assert.deepEqual(gapped.gaps, [{ role: "scene", sha256: sceneId, reason: "missing" }]);
  assert.ok(
    gapped.alerts.some((a) => a.includes(`scene ${sceneId.slice(0, 8)} missing`)),
    JSON.stringify(gapped.alerts),
  );
  assert.deepEqual(gapped.measurement, pinned.measurement, "the saved answer stays inspectable");
  await shot(page, OUT, "j5w-7-scene-missing.png");
  verdict.pageErrors = opened.errors;
  verdict.outcome = "pass";
  log("J5 engine world PASS");
} catch (error) {
  verdict.outcome = "fail";
  verdict.error = String(error instanceof Error ? error.stack : error);
  if (current) {
    verdict.lastState = await read(current.page).catch((e) => String(e));
    verdict.pageErrors = current.errors;
    await shot(current.page, OUT, "j5w-failure.png").catch(() => {});
  }
  throw error;
} finally {
  writeFileSync(join(OUT, "j5w-verdict.json"), JSON.stringify(verdict, null, 2));
  await browser?.close().catch(() => {});
  if (host) {
    await stopOwned(host);
    await exited(host, 5000).catch(() => {});
  }
  rmSync(root, { recursive: true, force: true });
}
