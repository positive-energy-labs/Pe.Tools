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

export type Page = Awaited<ReturnType<typeof connect>>;

async function connect(port = Number(process.env.CDP_PORT), targetId = process.env.CDP_TARGET) {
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
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
  } catch (error) {
    unsubscribe();
    await transport.close();
    throw error;
  }
  const g = gestures(transport, { trace: process.env.E2E_TRACE });
  const inputEvents: unknown[] = [];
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
    has: async (name: string | RegExp, within?: string) =>
      (await g.locate({ name, ...(within ? { within } : {}) })) !== null,
    gestures: g,
    url: () => read<string>("location.href"),
    async open(url: string) {
      const before = loadSerial;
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
    async click(name: string | RegExp, within?: string, completed?: () => Promise<boolean>) {
      await click({ name, ...(within ? { within } : {}) }, `control ${name}`, completed);
    },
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
      await click("[data-e2e-cell]", `cell ${row.join("/")} × ${column} editor`, undefined, () =>
        read(`(() => {
          for (const e of document.querySelectorAll("[data-e2e-cell]")) e.removeAttribute("data-e2e-cell");
          ${cellOf(row, column)}?.querySelector(${JSON.stringify(EDITOR)})?.setAttribute("data-e2e-cell", "");
        })()`),
      );
    },
    async setCell(row: string[], column: string, text: string) {
      await page.clickCell(row, column);
      await page.press("a", CTRL);
      await page.press("Delete");
      await page.type(text);
      await page.press("Enter");
    },
    readCell: (row: string[], column: string) =>
      read<{
        value: string;
        text: string;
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
    async clickAt(selector: string) {
      await click(selector, selector);
    },
    async type(text: string) {
      for (const ch of text) await g.press(ch);
    },
    async press(key: string, modifiers = 0) {
      await g.press(key, { modifiers });
    },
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

const MATRIX_MS = 150_000;

const matrixRows = (column: string) => `(() => {
  const th = [...document.querySelectorAll("thead th")].find((th) => th.getClientRects().length && th.innerText.trim().split(/\\s*\\n/)[0].toLowerCase() === ${JSON.stringify(column.toLowerCase())});
  return th?.closest("table")?.querySelectorAll("tbody tr").length ?? 0;
})()`;

const EDITOR = 'input:not([disabled]):not([aria-hidden="true"]),textarea:not([disabled])';

const CTRL = 2;

const cellOf = (row: string[], column: string) => `(() => {
  const th = [...document.querySelectorAll("thead th")].find((th) => th.getClientRects().length && th.innerText.trim().split(/\\s*\\n/)[0].toLowerCase() === ${JSON.stringify(column.toLowerCase())});
  const grid = th?.closest("table");
  if (!grid) return null;
  const tr = [...grid.querySelectorAll("tbody tr")].find((tr) => ${JSON.stringify(row)}.every((w) => [...tr.children].some((td) => td.innerText.trim().toLowerCase() === w.toLowerCase())));
  if (!tr) return null;
  const h = th.getBoundingClientRect(), x = h.left + h.width / 2;
  return [...tr.children].find((td) => { const r = td.getBoundingClientRect(); return r.left <= x && x <= r.right; }) ?? null;
})()`;

export async function journey(
  id: string,
  body: (page: Page, step: (s: string) => void, dir: string) => Promise<void>,
) {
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

export function expectText(actual: string, want: string | RegExp, label: string, present = true) {
  const has = typeof want === "string" ? actual.includes(want) : want.test(actual);
  if (has !== present)
    throw new Error(`ASSERT ${label}: expected ${present ? "" : "no "}${want} in rendered text`);
}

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

export const BOUND = "[data-bound-document] [data-list-trigger]";
export const DOCUMENT_CHOOSER = '[data-list-trigger][aria-label="Choose a document"]';
const CHOOSE = "Choose a document";

export async function requireRevit(page: Page, ms = 60_000) {
  const bound = async () => (await page.count(BOUND)) > 0;
  if (!(await page.until(bound, "the URL target", 5_000).catch(() => false)))
    if (await page.has(CHOOSE)) await bindTarget(page);
  await page.until(bound, "the route to bind a Revit session", ms).catch(() => {
    throw new Error(
      `PRECONDITION: no Revit bridge after ${ms / 1000}s; this journey runs in the joint-hold slot`,
    );
  });
}

async function bindTarget(page: Page) {
  const doc = process.env.E2E_DOC;
  if (!doc) throw new Error("PRECONDITION: no document bound and E2E_DOC (its title) is unset");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const session = process.env.E2E_SESSION;
  await page.click(CHOOSE);
  await page.click(new RegExp(`^${esc(doc)}${session ? `\\s+${esc(session)}$` : "(\\s|$)"}`));
}

const T3_FRAME = "document.querySelector('[data-t3-embed] iframe')?.contentDocument";
const T3_EDITOR = `${T3_FRAME}?.querySelector('form[data-chat-composer-form] [data-testid="composer-editor"]')`;
const CREDIT =
  /insufficient_quota|exceeded your (?:current )?quota|quota exceeded|credit balance|out of credits|billing|rate.?limit|too many requests|not logged in|unauthori[sz]ed|invalid (?:api|x-api) key|authentication (?:failed|error)|(?:model|account|plan)\b[^.\n]{0,60}\bnot supported|not supported (?:for|by|with|on) (?:this|your|the) (?:account|plan|model)/i;

function composerTurn(): { state: "absent" | "working" | "settled" | "failed"; detail: string } {
  const doc = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe")?.contentDocument;
  const form = doc?.querySelector<HTMLFormElement>("form[data-chat-composer-form]");
  if (!doc || !form) return { state: "absent", detail: "" };
  if (form.querySelector('button[aria-label="Stop generation"], button[aria-label="Stopping"]'))
    return { state: "working", detail: "" };
  const alert = doc.querySelector('[role="alert"]');
  if (alert?.textContent?.trim()) return { state: "failed", detail: alert.textContent.trim() };
  return { state: form.querySelector('button[type="submit"]') ? "settled" : "absent", detail: "" };
}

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
  await page
    .until(() => page.read<boolean>(`!!${T3_EDITOR}`), "T3's composer", 30_000)
    .catch(() => {
      throw new Error("PRECONDITION: the embedded T3 composer did not mount");
    });
  await page.read(`${T3_EDITOR}.focus()`);
  await page.type(text);
  const staged = await page.read<string>(`${T3_EDITOR}?.innerText.trim() ?? ""`);
  if (staged !== text)
    throw new Error(`ASSERT the composer takes the message: staged ${JSON.stringify(staged)}`);
  await page
    .until(
      () =>
        page.read<boolean>(
          `!!${T3_FRAME}?.querySelector('form[data-chat-composer-form] button[type="submit"]:not(:disabled):not([aria-disabled="true"])')`,
        ),
      "T3's Send control to be available",
      10_000,
    )
    .catch(() => {
      throw new Error(
        "PRECONDITION: T3 did not enable Send; check the default provider in the disposable workspace",
      );
    });
  await page.press("Enter");
  let sawWorking = false;
  let sawPrompt = false;
  const end = await page.until(
    async () => {
      const turn = await observed();
      sawWorking ||= turn.state === "working";
      sawPrompt ||= await page.read<boolean>(
        `(${T3_FRAME}?.body.innerText ?? "").includes(${JSON.stringify(text)})`,
      );
      return turn.state === "failed" || (sawPrompt && sawWorking && turn.state === "settled")
        ? turn
        : null;
    },
    "the sent turn to start and settle",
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
