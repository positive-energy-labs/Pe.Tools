// The whole e2e helper: trusted CDP input on a real control, and reads of the rendered DOM.
// No element.click(), app handlers, stores or fetch. Gestures come from @pe/browser: they re-locate,
// refuse disabled/covered controls and hit-test before pressing; Runtime.evaluate only reads.
// Browser: explicitly owned or consented CDP endpoint; pass its port as CDP_PORT.
// Hold operators own 9222/9223/9231, so there is no default port.
import {
  connectCdp,
  gestures,
  getTargets,
  type GestureResult,
  type GestureTarget,
} from "@pe/browser";
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { composerTurn } from "./composer-turn.ts";

export type Page = Awaited<ReturnType<typeof connect>>;

export async function connect(
  port = Number(process.env.CDP_PORT),
  targetId = process.env.CDP_TARGET,
) {
  if (!port)
    throw new Error("PRECONDITION: CDP_PORT (an explicitly owned or consented browser) is unset");
  const target = (await getTargets(port)).find(
    (t) => t.type === "page" && (!targetId || t.id === targetId),
  );
  if (!target) {
    throw new Error(`PRECONDITION: no Chrome page target ${targetId ?? "(any)"}`);
  }
  if (!target.webSocketDebuggerUrl)
    throw new Error(`PRECONDITION: target ${target.id} has no CDP endpoint`);
  const transport = await connectCdp(target.webSocketDebuggerUrl);
  let loadSerial = 0;
  const errors: string[] = [];
  const unsubscribe = transport.subscribe((event) => {
    if (event.method === "Page.loadEventFired") loadSerial++;
    if (event.method === "Runtime.exceptionThrown") {
      const params = event.params as {
        exceptionDetails: { exception?: { description?: string }; text: string };
      };
      errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    }
  });
  // Existing interaction helpers deliberately accept dynamic CDP and flattened frame sessions.
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
    transport.sendRaw(method, params as Record<string, unknown>, { sessionId });
  const read = async <T>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails)
      throw new Error(
        `read: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`,
      );
    return r.result.value as T;
  };
  try {
    // No viewport override: `pea browser launch --viewport` holds it, and an override set here would
    // lift when this client detaches, relayouting the page on every connect.
    await send("Runtime.enable");
    await send("Page.enable");
    // Each dev launch serves deps from a fresh temp dir; a cached module graph points at the old one.
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
  } catch (error) {
    unsubscribe();
    await transport.close();
    throw error;
  }
  const g = gestures(transport, { trace: process.env.E2E_TRACE });
  const inputEvents: unknown[] = [];
  /** A blocked gesture pressed nothing, so retry it until it lands; time out with the last refusal. */
  const click = async (
    target: GestureTarget,
    what: string,
    completed?: () => Promise<boolean>,
    prepare?: () => Promise<unknown>,
  ) => {
    let last: GestureResult | undefined;
    await page
      .until(async () => {
        if (await completed?.()) return true;
        await prepare?.();
        last = await g.click(target);
        inputEvents.push({ what, ...last });
        return last.outcome === "done";
      }, what)
      .catch((error) => {
        throw new Error(`CDP click blocked on ${what}: ${JSON.stringify(last)}`, { cause: error });
      });
  };
  const page = {
    inputEvents,
    /** Uncaught page exceptions, for evidence dumps only (never an assertion). */
    errors,
    onEvent(listener: (event: { method?: string; params?: any; sessionId?: string }) => void) {
      return transport.subscribe(listener);
    },
    send,
    read,
    evaluate: transport.evaluate.bind(transport),
    close: async () => {
      unsubscribe();
      await transport.close();
    },
    text: () => read<string>("document.body.innerText"),
    textOf: (selector: string) =>
      read<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`),
    count: (selector: string) =>
      read<number>(
        `[...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.getClientRects().length).length`,
      ),
    /** Is a visible control with this text or aria-label rendered (optionally inside `within`)? */
    has: async (name: string | RegExp, within?: string) =>
      (await g.locate({ name, ...(within ? { within } : {}) })) !== null,
    /** The @pe/browser gestures on this page, for outcome-returning calls (type with read-back). */
    gestures: g,
    url: () => read<string>("location.href"),
    async open(url: string) {
      const before = loadSerial;
      // Leaving a loaded Revit route can hold the old page past the 30 s command default.
      const navigation: any = await transport.sendRaw(
        "Page.navigate",
        { url },
        { timeoutMs: NAVIGATE_MS },
      );
      if (navigation.errorText) throw new Error(`Page.navigate: ${navigation.errorText}`);
      await page.until(
        async () =>
          (!navigation.loaderId || loadSerial > before) &&
          (await read<boolean>("document.readyState === 'complete'")),
        "page load",
        60_000,
      );
    },
    async reload() {
      const before = loadSerial;
      await transport.sendRaw("Page.reload", {}, { timeoutMs: NAVIGATE_MS });
      await page.until(
        async () =>
          loadSerial > before && (await read<boolean>("document.readyState === 'complete'")),
        "reload",
        60_000,
      );
    },
    /** Poll until `check` is truthy; the timeout names what never appeared. */
    async until<T>(check: () => Promise<T>, what: string, ms = 15_000): Promise<NonNullable<T>> {
      const end = Date.now() + ms;
      let lastError: unknown;
      for (;;) {
        const v = await check().catch((error) => {
          lastError = error;
          return undefined;
        });
        if (v) return v as NonNullable<T>;
        if (Date.now() > end)
          throw new Error(`timed out waiting for ${what}`, { cause: lastError });
        await new Promise((r) => setTimeout(r, 200));
      }
    },
    waitText: (s: string, ms?: number) =>
      page.until(async () => (await page.text()).includes(s), `text "${s}"`, ms),
    /** Click the visible control (button, link, role=button/menuitem/tab, summary) whose text or aria-label matches. */
    async click(name: string | RegExp, within?: string, completed?: () => Promise<boolean>) {
      await click({ name, ...(within ? { within } : {}) }, `control ${name}`, completed);
    },
    /**
     * Click a grid cell's editor: the row whose text has every `row` word, under header `column`.
     * A cell with no editor (blank = the type lacks the parameter) is a PRECONDITION, not a no-op.
     */
    async clickCell(row: string[], column: string) {
      await page.until(
        () => read<boolean>(`(${matrixRows(column)}) > 0`),
        `the matrix rows under ${column}`,
        MATRIX_MS,
      );
      const cell = await page.until(
        () =>
          read<"editor" | "none" | null>(
            `(() => { const td = ${cellOf(row, column)}; return td ? (td.querySelector(${JSON.stringify(EDITOR)}) ? "editor" : "none") : null; })()`,
          ),
        `cell ${row.join("/")} × ${column}`,
      );
      if (cell === "none")
        throw new Error(`PRECONDITION: ${row.join("/")} has no ${column} (the cell has no editor)`);
      // Gestures take a selector, so mark the cell's editor on every attempt and target the mark.
      await click("[data-e2e-cell]", `cell ${row.join("/")} × ${column} editor`, undefined, () =>
        read(`(() => {
          for (const e of document.querySelectorAll("[data-e2e-cell]")) e.removeAttribute("data-e2e-cell");
          ${cellOf(row, column)}?.querySelector(${JSON.stringify(EDITOR)})?.setAttribute("data-e2e-cell", "");
        })()`),
      );
    },
    /** Type a value into a grid cell as a person does: click, select all, delete, type, Enter. */
    async setCell(row: string[], column: string, text: string) {
      await page.clickCell(row, column);
      await page.press("a", CTRL);
      await page.press("Delete");
      await page.type(text);
      await page.press("Enter");
    },
    /** What a grid cell renders: its shown value, its inline text, and its drawn marks. */
    readCell: (row: string[], column: string) =>
      read<{
        value: string;
        /** The cell's inline rendered text (innerText; an input's value is not part of it). */
        text: string;
        /** data-staged / data-proposal are hooks on the drawn mark node, not transported data. */
        staged: boolean;
        proposal: boolean;
      } | null>(`(() => {
        const td = ${cellOf(row, column)};
        if (!td) return null;
        const input = td.querySelector("input");
        return {
          value: input ? input.value : td.innerText.trim(),
          text: td.innerText.trim(),
          staged: td.querySelector("[data-staged]") != null,
          proposal: td.querySelector("[data-proposal]") != null,
        };
      })()`),
    /**
     * The proposals band's row for (row, param), as drawn: its whole text, and the text of every
     * part rendered struck through (computed style, what the eye sees). Null when no row is drawn.
     */
    bandRow: (row: string[], param: string) =>
      read<{ text: string; struck: string[] } | null>(`(() => {
        const want = [...${JSON.stringify(row)}, ${JSON.stringify(param)}];
        const band = document.querySelector('section[aria-label="proposals"]');
        const el = band && [...band.children].find((r) => r.getClientRects().length && want.every((w) => (r.firstElementChild?.innerText ?? "").toLowerCase().includes(w.toLowerCase())));
        if (!el) return null;
        const struck = [...el.querySelectorAll("*")]
          .filter((e) => e.childElementCount === 0 && getComputedStyle(e).textDecorationLine.includes("line-through"))
          .map((e) => e.innerText.trim());
        return { text: el.innerText, struck };
      })()`),
    /** Click the element matching a CSS selector (for controls with no text, e.g. a cell). */
    async clickAt(selector: string) {
      await click(selector, selector);
    },
    /** Type into whatever has focus, one trusted key event per character. */
    async type(text: string) {
      for (const ch of text) await g.press(ch);
    },
    async press(key: string, modifiers = 0) {
      await g.press(key, { modifiers });
    },
    /** Evidence: DOM dump + screenshot into the run directory. */
    async dump(dir: string, name: string) {
      mkdirSync(dir, { recursive: true });
      const captures = await Promise.allSettled([
        read<string>("document.documentElement.outerHTML").then((html) =>
          writeFileSync(join(dir, `${name}.html`), html),
        ),
        page.text().then((text) => writeFileSync(join(dir, `${name}.txt`), text)),
        send("Page.captureScreenshot", { format: "png" }).then((shot) =>
          writeFileSync(join(dir, `${name}.png`), Buffer.from(shot.data, "base64")),
        ),
      ]);
      const failed = captures.filter((capture) => capture.status === "rejected");
      if (failed.length)
        throw new AggregateError(
          failed.map((capture) => capture.reason),
          "Partial CDP evidence capture",
        );
    },
  };
  return page;
}

const NAVIGATE_MS = 120_000;

/**
 * Budget for a Revit matrix to render its rows. project-a /families with 3 Price LBP15A families
 * (89 types) drew rows ~69 s after open (exec-proof matrix-timing.json, b9c32d7); ~2x headroom.
 */
const MATRIX_MS = 150_000;

/** How many body rows the grid under header `column` renders (0 while the Work still loads). */
const matrixRows = (column: string) => `(() => {
  const th = [...document.querySelectorAll("thead th")].find((th) => th.getClientRects().length && th.innerText.trim().split(/\\s*\\n/)[0].toLowerCase() === ${JSON.stringify(column.toLowerCase())});
  return th?.closest("table")?.querySelectorAll("tbody tr").length ?? 0;
})()`;

/** The grid's cell editor, as master-table-state CELL_EDITOR; a read-only cell renders none. */
const EDITOR = 'input:not([disabled]):not([aria-hidden="true"]),textarea:not([disabled])';

/** A Situation verb by its word, whatever count badge it carries ("plan", "plan 1", "re-plan"). */
export const PLAN = /^(re-)?plan\s*\d*$/;
export const SITUATION = 'section[aria-label="Situation"]';

export const CTRL = 2;

/**
 * The <td> at (row, column): under the header titled `column`, in the row holding every `row` word.
 * innerText is CSS-transformed (headers render uppercase), so both compare case-insensitively.
 */
const cellOf = (row: string[], column: string) => `(() => {
  const th = [...document.querySelectorAll("thead th")].find((th) => th.getClientRects().length && th.innerText.trim().split(/\\s*\\n/)[0].toLowerCase() === ${JSON.stringify(column.toLowerCase())});
  const grid = th?.closest("table");
  if (!grid) return null;
  const tr = [...grid.querySelectorAll("tbody tr")].find((tr) => ${JSON.stringify(row)}.every((w) => [...tr.children].some((td) => td.innerText.trim().toLowerCase() === w.toLowerCase())));
  if (!tr) return null;
  const h = th.getBoundingClientRect(), x = h.left + h.width / 2;
  return [...tr.children].find((td) => { const r = td.getBoundingClientRect(); return r.left <= x && x <= r.right; }) ?? null;
})()`;

/**
 * Run one journey with E2E_LABEL=green|red and its entrypoint. Writes steps, the failing
 * assertion (if any), and DOM dumps under `.artifacts/proof/interaction/<id>-<tip7>/<label>/`.
 */
export async function journey(
  id: string,
  body: (page: Page, step: (s: string) => void, dir: string) => Promise<void>,
) {
  // The product tip under test: the last commit that touched anything but this lane.
  const tip = execSync(`git log -1 --format=%h --abbrev=7 -- ":/" ":!${import.meta.dirname}"`, {
    encoding: "utf8",
  }).trim();
  const root = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
  const label = process.env.E2E_LABEL ?? "green";
  const dir = join(root, ".artifacts", "proof", "interaction", `${id}-${tip}`, label);
  mkdirSync(dir, { recursive: true });
  const log: string[] = [`${id} ${label} tip=${tip} web=${WEB} at ${new Date().toISOString()}`];
  const step = (s: string) => (log.push(`- ${s}`), console.log(s));
  const page = await connect();
  let failed: unknown;
  try {
    await body(page, step, dir);
    log.push("RESULT: PASS");
  } catch (error) {
    failed = error;
    const message = error instanceof Error ? error.message : String(error);
    // A missing precondition (no slot, no seed, wrong chips) is BLOCKED, never a product FAIL.
    log.push(
      `RESULT: ${/^(PRECONDITION|BLOCKED):/.test(message) ? "BLOCKED" : "FAIL"} — ${message}`,
    );
  }
  await page.dump(dir, "final").catch(() => {});
  await page.close();
  writeFileSync(join(dir, "run.log"), log.join("\n") + "\n");
  console.log(log.at(-1));
  process.exitCode = failed ? 1 : 0;
}

export const WEB = process.env.E2E_WEB ?? "http://127.0.0.1:5174";

/** Assert on rendered DOM text; failures are the evidence line RUN.md records. */
export function expectText(actual: string, want: string | RegExp, label: string, present = true) {
  const has = typeof want === "string" ? actual.includes(want) : want.test(actual);
  if (has !== present)
    throw new Error(`ASSERT ${label}: expected ${present ? "" : "no "}${want} in rendered text`);
}

/**
 * Revit journeys name their data by env, set by whoever holds the slot:
 * E2E_TARGET (document Address), E2E_ROWS (JSON [[family, type], …]), E2E_PARAM, E2E_VALUE.
 */
export const revit = {
  target: process.env.E2E_TARGET ?? "",
  rows: JSON.parse(process.env.E2E_ROWS ?? "[]") as string[][],
  param: process.env.E2E_PARAM ?? "",
  value: process.env.E2E_VALUE ?? "",
  url: (path: string) => {
    const url = new URL(path, WEB);
    if (process.env.E2E_TARGET) url.searchParams.set("target", process.env.E2E_TARGET);
    return url.href;
  },
};

/**
 * The shown document chip of a Place bound to a live Revit document. The sentence document word
 * (apps/web/src/frame/line-slots.tsx) puts the binding key here while the
 * Place's target is a document a connected Revit lists as open; unbound, it is absent.
 */
export const BOUND = "[data-bound-document] [data-list-trigger]";
/** Unit ESP cell address emitted by the sheet pane for its ESP binding. */
export const DOCUMENT_CHOOSER = '[data-list-trigger][aria-label="Choose a document"]';
const CHOOSE = "Choose a document";

/**
 * Waits for the route to bind a live Revit document (BOUND). The first paint is unbound even when
 * Revit is connected, so only a bounded wait without a bound state is a PRECONDITION (no slot).
 */
export async function requireRevit(page: Page, ms = 60_000) {
  const bound = async () => (await page.count(BOUND)) > 0;
  // A new thread may drop the URL's ?target: bind it through the document chooser instead.
  if (!(await page.until(bound, "the URL target", 5_000).catch(() => false)))
    if (await page.has(CHOOSE)) await bindTarget(page);
  await page.until(bound, "the route to bind a Revit session", ms).catch(() => {
    throw new Error(
      `PRECONDITION: no Revit bridge after ${ms / 1000}s; this journey runs in the joint-hold slot`,
    );
  });
}

/**
 * Bind the document through the shell's chooser as a person does: "Choose a document" → the option
 * titled E2E_DOC, in session E2E_SESSION when set (an option reads `title`, then its session).
 * E2E_DOC unset is a PRECONDITION.
 */
async function bindTarget(page: Page) {
  const doc = process.env.E2E_DOC;
  if (!doc) throw new Error("PRECONDITION: no document bound and E2E_DOC (its title) is unset");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const session = process.env.E2E_SESSION;
  await page.click(CHOOSE);
  await page.click(new RegExp(`^${esc(doc)}${session ? `\\s+${esc(session)}$` : "(\\s|$)"}`));
}

export const PEA_PICKER = 'button[aria-label="Choose model"]';
const PEA_MENU = '[data-list-popup][aria-label="Choose model"]';
export const peaChoice = () => ({
  provider: process.env.E2E_PROVIDER ?? "Codex",
  model: process.env.E2E_MODEL ?? "5.6 Terra",
  trait: process.env.E2E_TRAIT ?? "Low",
});
type PeaChoice = ReturnType<typeof peaChoice>;
type PeaPage = Pick<Page, "count" | "clickAt" | "click" | "until" | "read">;
const exactChoice = (word: string) =>
  new RegExp(`^${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
async function openPea(page: PeaPage) {
  await page.until(async () => (await page.count(PEA_PICKER)) > 0, "the model picker", 30_000);
  await page.clickAt(PEA_PICKER);
}
/** Read the ladder's selected crumbs, rather than the icon-only trigger. No Access rung exists. */
export async function requirePea(page: PeaPage, choice: PeaChoice = peaChoice()) {
  await openPea(page);
  try {
    await page.until(
      async () => {
        const words = await page.read<string[]>(
          `[...document.querySelectorAll('${PEA_MENU} [data-list] > div:first-child button')].map(e => e.textContent.trim().toLowerCase())`,
        );
        return [choice.provider, choice.model, choice.trait].every(
          (word, i) => words[i] === word.toLowerCase(),
        );
      },
      `Pea = ${choice.provider} / ${choice.model} / ${choice.trait}`,
      10_000,
    );
  } finally {
    await page.clickAt(PEA_PICKER);
  }
}
/** Select provider, model, then the first trait through the single ladder's real controls. */
export async function setPea(page: PeaPage, choice: PeaChoice = peaChoice()) {
  await openPea(page);
  await page.clickAt(`${PEA_MENU} [data-list] > div:first-child > span:first-child > button`);
  // Provider options append readiness (or the default's resolved provider) to their name.
  await page.click(
    new RegExp(`^${choice.provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`, "i"),
    `${PEA_MENU} [role="listbox"]`,
  );
  await page.click(exactChoice(choice.model), `${PEA_MENU} [role="listbox"]`);
  await page.click(exactChoice(choice.trait), `${PEA_MENU} [role="listbox"]`);
}

/** T3's composer editor, inside Pe's embed frame (composer-turn.ts names the frame's hooks). */
const T3_FRAME = "document.querySelector('[data-t3-embed] iframe')?.contentDocument";
const T3_EDITOR = `${T3_FRAME}?.querySelector('form[data-chat-composer-form] [data-testid="composer-editor"]')`;
/**
 * A provider's credit, quota or auth refusal: the lane is BLOCKED, not the product. Matches the
 * phrases providers actually send ("insufficient_quota", "exceeded your current quota", "credit
 * balance is too low", "rate limit", "Not logged in to Anthropic", "invalid api key", a model
 * "not supported" for the account). The bare word "model" is NOT one: product failures name it.
 */
const CREDIT =
  /insufficient_quota|exceeded your (?:current )?quota|quota exceeded|credit balance|out of credits|billing|rate.?limit|too many requests|not logged in|unauthori[sz]ed|invalid (?:api|x-api) key|authentication (?:failed|error)|(?:model|account|plan)\b[^.\n]{0,60}\bnot supported|not supported (?:for|by|with|on) (?:this|your|the) (?:account|plan|model)/i;

/**
 * Send one Chat message as a person does, and wait for the turn to settle. Send is refused
 * while a turn runs (intended), so wait for it, then cancel through the real control. A failed
 * turn whose status is a credit, quota or auth refusal (CREDIT) is BLOCKED with that exact message,
 * not a product fail.
 */
export async function sendChat(page: Page, text: string, ms = 300_000) {
  const observed = () =>
    page.read<ReturnType<typeof composerTurn>>(`(${composerTurn.toString()})()`);
  const working = async () => (await observed()).state === "working";
  if (await working()) {
    await page
      .until(async () => !(await working()), "the running turn to settle", 60_000)
      .catch(async () => {
        await page.read(
          `${T3_FRAME}?.querySelector('form[data-chat-composer-form] button[aria-label="Stop generation"]')?.click()`,
        );
        await page.until(async () => !(await working()), "cancel to settle", 30_000);
      });
  }
  // T3's editor sits in the frame: focus it there, then type trusted keys into what has focus.
  await page.until(() => page.read<boolean>(`!!${T3_EDITOR}`), "T3's composer", 30_000);
  await page.read(`${T3_EDITOR}.focus()`);
  await page.type(text);
  const staged = await page.read<string>(`${T3_EDITOR}?.innerText.trim() ?? ""`);
  if (staged !== text)
    throw new Error(`ASSERT the composer takes the message: staged ${JSON.stringify(staged)}`);
  await page.press("Enter");
  await page.until(
    () =>
      page.read<boolean>(`(${T3_FRAME}?.body.innerText ?? "").includes(${JSON.stringify(text)})`),
    `the sent message "${text}"`,
    30_000,
  );
  const end = await page.until(
    async () => {
      const turn = await observed();
      return turn.state === "settled" || turn.state === "failed" ? turn : null;
    },
    "the turn to settle",
    ms,
  );
  if (end.state === "failed") {
    const detail = end.detail;
    throw new Error(
      CREDIT.test(detail)
        ? `BLOCKED: ${detail}`
        : `ASSERT the turn completes: ${detail || "the composer refused the turn"}`,
    );
  }
}
