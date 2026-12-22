// J10 · Decide with the history in front of you, in the web. The real-host J10 world
// (apps/host/scripts/j10-seed.ts: two syncs of local 2, a Space capture and its Pe.Space picture,
// the crossing through the duct pinned full-blocked, Work 400 CFM / 1200 FPM, one History point,
// Alternative A (650 CFM and a pipe) and B (900 FPM keeping the blocked pin), live moved on to 999
// CFM, then a beam sync, an identical sync and a missed capture) is served by a real host with no
// Revit. In headless Chromium a person opens the Timeline, reads why B was rejected, opens the
// History point read-only, opens its crossing, sweeps it offline at the point, forks C from it,
// compares A/B/the point/today side by side, checks what the beam sync reaches, returns to live;
// then the host is stopped, its disposable caches wiped, restarted, and everything reads the same.
// Every answer the page shows is checked against the Pea CLI (`pea host call`) verbatim.
//   J10_OUT=<dir> node --import jiti/register tests/e2e/j10-timeline-web.ts [--built]
import assert from "node:assert/strict";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { BrowserPage, BrowserSession } from "@pe/browser";
import { drawn, log, openPage, press, shot, startHost, until } from "./crossing-page.ts";
import { exited } from "./owned-runtime.ts";

const built = process.argv.includes("--built");
const OUT = process.env.J10_OUT ?? join(process.cwd(), "../.artifacts/j10-timeline-web");
mkdirSync(OUT, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "pe-j10w-"));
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
  execFileSync(process.execPath, ["--import", "jiti/register", "scripts/j10-seed.ts", root], {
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
  fan: string;
  place: string;
  point: string;
  pin: { id: string; subject: string; verdict: string; scene: string };
  alternatives: { A: Ref; B: Ref };
  syncs: { s1: string; s2: string; s3: string; s4: string };
  observations: { obs9: string; obs10: string };
  crossing: number[][];
  obstruction: string;
  beam: string;
  pipe: string;
  missed: string;
};
save("j10-seed.json", seed);
const DOC = seed.document;
const FAN_PATH = ["equipmentFlows", seed.fan, "edit", "value"];

/* ── The Pea CLI, as a person's terminal runs it against this host ─────────────────────────── */
const cliEnv = (origin: string): NodeJS.ProcessEnv => {
  const dir = join(seed.stateDir, "state", "service");
  const port = Number(new URL(origin).port);
  const receipt = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .find((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).port === port);
  assert.ok(receipt, `no service receipt for port ${port} in ${dir}`);
  return { ...env, PE_TOOLS_HOST_SERVICE_NAME: receipt.slice(0, -".json".length) };
};
let peaCalls = 0;
/** The CLI's whole printed result: an HTTP route's body, or an operation's envelope. */
async function peaResult(origin: string, key: string, request: unknown): Promise<any> {
  const file = join(root, `pea-${++peaCalls}.json`);
  writeFileSync(file, JSON.stringify(request));
  const args = ["--import", "jiti/register", "apps/pea/src/main.ts", "host", "call"];
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [...args, "--host", origin, "--key", key, "--request-file", file, "--json"],
    { cwd: tsDir, env: cliEnv(origin), timeout: 60_000, maxBuffer: 16 << 20 },
  );
  const result = JSON.parse(stdout);
  save(`j10-pea-${peaCalls}-${key.replace(/[^a-z.-]/gi, "_")}.json`, { request, result });
  return result;
}
/** An HTTP route's body, or an operation's data from its executed envelope. */
async function pea(origin: string, key: string, request: unknown): Promise<any> {
  const result = await peaResult(origin, key, request);
  if (key.startsWith("http:")) return result;
  assert.equal(result.kind, "executed", JSON.stringify(result));
  return result.result.data;
}
/** Two answers to one question differ only by when they were read. */
const timeless = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(timeless)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !/(^ms$|Ms$)/.test(k))
            .map(([k, v]) => [k, timeless(v)]),
        )
      : value;
const valueText = (value: unknown) =>
  value === null || value === undefined
    ? "blank"
    : typeof value !== "object"
      ? String(value)
      : Object.keys(value).length
        ? JSON.stringify(value)
        : "empty";

/* ── The page, read from its own visible copy ──────────────────────────────────────────────── */
const evaluate = async <T>(page: BrowserPage, fn: (arg: string) => string, arg = "") =>
  JSON.parse((await page.evaluate(fn, arg)) as string) as T;
const text = (page: BrowserPage, selector: string) =>
  evaluate<string | null>(
    page,
    (sel) => JSON.stringify((document.querySelector(sel) as HTMLElement | null)?.innerText ?? null),
    selector,
  );
const attr = (page: BrowserPage, selector: string, name: string) =>
  evaluate<string | null>(
    page,
    (arg) => {
      const [sel, n] = JSON.parse(arg) as [string, string];
      return JSON.stringify(document.querySelector(sel)?.getAttribute(n) ?? null);
    },
    JSON.stringify([selector, name]),
  );
const url = (page: BrowserPage) => evaluate<string>(page, () => JSON.stringify(location.href));
/** Each side's recorded Work leaf, as the side panel shows it. */
const sideValue = (page: BrowserPage, route: string, path: unknown[]) =>
  attr(
    page,
    `[data-side-panel] [data-side-work="${route}"] [data-path='${JSON.stringify(path)}']`,
    "data-value",
  );
/** Every drawn Work row of the Compare view: route, path, both cells and the difference. */
const compareRows = (page: BrowserPage) =>
  evaluate<{ route: string; path: string; left: string; right: string; change: string }[]>(
    page,
    () =>
      JSON.stringify(
        [...document.querySelectorAll("[data-compare-work] tr[data-path]")].map((tr) => ({
          route: tr.closest("[data-compare-work]")!.getAttribute("data-compare-work")!,
          path: tr.getAttribute("data-path")!,
          left: (tr.querySelector('[data-side="left"]') as HTMLElement).innerText,
          right: (tr.querySelector('[data-side="right"]') as HTMLElement).innerText,
          change: tr.getAttribute("data-change")!,
        })),
      ),
  );
const measureRows = (page: BrowserPage) =>
  evaluate<{ kind: string; subject: string; left: string; right: string }[]>(page, () =>
    JSON.stringify(
      [...document.querySelectorAll("[data-measure]")].map((tr) => ({
        kind: tr.getAttribute("data-measure")!,
        subject: tr.getAttribute("data-subject")!,
        left: (tr.querySelector('[data-side="left"]') as HTMLElement).innerText,
        right: (tr.querySelector('[data-side="right"]') as HTMLElement).innerText,
      })),
    ),
  );

let host: ChildProcess | undefined;
let browser: BrowserSession | undefined;
let current: { page: BrowserPage; errors: string[] } | undefined;
const verdict: Record<string, unknown> = { built, seed };

async function boot() {
  const started = await startHost(hostDir, env, built);
  host = started.host;
  const hostOrigin = await until("the host's service address", async () => {
    const port = /pe-host service claim acquired pid=\d+ port=(\d+)/.exec(started.output())?.[1];
    return port ? `http://127.0.0.1:${port}` : false;
  });
  return { origin: started.origin, hostOrigin };
}
/** Stop the host this journey owns and wait until it is gone (nothing of it left behind). */
async function stop() {
  const owned = host;
  host = undefined;
  if (!owned || owned.exitCode !== null || owned.signalCode !== null) return;
  owned.kill("SIGTERM");
  await exited(owned, 15_000).catch(async () => {
    owned.kill("SIGKILL");
    await exited(owned, 5_000);
  });
}

/** One `decision.compare` the page settled on: its exact request and answer. */
async function settledCompare(page: BrowserPage, left: string, right: string) {
  return until(`compare ${left} | ${right}`, async () => {
    const request = await attr(page, "[data-compare-request]", "data-compare-request");
    const result = await attr(page, "[data-compare-result]", "data-compare-result");
    const error = await text(page, "[data-compare-error]");
    if (error) throw Error(`Compare refused in the page: ${error}`);
    if (!request || !result) return false;
    const r = JSON.parse(request);
    const side = (s: any) =>
      s.kind === "live"
        ? "live"
        : s.kind === "point"
          ? `point:${s.pointId}`
          : `alt:${s.alternativeId}${s.revision === undefined ? "" : `:${s.revision}`}`;
    return side(r.left) === left && side(r.right) === right
      ? { request: r, result: JSON.parse(result) }
      : false;
  });
}
/** The page's compare agrees with Pea's verbatim, value by value in the drawn cells too. */
async function agreeWithPea(page: BrowserPage, hostOrigin: string, left: string, right: string) {
  const web = await settledCompare(page, left, right);
  const cli = await pea(hostOrigin, "decision.compare", web.request);
  assert.deepEqual(timeless(web.result), timeless(cli), "the page shows Pea's own answer");
  const rows = await compareRows(page);
  for (const change of cli.diff.workChanges)
    for (const c of change.changed) {
      const row = rows.find(
        (r) => r.route === change.key.route && r.path === JSON.stringify(c.path),
      );
      assert.ok(row, `drawn row ${change.key.route} ${JSON.stringify(c.path)}`);
      assert.deepEqual(
        [row.left, row.right, row.change],
        [valueText(c.left), valueText(c.right), "changed"],
      );
    }
  const measures = await measureRows(page);
  for (const m of cli.diff.measurementChanges) {
    const row = measures.find((r) => r.kind === m.kind && r.subject === m.subject);
    assert.ok(row, `drawn measurement ${m.kind} ${m.subject}`);
    for (const [side, value] of [
      [row.left, m.left],
      [row.right, m.right],
    ] as const) {
      // A pin or rehearsal names its verdict; a spatial side nests it in its whole answer.
      const verdict =
        value && typeof value === "object"
          ? "verdict" in value
            ? value.verdict
            : "answer" in value &&
                value.answer &&
                typeof value.answer === "object" &&
                "verdict" in value.answer
              ? value.answer.verdict
              : null
          : null;
      if (verdict)
        assert.ok(side.includes(String(verdict)), `${m.kind} cell ${side} names ${verdict}`);
    }
  }
  return { request: web.request, result: cli, rows, measures };
}
/**
 * Press a control once it is shown. A page that just loaded, and a menu or popover fading in, hold
 * their controls absent (unrendered, or at opacity 0) for a moment; any other refusal fails at once.
 */
const pressShown = (page: BrowserPage, target: Parameters<typeof press>[1]) =>
  until(`${typeof target === "string" ? target : String(target.name)} shown`, async () => {
    try {
      await press(page, target);
      return true;
    } catch (error) {
      if (String(error).includes('"reason":"absent"')) return false;
      throw error;
    }
  });
/** Open a menu and choose one of its items. */
const choose = async (page: BrowserPage, trigger: string | RegExp, item: string | RegExp) => {
  await pressShown(page, { role: "button", name: trigger });
  await pressShown(page, { role: "menuitem", name: item });
};
const pick = (page: BrowserPage, place: "Left side" | "Right side", item: string | RegExp) =>
  choose(page, new RegExp(`^${place}:`), item);
const altSide = (ref: Ref) => `alt:${ref.id}:${ref.revision}`;
const openHistory = async (page: BrowserPage, kind: "point" | "live") => {
  // Opening a point loads a new document. The embedded p3 editor takes focus as it mounts,
  // dismissing a popover opened during startup. Drive the fully loaded desk.
  if (kind === "point" && process.env.T3CODE_PE_DIR)
    await until("Pea composer on the point page", async () =>
      page.evaluate((point) => {
        const frame = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe");
        return (
          new URL(location.href).searchParams.get("at") === point &&
          !!frame?.contentDocument?.querySelector('[data-testid="composer-editor"]')
        );
      }, seed.point),
    );
  await pressShown(page, { role: "button", name: "History" });
  return until(`the ${kind} side panel`, async () => {
    const panel = await attr(page, "[data-side-panel]", "data-side-panel");
    const busy = await text(page, "[data-side-panel] [aria-busy]");
    return panel === kind && !busy && (await sideValue(page, "fans", FAN_PATH)) !== null;
  });
};

try {
  let { origin, hostOrigin } = await boot();
  const opened = await openPage(origin, join(root, "browser"));
  browser = opened.browser;
  const page = opened.page;
  current = opened;
  const fansLive = `${origin}/fans?place=${seed.place}`;

  /* ── 1. Timeline: what Alternative B's kept evidence says, as the host says and Pea reads ── */
  await page.send("Page.navigate", { url: fansLive });
  const B = seed.alternatives.B;
  const markB = `[data-timeline="mark"][data-source="${B.id}"] button`;
  await until(
    "the Timeline with Alternative B",
    async () => !!(await attr(page, markB, "aria-label")),
  );
  await pressShown(page, markB);
  const detail = `[data-alternative-detail="${B.id}"]`;
  await until(
    "B's provenance",
    async () => !!(await text(page, `${detail} [data-alternative-work]`)),
  );
  const evidence = await evaluate<string[]>(
    page,
    (sel) =>
      JSON.stringify(
        [...document.querySelectorAll(`${sel} [data-evidence]`)].map((e) =>
          (e as HTMLElement).innerText.trim(),
        ),
      ),
    detail,
  );
  const bWork = (await text(page, `${detail} [data-alternative-work]`))!;
  const readTimeline = async (): Promise<any[]> =>
    (
      await pea(hostOrigin, "http:reads.value", {
        body: { read: "shell.timeline", args: { document: DOC } },
      })
    ).value.events;
  const events = await readTimeline();
  const forkB = events.find((e) => e.kind === "alternative-fork" && e.target?.id === B.id);
  // The mark's own revision: the fork is revision 0, kept with B's crossing pin.
  const peaEvidence: string[] = forkB.target.evidence.map((e: any) => e.text);
  assert.deepEqual(evidence, peaEvidence, "the mark shows the evidence Pea's Timeline reads");
  assert.ok(
    forkB.target.evidence.some(
      (e: any) => e.kind === "blocked-crossing" && e.text.includes(seed.obstruction),
    ),
    "B's kept crossing is blocked by the duct",
  );
  // What the mark's revision changed against its point, as Pea's compare says it.
  const markVsPoint = await pea(hostOrigin, "decision.compare", {
    document: DOC,
    left: { kind: "point", pointId: seed.point },
    right: { kind: "alternative", alternativeId: B.id, revision: forkB.target.revision },
  });
  const markLines = markVsPoint.diff.workChanges.flatMap((c: any) =>
    c.changed.map(
      (d: any) =>
        `${c.key.route} › ${d.path.join(" › ")}: ${valueText(d.left)} → ${valueText(d.right)}`,
    ),
  );
  if (markLines.length) for (const line of markLines) assert.ok(bWork.includes(line), bWork);
  else assert.ok(bWork.includes("Same Work as its base point"), bWork);
  // B's latest revision carries its duct change: 1200 → 900, as Pea compares it.
  const bVsPoint = await pea(hostOrigin, "decision.compare", {
    document: DOC,
    left: { kind: "point", pointId: seed.point },
    right: { kind: "alternative", alternativeId: B.id, revision: B.revision },
  });
  const ductChange = bVsPoint.diff.workChanges.find((c: any) => c.key.route === "duct-systems");
  assert.deepEqual(
    ductChange.changed.map((c: any) => [c.left, c.right]),
    [[1200, 900]],
  );
  await shot(page, OUT, "j10-1-timeline.png");
  verdict.timeline = {
    revision: forkB.target.revision,
    evidence,
    peaEvidence,
    work: bWork,
    peaWork: markLines,
  };

  /* ── 2. The History point, read-only: recorded Work, never live ──────────────────────────── */
  const pointMark = `[data-timeline="mark"][data-event="history-point"] a`;
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });
  await pressShown(page, pointMark);
  await until(
    "the point address",
    async () => new URL(await url(page)).searchParams.get("at") === seed.point,
  );
  await openHistory(page, "point");
  // Open History as soon as the new document offers it. Pea starting beside it
  // must leave this same panel focused and usable without a second press.
  if (process.env.T3CODE_PE_DIR) {
    const composerMounted = () =>
      page.evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe");
        return !!frame?.contentDocument?.querySelector('[data-testid="composer-editor"]');
      });
    const mountedAtRead = await composerMounted();
    if (!mountedAtRead) await until("Pea beside the open History panel", composerMounted);
    const focused = await page.evaluate(
      () =>
        !!document.activeElement
          ?.closest(":popover-open")
          ?.querySelector('[data-side-panel="point"]'),
    );
    verdict.startup = { mountedAtRead, focused };
    assert.ok(focused, "History retains focus when Pea starts");
  }
  const recorded = await sideValue(page, "fans", FAN_PATH);
  assert.equal(recorded, "400", "the point shows its recorded 400 CFM");
  assert.equal(
    await sideValue(page, "duct-systems", ["velocitySupplyFpm", "edit", "value"]),
    "1200",
  );
  const panelText = (await text(page, "[data-side-panel]"))!;
  assert.ok(!panelText.includes("999"), "no live value under the point");
  assert.match(panelText, /read-only/);
  await shot(page, OUT, "j10-2-at-point.png");

  /* ── 4. An offline question at the point: Pe.Space over the point's sealed capture ───────── */
  await pressShown(page, { role: "button", name: "Sweep this crossing offline at this point" });
  const offline = JSON.parse(
    await until<string>(
      "the offline answer",
      async () => (await attr(page, "[data-offline-answer]", "data-offline-answer")) ?? false,
    ),
  );
  const sweep = {
    kind: "clearance",
    clearance: { polyline: seed.crossing, widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
  };
  const atPoint = await pea(hostOrigin, "decision.compare", {
    document: DOC,
    left: { kind: "point", pointId: seed.point },
    right: { kind: "point", pointId: seed.point },
    question: sweep,
  });
  assert.deepEqual(
    timeless(offline),
    timeless(atPoint.left.spatialAnswer),
    "Pea answers the same at the point",
  );
  assert.equal(offline.answer.verdict, "full-blocked");
  assert.equal(offline.provenance.observationId, seed.observations.obs9);
  verdict.offline = { web: timeless(offline), pea: timeless(atPoint.left.spatialAnswer) };

  /* ── 5. Fork Alternative C from the point ────────────────────────────────────────────────── */
  await pressShown(page, { role: "textbox", name: "Alternative name" });
  await page.send("Input.insertText", { text: "C" });
  await pressShown(page, { role: "button", name: "Fork alternative from this point" });
  await until("C listed", async () =>
    JSON.parse((await attr(page, "[data-forked]", "data-forked")) ?? "[]").includes("C"),
  );
  const listed = await pea(hostOrigin, "http:alternatives.list", { query: { document: DOC } });
  const C = listed.alternatives.find((a: any) => a.name === "C");
  assert.equal(C?.basePointId, seed.point, "C persists on the host, forked from the point");
  verdict.fork = { C: C.alternativeId };

  /* ── 3. The point's crossing: the picture draws, verdict and obstruction as Pea reads them ─ */
  await pressShown(page, { role: "link", name: "Open crossing" });
  const crossing = await drawn(page);
  const pinRead = await pea(hostOrigin, "http:space.pin-read", { params: { id: seed.pin.id } });
  assert.equal(crossing.scene, pinRead.pin.scene);
  const measured: any = crossing.measurement;
  assert.equal(measured?.verdict, pinRead.pin.measurement.verdict);
  assert.equal(pinRead.pin.measurement.verdict, "full-blocked");
  assert.ok(crossing.body.includes(seed.obstruction), "the crossing names the duct");
  await shot(page, OUT, "j10-3-crossing.png");
  verdict.crossing = { measurement: crossing.measurement, pea: pinRead.pin.measurement };

  /* ── 6. Compare: the point vs today, A vs B (with B's crossing swept), B vs the point ────── */
  await page.send("Page.navigate", {
    url: `${origin}/fans?place=${seed.place}&target=${encodeURIComponent(DOC)}&at=${seed.point}`,
  });
  await openHistory(page, "point");
  await pressShown(page, { role: "link", name: /^Compare with today/ });
  const today = await agreeWithPea(page, hostOrigin, `point:${seed.point}`, "live");
  const fanRow = today.rows.find((r) => r.route === "fans" && r.path === JSON.stringify(FAN_PATH));
  assert.deepEqual(
    [fanRow?.left, fanRow?.right],
    ["400", "999"],
    "the point's 400 beside today's 999",
  );
  await shot(page, OUT, "j10-5-compare-today.png");
  const A = seed.alternatives.A;
  await pick(page, "Left side", /^Alternative A · r1/);
  await settledCompare(page, altSide(A), "live");
  await pick(page, "Right side", /^Alternative B · r1/);
  await agreeWithPea(page, hostOrigin, altSide(A), altSide(B));
  await choose(page, "Offline spatial check", /^Sweep UniqueId:duct-uid-202/);
  const ab = await agreeWithPea(page, hostOrigin, altSide(A), altSide(B));
  const spatial = ab.result.diff.measurementChanges.find((m: any) => m.kind === "spatial");
  // A spatial side is { status, gap, answer }: the whole clearance answer, timings removed.
  assert.deepEqual(
    [spatial.left.answer?.verdict, spatial.right.answer?.verdict],
    ["full-blocked", "full-blocked"],
  );
  const abFans = ab.rows.find((r) => r.route === "fans" && r.path === JSON.stringify(FAN_PATH));
  assert.deepEqual([abFans?.left, abFans?.right], ["650", "400"]);
  const abUrl = await url(page);
  await shot(page, OUT, "j10-4-compare-options.png");
  await pick(page, "Left side", /^Alternative B · r1/);
  await settledCompare(page, altSide(B), altSide(B));
  await pick(page, "Right side", /^History point/);
  const bp = await agreeWithPea(page, hostOrigin, altSide(B), `point:${seed.point}`);
  const rehearsal = bp.measures.find((m) => m.kind === "rehearsal");
  assert.ok(rehearsal, "B's rehearsal standing is drawn");
  verdict.compare = {
    today: today.result.diff,
    ab: ab.result.diff,
    bPoint: bp.result.diff,
    abUrl,
  };

  /* ── Sync impact: the beam sync reaches A; identical content and the missed capture said ─── */
  await pressShown(page, { role: "button", name: "Return to live" });
  await until("live Fans", async () => {
    const now = new URL(await url(page));
    return (
      now.pathname === "/fans" && !now.searchParams.has("at") && !now.searchParams.has("compare")
    );
  });
  const s = seed.syncs;
  const markOf = (id: string) => `[data-timeline="mark"][data-source="${id}"] button`;
  await until("sync marks", async () => !!(await attr(page, markOf(s.s2), "aria-label")));
  assert.match(
    (await attr(page, markOf(s.s3), "aria-label"))!,
    /same content as the previous capture/,
  );
  assert.match((await attr(page, markOf(s.s4), "aria-label"))!, /gap · capture failed/);
  await pressShown(page, markOf(s.s2));
  await pressShown(page, { role: "button", name: "Check which designs this sync reaches" });
  await until(
    "impact",
    async () => (await attr(page, "[data-sync-impact]", "data-sync-impact")) === "compared",
  );
  const affected = (await text(page, '[data-impact-affected="A"]'))!;
  const impact = await pea(hostOrigin, "document.sync.impact", {
    before: s.s1,
    after: s.s2,
    document: DOC,
  });
  assert.deepEqual(
    impact.affectedAlternatives.map((a: any) => a.alternative.name),
    ["A"],
  );
  assert.ok(affected.includes(impact.affectedAlternatives[0].findings[0].reason), affected);
  // The same sync pair for a local with no sync of this central: its alternatives never join.
  const foreign = await peaResult(hostOrigin, "document.sync.impact", {
    before: s.s1,
    after: s.s2,
    document: "doc:central-local-3",
  });
  // Pea's envelope carries the refusal's code, not the HTTP 409 the host answered with.
  assert.deepEqual([foreign.kind, foreign.code], ["refused", "selection.document-mismatch"]);
  assert.match(foreign.reason, /doc:central-local-3 has no sync of that central/);
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });
  await pressShown(page, markOf(s.s4));
  await pressShown(page, { role: "button", name: "Check which designs this sync reaches" });
  await until(
    "gap",
    async () => (await attr(page, "[data-sync-impact]", "data-sync-impact")) === "gap",
  );
  const gap = (await text(page, `[data-sync-detail="${s.s4}"]`))!;
  assert.ok(gap.includes(seed.missed), gap);
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });
  verdict.impact = { affected, gap };

  /* ── 7. Live again: today's Work, with no point and no comparison in the address ─────────── */
  await openHistory(page, "live");
  assert.equal(await sideValue(page, "fans", FAN_PATH), "999", "live shows today's 999 CFM");
  verdict.live = { url: await url(page), fans: "999" };

  /* ── 8. Stop, wipe every disposable cache, restart with no Revit: the same answers ───────── */
  const beforeRestart = { ab: timeless(ab.result), offline: timeless(offline), pin: pinRead };
  const beforeEvents = await readTimeline();
  assert.ok(beforeEvents.some((e) => e.kind === "work-edit" && e.actor?.kind === "human"));
  const service = cliEnv(hostOrigin).PE_TOOLS_HOST_SERVICE_NAME!;
  const hostState = join(seed.stateDir, "state", "host", service);
  // Off the app first: a dev page reloads itself when its server returns, racing the reopen below.
  await page.send("Page.navigate", { url: "about:blank" });
  await stop();
  // Each service owns its cache.db and disposable pictures. Keep pe.db and its durable blobs.
  assert.equal(seed.stateDir, join(root, "user-home", ".local-state"));
  const cache = join(hostState, "cache");
  const wiped = readdirSync(cache);
  assert.ok(wiped.includes("cache.db") && wiped.includes("disposable"));
  rmSync(cache, { recursive: true });
  rmSync(join(seed.stateDir, "cache"), { recursive: true, force: true });
  assert.ok(!existsSync(cache) && existsSync(join(hostState, "pe.db")));
  verdict.wiped = { cache, entries: wiped };
  ({ origin, hostOrigin } = await boot());
  assert.deepEqual(
    await readTimeline(),
    beforeEvents,
    "Timeline events and authors survive restart",
  );
  const reopened = new URL(abUrl);
  await page.send("Page.navigate", { url: `${origin}${reopened.pathname}${reopened.search}` });
  const again = await agreeWithPea(page, hostOrigin, altSide(A), altSide(B));
  assert.deepEqual(
    timeless(again.result),
    beforeRestart.ab,
    "Compare answers the same after the wipe",
  );
  await shot(page, OUT, "j10-6-after-restart.png");
  await page.send("Page.navigate", {
    url: `${origin}/fans?place=${seed.place}&target=${encodeURIComponent(DOC)}&at=${seed.point}`,
  });
  await openHistory(page, "point");
  assert.equal(await sideValue(page, "fans", FAN_PATH), "400");
  await pressShown(page, { role: "button", name: "Sweep this crossing offline at this point" });
  const replay = await until<string>(
    "the reopened offline answer",
    async () => (await attr(page, "[data-offline-answer]", "data-offline-answer")) ?? false,
  );
  assert.deepEqual(timeless(JSON.parse(replay)), beforeRestart.offline);
  await page.send("Page.navigate", { url: `${origin}/crossing?pin=${seed.pin.id}` });
  const redrawn = await drawn(page);
  assert.equal(redrawn.scene, beforeRestart.pin.pin.scene);
  assert.deepEqual(redrawn.measurement, crossing.measurement);
  assert.deepEqual(opened.errors, [], "no page errors");
  verdict.pageErrors = opened.errors;
  verdict.outcome = "pass";
  log("J10 web PASS");
} catch (error) {
  verdict.outcome = "fail";
  verdict.error = String(error instanceof Error ? error.stack : error);
  if (current) {
    verdict.pageErrors = current.errors;
    verdict.lastUrl = await url(current.page).catch((e) => String(e));
    verdict.lastText = await evaluate(current.page, () =>
      JSON.stringify(document.body.textContent),
    ).catch((e) => String(e));
    await shot(current.page, OUT, "j10-failure.png").catch(() => {});
  }
  throw error;
} finally {
  save("j10-verdict.json", verdict);
  await browser?.close().catch(() => {});
  await stop().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
