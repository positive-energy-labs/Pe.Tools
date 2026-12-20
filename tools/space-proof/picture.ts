// Read-only /duct-systems journey (formerly /ducts). PowerShell, from the verification checkout.
// $models is the main checkout's .artifacts/revit/detached; $walden is the absolute Walden 2192
// .rvt path. $first and $second are two distinct populated names from that opening's native roster.
// Run one case per job. Independently census placements before the journey, read back after it,
// and always run python tools/acceptance.py teardown <run> in the job's finally block.
// Chadds: require Global IFC a3643175-9ff5-4f73-baca-db291ec038b8-00906e89.
// python tools/acceptance.py setup mk-ch --web --year 2025 --all-addins --model "$models/MEP_Chadds_Clone_Aug_11_R25_local_20261028.rvt"
// python tools/acceptance.py run mk-ch -- node tools/space-proof/picture.ts journey mk-ch "SA 7" "EX 7"
// Cleremont: require six placements including four rotated.
// python tools/acceptance.py setup mk-cl --web --year 2025 --all-addins --model "$models/MEP_Brodie_Cleremont_Ross_R25_local_20261028.rvt"
// python tools/acceptance.py run mk-cl -- node tools/space-proof/picture.ts journey mk-cl "SA 19" "SA 2"
// Walden: expect incomplete coverage.
// python tools/acceptance.py setup mk-wa --web --year 2026 --detach --model "$walden"
// python tools/acceptance.py run mk-wa -- node tools/space-proof/picture.ts journey mk-wa "$first" "$second"
// journey <run> <system> <other> [comma-separated steps]  (one copied model, ev/picture/)
// single|journey <origin> <target.json> <system> <outDir> [other] [steps]   target: {kind:"document",key:string}
// compare <before-pictures.json> <after-pictures.json>   Positive deltas mean slower/more.
// PICTURE_WITNESS=<host element id> makes `pick` click only that native witness (never an issue marker) and record
// its scene row as the step's `subject`; tools/space-proof/j0_check.py prints the J0 commands that set it.
// PICTURE_PHASES=1 turns the production `?scenePerf` marks on through a page shim, keeps each step's clock, CDP timing,
// `scene.work` and the page's scene:* marks and Resource Timing in the receipt (step.phases). PICTURE_TRACE=1 (needs
// PHASES) also writes <system>-<step>.trace.json; the V8 sampler slows the page, so never trace a timing run.
// node tools/space-proof/picture-phases.ts <pictures.json> [host.log] prints one phase row per step.
// PICTURE_SWITCHES=<n> (journeys ending switch,return) keeps alternating return/switch until n subject changes in all
// (crusade row M1-d: five switches); repeated steps write <system>-<step>-<i>.png. PICTURE_MEMORY=1 records, after each
// settle and a forced GC, the page's JS heap and DOM counts (CDP Performance.getMetrics) plus Runtime.getHeapUsage
// (usedSize, totalSize, embedderHeapUsedSize, backingStorageSize = ArrayBuffer stores) as step.memory.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as poll } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { openBrowser, type BrowserPage } from "../../ts/packages/browser/src/index.ts";
import { createRequire } from "node:module";
import { hitIds, pickedIdentity, record, type Readout } from "./picture-network.ts";

declare global { interface Window { proofFrame: number } }
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const [command, source, ...args] = process.argv.slice(2);
if (!source || !["compare", "single", "journey"].includes(command!)) throw Error("Expected compare, single or journey and arguments (see picture.ts)");
if (command === "compare") {
  const [a, b] = await Promise.all([json(source), json(args[0]!)]);
  if (!a.workload || !isDeepStrictEqual(a.workload, b.workload)) throw Error("Mismatched workloads");
  for (const r of [a, b]) {
    if (!r.complete || !r.steps.every((step: { settledMs: number }) => Number.isFinite(step.settledMs)) || !isDeepStrictEqual(r.workload.steps, r.steps.map((s: { name: string }) => s.name)))
      throw Error("Incomplete journey");
  }
  console.table(a.workload.steps.map((name: string, i: number) => {
    const x = a.steps[i], y = b.steps[i];
    return { name, beforeMs: x.settledMs, afterMs: y.settledMs, deltaMs: y.settledMs - x.settledMs,
      before: x.network.count, after: y.network.count, delta: y.network.count - x.network.count,
      pictureDelta: y.network.pictureCount - x.network.pictureCount };
  }));
  process.exit(0);
}

const direct = /^https?:/.test(source);
const root = direct ? "" : resolve(import.meta.dirname, "../../.artifacts/accept", source);
const run = direct ? null : await json(resolve(root, "run.json"));
if (!direct && (typeof run.web !== "string" || run.host?.port !== run.t3Port ||
    run.home !== process.env.PE_TOOLS_PRODUCT_HOME || run.docs.length !== 1))
  throw Error("Use acceptance.py run with the matching single-model --web setup");
const origin = new URL(direct ? source : run.web).origin;
const target = direct ? await json(args.shift()!) :
  { kind: "document", key: (await json(resolve(root, "ev/doc-open-0.json"))).result.document.key };
const system = args.shift()!;
const out = direct ? args.shift()! : resolve(root, "ev/picture");
const other = args.shift();
const sequence = ["overview", "detailed", "radius", "orbit", "cut", "pick", "switch", "return"];
const steps = command === "single" ? ["overview"] : args.shift()?.split(",") ?? sequence;
if (target.kind !== "document" || typeof target.key !== "string" || !target.key || !system || !out ||
    args.length || steps[0] !== "overview" || !isDeepStrictEqual(steps, sequence.filter(s => steps.includes(s))) ||
    (steps.includes("switch") && (!other || system === other)) || (steps.includes("return") && !steps.includes("switch")))
  throw Error("Expected document target, system, output and ordered subset starting with overview; switch needs a second system");
const viewport = { width: 2560, height: 1440 };
/** Step 1's nearby radius, and the radius step's wider one (feet). */
const RADIUS = { first: 10, wide: 12 } as const;
const workload = { target, system, other, steps, viewport };
// The tool lives outside the TS workspace. Resolve its public exports from the workspace.
const workspace = createRequire(new URL("../../ts/package.json", import.meta.url));
const { routeAddress, subjectCode } = workspace("@pe/host-contracts/agent");
const url = origin + routeAddress("duct-systems").link({
  system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: system })] },
}, { target: target.key });
const stem = system.replaceAll(/[^\w.-]/g, "_");
const timeout = Number(process.env.PICTURE_TIMEOUT_MS ?? 300_000);
if (!Number.isFinite(timeout) || timeout <= 0) throw Error("Invalid PICTURE_TIMEOUT_MS");
const witness = process.env.PICTURE_WITNESS ? Number(process.env.PICTURE_WITNESS) : null;
if (witness !== null && !(Number.isSafeInteger(witness) && witness > 0)) throw Error("Invalid PICTURE_WITNESS");
const phases = process.env.PICTURE_PHASES === "1", trace = process.env.PICTURE_TRACE === "1";
const memory = process.env.PICTURE_MEMORY === "1";
const switches = process.env.PICTURE_SWITCHES ? Number(process.env.PICTURE_SWITCHES) : null;
if (switches !== null && !(Number.isSafeInteger(switches) && switches >= 2 && steps.at(-1) === "return"))
  throw Error("PICTURE_SWITCHES needs an integer >= 2 and a journey ending switch,return");
// The validated subset, then alternating return/switch until `switches` subject changes (switch and return each count).
const plan = switches === null ? steps : [...steps, ...Array.from({ length: Math.max(0, switches - 2) },
  (_, i) => i % 2 === 0 ? "switch" : "return")];
if (trace && !phases) throw Error("PICTURE_TRACE=1 needs PICTURE_PHASES=1");
// Without PICTURE_PHASES the receipt keeps its earlier shape, so its timings compare with earlier runs.
const receipt = { workload, url, commit: run?.commit, witness, startedUtc: new Date().toISOString(), complete: false,
  ...(phases ? { phases: { trace } } : {}), ...(switches !== null ? { plan } : {}), steps: [] as unknown[] };
await mkdir(out, { recursive: true });

// apps/web/src/routes/duct-systems.tsx:44,208,255 + packages/ui/src/pane/pane.tsx:32,88.
// scene/picture/picture.tsx:813-815,874,911,1003-1008; scene/renderer.ts:223-229;
// scene/scene3d.tsx:445-465,644-648; web-kernel/src/revit/element-target.ts:18.
// scene/section-controls.tsx:77,93,149; scene/picture/detail.tsx:23; ui/src/write/button.tsx:48-50,86.
// scene/readout.tsx:52; scene/minimap.tsx:173-174; frame/line-slots.tsx:157-164,286.
// products/ducts/web/src/duct-systems/screen/screen.tsx:337,811,821,839,846; ui/src/list/scroll.tsx:15 + list.tsx:74,137,188-190,215 + screen/bar.tsx:340, screen/screen.tsx:543.
// ui/src/overlay/floater.tsx:97-104 folds this body behind a native popover trigger.
const sel = {
  context: '[aria-label="section and context"]',
  pane: '[data-teach="e-picture"]', canvas: '[data-model-picture] canvas[aria-label^="3D model."]',
  radius: 'input[aria-label="Nearby radius in feet"]', cut: 'button[aria-label="Plane cut"]',
  detailed: 'button[aria-label="Read detailed"]', clear: 'button[aria-label="Clear systems"]',
  goTo: 'button[aria-label="go to a subject"]',
  goToPopover: '[popover][aria-label="go to a subject"]:popover-open',
  clearSelection: 'button[aria-label="Clear the selection · Esc"]',
  scroll: '[data-teach="e-systems"] [data-scroll]', rows: '[aria-label="systems"] [role="option"]',
};
function observe(s: typeof sel, name: string, key: string) {
  const pane = document.querySelector<HTMLElement>(s.pane);
  const c = pane?.querySelector<HTMLCanvasElement>(s.canvas);
  const rect = (el?: Element | null) => {
    if (!el?.checkVisibility()) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    return width && height ? { x, y, width, height } : null;
  };
  const text = pane?.checkVisibility() ? pane.innerText : document.body?.innerText ?? "";
  const selected = [...document.querySelectorAll(s.rows)].filter(r => r.getAttribute("aria-selected") === "true");
  const controls = pane?.querySelector<HTMLElement>(s.context)?.innerText ?? "";
  const failure = (text + "\n" + controls).match(/\b(loading|refreshing|error|failed|no meshes|no snapshot|section refused)\b|(?:scene|context):.*/i)?.[0]
    ?? pane?.querySelector('[data-outcome="error"], [data-scene-pending] > p, [data-model-picture] canvas + p')?.textContent;
  return { href: location.href, clip: rect(pane), canvas: c?.width && c.height ? rect(c) : null,
    frame: window.proofFrame ?? 0,
    bound: [...document.querySelectorAll("[data-bound-document]")].some(el => el.getAttribute("data-bound-document") === key && el.querySelector("[data-list-trigger]")?.checkVisibility()),
    selected: selected.length === 1 && selected[0]!.id.endsWith(encodeURIComponent(name)) && selected[0]!.querySelector(".pe-title")?.firstElementChild?.textContent === name,
    busy: !!document.querySelector('[data-scene-pending], [aria-busy="true"]'),
    mode: controls.includes("Detailed context") ? "meshes" : controls.includes("Overview") ? "overview" : null,
    radius: pane?.querySelector<HTMLInputElement>(s.radius)?.value ?? null,
    north: pane?.querySelector('[data-orbit-look="N"]')?.getAttribute("transform") ?? null,
    cut: pane?.querySelector(s.cut)?.getAttribute("aria-pressed") === "true",
    // What the selection readout names, so a pick is checked against the hit it clicked.
    picked: ((): Readout | null => {
      const r = pane?.querySelector<HTMLElement>('[data-picture-readout="selection"]');
      if (!r) return null;
      const subject = r.querySelector("[data-picture-subject]");
      return { text: r.innerText.replace(/\s+/g, " ").slice(0, 400),
        loss: r.querySelector("[data-pe-loss]")?.getAttribute("data-pe-loss") ?? null,
        subject: subject?.getAttribute("data-picture-subject") ?? null,
        members: subject?.getAttribute("data-picture-members") ?? null };
    })(),
    failure: failure ?? null, controls, text: text.slice(0, 700) };
}

async function act(page: BrowserPage, step: string, name: string, last: ReturnType<typeof observe> | null) {
  const click = async (selector: string) => {
    const ok = await page.evaluate((q: string) => {
      const el = document.querySelector<HTMLElement>(q);
      if (!el?.checkVisibility() || el.getAttribute("aria-disabled") === "true") return false;
      el.click();
      return true;
    }, selector);
    if (!ok) throw Error(`Missing or disabled control: ${selector}`);
  };
  const input = async (selector: string, value: string) => {
    const ok = await page.evaluate((q: string, v: string) => {
      const el = document.querySelector<HTMLInputElement>(q);
      if (!el?.checkVisibility()) return false;
      el.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.blur();
      return true;
    }, selector, value);
    if (!ok) throw Error(`Missing control: ${selector}`);
  };
  const context = async (use: () => Promise<void>) => {
    const trigger = await page.evaluate((q: string) => {
      const body = document.querySelector(q);
      if (!body || body.matches(":popover-open")) return "";
      const button = `button[commandfor="${CSS.escape(body.id)}"]`;
      return document.querySelector(button)?.checkVisibility() ? button : "";
    }, sel.context);
    if (trigger) await click(trigger);
    await use();
    if (trigger) await page.evaluate((q: string) => {
      const body = document.querySelector<HTMLElement>(q);
      if (body?.matches(":popover-open")) body.hidePopover();
      return true;
    }, sel.context);
  };
  if (step === "overview") return page.send("Page.navigate", { url });
  if (["detailed", "radius", "cut"].includes(step))
    return context(() => step === "radius" ? input(sel.radius, String(RADIUS.wide))
      : click(step === "detailed" ? sel.detailed : sel.cut));

  if (step === "switch" || step === "return") {
    await click(sel.clear);
    for (let i = 0; ; i++) {
      if (await page.evaluate(() => document.querySelector('[data-teach="e-systems"]')?.textContent?.includes(" / 0 open") ?? false)) break;
      if (i === 100) throw Error("Clear systems did not take effect");
      await poll(100);
    }
    // Scroll the virtual list. Filtering writes another Place patch and changes the workload.
    for (let i = 0; i < 200; i++) {
      if (await page.evaluate((q: string, n: string, scroll: string, first: boolean) => {
        const rows = [...document.querySelectorAll<HTMLElement>(q)];
        const row = rows.find(r => r.id.endsWith(encodeURIComponent(n)) && r.querySelector(".pe-title")?.firstElementChild?.textContent === n);
        if (!row) {
          const scroller = document.querySelector<HTMLElement>(scroll);
          if (scroller) scroller.scrollTop = first ? 0 : scroller.scrollTop + scroller.clientHeight;
          return false;
        }
        if (rows.some(r => r.getAttribute("aria-selected") === "true")) return false;
        row.scrollIntoView({ block: "nearest" });
        row.click();
        return true;
      }, sel.rows, name, sel.scroll, i === 0)) {
        // The radius step left the context wide. Narrow it back to step 1's radius as soon as the
        // switched-to picture shows its controls, so `return` repeats step 1's exact scene request
        // and really tests warm reuse (checkpoint-j1 §1); the switch absorbs the wide request.
        for (let j = 0; ; j++) {
          const radius = await page.evaluate((q: string) => document.querySelector<HTMLInputElement>(q)?.value ?? null, sel.radius);
          if (radius === String(RADIUS.first)) return;
          if (radius !== null) return context(() => input(sel.radius, String(RADIUS.first)));
          if (j === 600) throw Error(`No context controls after opening ${name}`);
          await poll(100);
        }
      }
      await poll(100);
    }
    throw Error(`Missing system row: ${name}`);
  }
  const box = last!.canvas!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  // Chromium reads `button` on a move as a held button (pointermove buttons 1 even with buttons 0),
  // and Scene3D's pointerMove treats a held move as a drag, never a hover. A hover holds nothing.
  const mouse = (type: "mousePressed" | "mouseReleased" | "mouseMoved", x: number, y: number, buttons = 0) =>
    page.send("Input.dispatchMouseEvent", { type, x, y, buttons, clickCount: 1,
      button: type === "mouseMoved" && !buttons ? "none" : "left" });
  if (step === "orbit") {
    await mouse("mousePressed", x, y, 1);
    for (let i = 1; i <= 8; i++) await mouse("mouseMoved", x + i * 16, y + i * 4, 1);
    return mouse("mouseReleased", x + 128, y + 32);
  }
  // Probe the renderer's real hover hit before clicking, never the surrounding furniture.
  // Scene3D's hover (scene3d.tsx aim) declares the element on the canvas. Where the displayed read
  // supplies its references, as every Work route with attention does (duct-systems included), it
  // writes data-revit-refs only, never data-revit-ids (observation.tsx observedElements). A ref
  // with a null elementId marks a linked element or one the read never captured; scene-target.ts
  // still appends the host element's own { elementId, uniqueId }. Real system ducts/fittings also
  // frequently carry an issue marker (data-issue), whose click (picture.tsx pickMark) still selects
  // and populates [data-picture-readout="selection"]. Prefer a clean non-issue captured member, and
  // fall back to a hovered host issue marker when no clean captured member falls under the 300 probes.
  const outcomes: Record<string, number> = {};
  const samples: Record<string, unknown> = {};
  let issueFallback: { px: number; py: number; hit: string; issue: string } | null = null;
  let totalProbes = 0;

  const probePoints = async (pts: readonly [number, number][]) => {
    for (const [px, py] of pts) {
      totalProbes++;
      await mouse("mouseMoved", px, py);
      const frame = await page.evaluate(() => window.proofFrame);
      let probe = null;
      for (let j = 0; j < 20 && !probe; j++) {
        await poll(16);
        probe = await page.evaluate((q: string, x: number, y: number, f: number) => {
          if (window.proofFrame <= f) return null;
          const el = document.elementFromPoint(x, y);
          const label = el?.getAttribute("aria-label") ?? el?.getAttribute("role");
          return { on: el?.matches(q) ? "canvas" : el ? el.tagName.toLowerCase() + (label ? ` "${label.slice(0, 40)}"` : "") : "nothing",
            issue: el?.getAttribute("data-issue") ?? null,
            ids: el?.getAttribute("data-revit-ids") ?? null, refs: el?.getAttribute("data-revit-refs") ?? null };
        }, sel.canvas, px, py, frame);
      }
      const refs: unknown = probe?.refs ? JSON.parse(probe.refs) : null;
      const captured = !!probe?.ids || Array.isArray(refs) && refs.length > 0 &&
        refs.every((r: { elementId?: unknown }) => typeof r?.elementId === "number");
      const hostRef = !!probe?.ids || Array.isArray(refs) && refs.some(
        (r: { elementId?: unknown; linkInstanceIds?: unknown }) =>
          typeof r?.elementId === "number" && !(Array.isArray(r.linkInstanceIds) && r.linkInstanceIds.length > 0));
      const outcome = !probe ? "no new frame" : probe.on !== "canvas" ? `over ${probe.on}` :
        probe.issue ? "issue marker" : captured ? "captured member" : refs ? "linked or uncaptured" : "no element";
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      samples[outcome] ??= { px, py, ...probe };
      if (outcome === "captured member" && (witness === null || hitIds(probe!.ids ?? probe!.refs ?? "").includes(witness))) {
        await mouse("mousePressed", px, py, 1);
        await mouse("mouseReleased", px, py);
        return { px, py, hit: probe!.ids ?? probe!.refs, probes: totalProbes, outcomes };
      }
      if (witness === null && outcome === "issue marker" && probe?.issue && hostRef && !issueFallback)
        issueFallback = { px, py, hit: (probe!.ids ?? probe!.refs)!, issue: probe.issue };
    }
    return null;
  };

  if (witness !== null) {
    // Frame the natively chosen witness through the real "go to a subject" control (and clear any
    // active plane cut that could slice it away), then clear selection so the final pick comes
    // solely from a real mouse hover and click on the WebGL canvas.
    if (last?.cut) await context(() => click(sel.cut));
    await click(`${sel.pane} ${sel.goTo}`);
    const searchSel = `${sel.goToPopover} input[type="search"]`;
    for (let i = 0; i < 40; i++) {
      if (await page.evaluate((q: string) => !!document.querySelector(q)?.checkVisibility(), searchSel)) break;
      await poll(50);
    }
    await input(searchSel, String(witness));
    let jumped = false;
    for (let i = 0; i < 40 && !jumped; i++) {
      await poll(50);
      jumped = await page.evaluate((pop: string, suffix: string) => {
        const opts = [...document.querySelectorAll<HTMLElement>(`${pop} [role="option"]`)];
        const row = opts.find(o => o.id.endsWith(suffix));
        if (!row) return false;
        row.click();
        return true;
      }, sel.goToPopover, `e${witness}`);
    }
    if (!jumped) throw Error(`Go-to option e${witness} did not appear for witness ${witness}`);
    // Wait for jumpTo fly-to animation to settle, then clear selection before real canvas clicking.
    let steadyNorth: string | null = null;
    let steady = 0;
    for (let i = 0; i < 60; i++) {
      await poll(80);
      const st = await page.evaluate((p: string) => ({
        north: document.querySelector(`${p} [data-orbit-look="N"]`)?.getAttribute("transform") ?? null,
        hasSel: !!document.querySelector(`${p} [data-picture-readout="selection"]`),
      }), sel.pane);
      if (st.hasSel && st.north === steadyNorth) { if (++steady >= 5) break; }
      else { steadyNorth = st.north; steady = 0; }
    }
    await click(`${sel.pane} ${sel.clearSelection}`);
    for (let i = 0; i < 40; i++) {
      if (!await page.evaluate((p: string) => !!document.querySelector(`${p} [data-picture-readout="selection"]`), sel.pane)) break;
      await poll(50);
    }
    // Spiral outward from the framed canvas centre; if context occludes the default angle, orbit
    // around the framed witness and re-probe the centre.
    const centerGrid = (rx: number, ry: number, steps: number) => {
      const pts: [number, number][] = [[x, y]];
      for (let r = 1; r <= steps; r++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
            pts.push([x + (dx / steps) * box.width * rx, y + (dy / steps) * box.height * ry]);
          }
        }
      }
      return pts;
    };
    const angles: [number, number][] = [[0, 0], [88, 0], [88, 0], [0, -72], [0, 144]];
    for (const [dx, dy] of angles) {
      if (dx || dy) {
        await mouse("mousePressed", x, y, 1);
        for (let k = 1; k <= 6; k++) await mouse("mouseMoved", x + (dx * k) / 6, y + (dy * k) / 6, 1);
        await mouse("mouseReleased", x + dx, y + dy);
        await poll(250);
      }
      const found = await probePoints(centerGrid(0.28, 0.28, 6));
      if (found) return { ...found, framed: true };
    }
    throw Error(`No hit on witness ${witness} under the probe points: ${JSON.stringify({ outcomes, samples })}`);
  }

  const defaultPts: [number, number][] = Array.from({ length: 300 }, (_, i) => [
    x + box.width * ((i * 0.618034) % 1 - 0.5) * 0.8,
    y + box.height * ((i * 0.414214) % 1 - 0.5) * 0.8,
  ]);
  const found = await probePoints(defaultPts);
  if (found) return found;
  if (issueFallback) {
    const { px, py, hit, issue } = issueFallback;
    await mouse("mouseMoved", px, py);
    const frame = await page.evaluate(() => window.proofFrame);
    for (let j = 0; j < 20; j++) {
      await poll(16);
      if (await page.evaluate((f: number) => window.proofFrame > f, frame)) break;
    }
    await mouse("mousePressed", px, py, 1);
    await mouse("mouseReleased", px, py);
    return { px, py, hit, issue, kind: "issue-marker", probes: 300, outcomes };
  }
  throw Error(`No captured member under the probe points: ${JSON.stringify({ outcomes, samples })}`);
}

// Inspect compositor output, since the renderer (renderer.ts:211,746) discards its WebGL
// buffer after submitting each frame. Ignore labels and overlays by hit-testing the sample.
async function painted(page: BrowserPage, data: string, clip: { x: number; y: number }) {
  await page.evaluate((png: string) => {
    const w = window as Window & { proofPixels?: OffscreenCanvasRenderingContext2D | null };
    delete w.proofPixels;
    const bytes = Uint8Array.fromBase64(png);
    void createImageBitmap(new Blob([bytes])).then(image => {
      const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d");
      ctx?.drawImage(image, 0, 0);
      image.close();
      w.proofPixels = ctx;
    }, () => { w.proofPixels = null; });
    return true;
  }, data);
  for (let i = 0; i < 50; i++) {
    const result = await page.evaluate((selector: string, x: number, y: number) => {
      const ctx = (window as Window & { proofPixels?: OffscreenCanvasRenderingContext2D | null }).proofPixels;
      if (ctx === undefined) return null;
      if (!ctx) return false;
      const { width, height } = ctx.canvas;
      const pixels = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer);
      const colors = new Set<number>();
      for (let j = 10; j < height - 10; j += 12)
        for (let k = 10; k < width - 10; k += 12) {
          const color = pixels[j * width + k]!;
          if (!colors.has(color) && document.elementFromPoint(x + k, y + j)?.matches(selector)) colors.add(color);
          if (colors.size >= 3) return true;
        }
      return false;
    }, sel.canvas, clip.x, clip.y);
    if (result !== null) return result;
    await poll(20);
  }
  throw Error("Screenshot decode did not finish");
}

// Page-side: this document's scene:* marks (renderer.ts, scene3d.tsx, scene-cache.ts) and scene/read Resource Timing as
// epoch ms, then cleared so the next drain holds only what followed. Per-frame marks keep their first three, last and count.
function drainPerf() {
  const epoch = (t: number) => Math.round((performance.timeOrigin + t) * 10) / 10;
  const marks = performance.getEntriesByType("mark").filter(m => m.name.startsWith("scene:")) as PerformanceMark[];
  const frames: Record<string, number> = {}, last = new Map(marks.map((m, i) => [m.name, i]));
  const kept = marks.filter((m, i) => !/^scene:(submitted|gpu-)/.test(m.name) ||
    (frames[m.name] = (frames[m.name] ?? 0) + 1) <= 3 || last.get(m.name) === i);
  const resources = (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
    .filter(r => /\/pe\/space\/scenes\/|\/call$|\/reads\/value$/.test(r.name))
    .map(r => ({ url: new URL(r.name).pathname, start: epoch(r.startTime), requestStart: epoch(r.requestStart),
      responseStart: epoch(r.responseStart), responseEnd: epoch(r.responseEnd), encodedBytes: r.encodedBodySize, bytes: r.decodedBodySize }));
  for (const name of new Set(marks.map(m => m.name))) performance.clearMarks(name);
  performance.clearResourceTimings();
  return { marks: kept.map(m => ({ name: m.name, at: epoch(m.startTime), detail: m.detail })), frames, resources };
}
// Browser-wide trace (worker thread included) through the page session; read back as a stream.
async function endTrace(page: BrowserPage, file: string) {
  const complete = new Promise<string>((ok, fail) => {
    const stop = page.subscribe(({ method, params }) => {
      if (method !== "Tracing.tracingComplete") return;
      stop();
      if (params.stream) ok(String(params.stream)); else fail(Error("trace returned no stream"));
    });
    setTimeout(() => { stop(); fail(Error("no Tracing.tracingComplete within 120 s")); }, 120_000).unref();
  });
  await page.sendRaw("Tracing.end");
  const handle = await complete, chunks: Buffer[] = [];
  for (let eof = false; !eof;) {
    const r = await page.sendRaw("IO.read", { handle, size: 8 << 20 }) as { data: string; base64Encoded?: boolean; eof: boolean };
    chunks.push(Buffer.from(r.data, r.base64Encoded ? "base64" : "utf8"));
    eof = r.eof;
  }
  await page.sendRaw("IO.close", { handle });
  await writeFile(file, Buffer.concat(chunks));
  return file;
}

const browser = await openBrowser({ mode: "headless", viewport });
try {
  const page = await browser.page({ url: "about:blank" });
  await page.send("Page.enable");
  await page.send("Network.enable", { maxPostDataSize: 16 << 20, maxResourceBufferSize: 64 << 20, maxTotalBufferSize: 128 << 20 });
  await page.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false });
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.proofFrame=0; requestAnimationFrame(function tick(){window.proofFrame++;requestAnimationFrame(tick)})" +
      // The overview rewrites the URL and drops a `&scenePerf` param (routes/__root.tsx), so answer the gate here.
      (phases ? ";performance.setResourceTimingBufferSize(1e5);(h=>{URLSearchParams.prototype.has=function(n,...a){" +
        "return n===\"scenePerf\"||h.call(this,n,...a)}})(URLSearchParams.prototype.has)" : ""),
  });
  const net = record(page, target.key, phases);
  const receiptFile = resolve(out, stem + "-pictures.json");
  let previous: Record<string, unknown> | null = null;
  const drain = () => page.evaluate(drainPerf).catch(error => String(error));
  let name = system, mode = "overview", radius: number = RADIUS.first;
  let last: ReturnType<typeof observe> | null = null;
  try {
    if (memory) await page.send("Performance.enable");
    for (const [index, step] of plan.entries()) {
      // What the previous step's picture did after it settled (its post-settle tail).
      if (previous) previous.tail = await drain();
      const start = performance.now(), from = net.calls.length;
      const clock = phases ? { startedEpochMs: Date.now(), startMs: net.elapsed() } : null;
      const traceFile = trace ? resolve(out, `${stem}-${step}.trace.json`) : null;
      const previousNorth: string | null = last?.north ?? null;
      if (step === "detailed") mode = "meshes";
      if (step === "radius") radius = RADIUS.wide;
      if (step === "switch" || step === "return") {
        name = step === "switch" ? other! : system;
        mode = "overview";
        radius = RADIUS.first;
      }
      const file = resolve(out, index < steps.length ? `${stem}-${step}.png` : `${stem}-${step}-${index}.png`);
      let action: unknown, failure: string | undefined, settledMs: number | undefined, stable = "", frame = 0;
      try {
        if (traceFile) await page.sendRaw("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { includedCategories:
          ["disabled-by-default-v8.cpu_profiler", "v8.execute", "devtools.timeline", "blink.user_timing", "toplevel"] } });
        action = await act(page, step, name, last);
        while (true) {
          await poll(100);
          last = await page.evaluate(observe, sel, name, target.key);
          const proof = net.proof(name, mode, radius);
          if (!["overview", "switch", "return"].includes(step) && !last.selected && !last.busy &&
              last.text.includes("Choose a system to see its picture."))
            throw Error(`not settled: lost selected system: ${JSON.stringify(last)}`);
          if (performance.now() - start > timeout)
            throw Error(`not settled within ${timeout} ms: ${JSON.stringify({ last, proof })}`);
          const changed = step === "orbit" ? last.north && last.north !== previousNorth :
            step === "cut" ? last.cut : step === "pick" ? last.picked : true;
          if (!changed || !last.bound || !last.selected || last.busy || last.failure || !last.canvas ||
              !last.clip || last.mode !== mode || last.radius !== String(radius) || !proof.ready) {
            stable = "";
            continue;
          }
          // A pick passes only when the readout names the hit it clicked, never on NaN or on mere
          // presence; a switch or return must not carry the old selection (checkpoint-j1 §3b).
          if (step === "pick") {
            const pickAction = action as { hit?: unknown; issue?: string | null };
            const wrong = pickedIdentity(last.picked, hitIds(String(pickAction.hit ?? "")), pickAction.issue);
            if (wrong) throw Error(`picked: ${wrong}`);
          }
          if ((step === "switch" || step === "return") && last.picked)
            throw Error(`stale selection after ${step}: ${last.picked.text.slice(0, 160)}`);
          const key = JSON.stringify([last.clip, last.canvas, last.north, net.calls.length, proof.requests]);
          if (stable !== key) { stable = key; frame = last.frame; continue; }
          if (last.frame < frame + 4) continue;
          const readyMs = Math.round(performance.now() - start);
          const { data } = await page.send("Page.captureScreenshot", { format: "png", clip: { ...last.clip, scale: 1 } });
          if (!await painted(page, data, last.clip)) throw Error("not settled: blank model canvas");
          const after = await page.evaluate(observe, sel, name, target.key);
          if (!isDeepStrictEqual({ ...after, frame: last.frame }, last) || !net.proof(name, mode, radius).ready ||
              key !== JSON.stringify([after.clip, after.canvas, after.north, net.calls.length, proof.requests])) continue;
          await writeFile(file, Buffer.from(data, "base64"));
          settledMs = readyMs;
          break;
        }
      } catch (error) {
        failure = String(error);
        throw Error(`${name} ${step}: ${failure}`);
      } finally {
        const ms = Math.round(performance.now() - start);
        const network = net.slice(from);
        const hit = step === "pick" ? hitIds(String((action as { hit?: unknown } | undefined)?.hit ?? "")) : [];
        const stepPhases: Record<string, unknown> | null = clock &&
          { ...clock, settle: await drain() };
        if (stepPhases && traceFile) stepPhases.trace = await endTrace(page, traceFile).catch(error => `trace failed: ${error}`);
        previous = stepPhases;
        receipt.steps.push({ name: step, system: name, action: action ?? step, ms, settledMs, file: failure ? null : file, failure,
          last, proof: net.proof(name, mode, radius), network, ...(step === "pick" ? { subject: net.subject(hit) } : {}),
          ...(stepPhases ? { phases: stepPhases } : {}) });
        const heap = memory && !failure ? await page.send("HeapProfiler.collectGarbage")
          .then(() => page.send("Performance.getMetrics"))
          .then(({ metrics }: { metrics: { name: string; value: number }[] }) => Object.fromEntries(metrics
            .filter(m => ["JSHeapUsedSize", "JSHeapTotalSize", "Nodes", "Documents", "JSEventListeners"].includes(m.name))
            .map(m => [m.name, m.value])))
          // JSHeapUsedSize leaves out ArrayBuffer backing stores, which hold the decoded and prepared scenes;
          // Runtime.getHeapUsage reports them as backingStorageSize (embedderHeapUsedSize: Blink's own heap).
          .then(async metrics => ({ ...metrics, ...await page.send("Runtime.getHeapUsage") }))
          .catch(error => String(error)) : null;
        if (heap) (receipt.steps.at(-1) as Record<string, unknown>).memory = heap;
        receipt.complete = !failure && index === plan.length - 1;
        await writeFile(receiptFile, JSON.stringify(receipt, null, 2));
        console.log(`${name} ${step} ${failure ? "FAILED" : file} (${ms} ms, ${network.count} requests, ${network.duplicates.length} possible repeats)`);
      }
    }
    if (previous) {
      previous.tail = await drain();
      await writeFile(receiptFile, JSON.stringify(receipt, null, 2));
    }
  } finally { net.stop(); await page.close(); }
} finally { await browser.close(); }
