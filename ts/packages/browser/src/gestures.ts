// Trusted gestures: locate a control on every call (by @eN snapshot ref, accessible role/name, or
// CSS selector), refuse what a person could not press, then dispatch real Input and read back.
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import type { CdpClient } from "./cdp.ts";
import { isSnapshotRef, resolveRefObjectId } from "./snapshot.ts";

/** A control by `@eN` snapshot ref, accessible role/name (optionally inside `within`), or CSS selector. */
export type GestureTarget = string | { role?: string; name: string | RegExp; within?: string };
export interface GestureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export type BlockedReason = "disabled" | "covered" | "absent" | "offscreen" | "focus";
export type GestureResult =
  | { outcome: "done"; rect: GestureRect | null; url: string; file?: string }
  | { outcome: "blocked"; reason: BlockedReason; hit?: string; url: string }
  | { outcome: "mismatch"; wanted: string; got: string; url: string };
export interface GestureOptions {
  /** Append one JSON line per gesture to this file. */
  trace?: string;
  /** With `trace`, also write a viewport PNG beside it after each gesture. */
  shots?: boolean;
}
/** BrowserPage and CdpClient both satisfy this. */
export type GesturePage = Pick<CdpClient, "send" | "evaluate">;

interface Wire {
  css: string | null;
  role: string | null;
  text: string | null;
  source: string | null;
  flags: string;
  within: string | null;
}
type Mode = "press" | "hover" | "locate" | "focus" | "value";
type Point = { x: number; y: number };
interface Probe {
  url: string;
  reason: BlockedReason | null;
  hit: string | null;
  rect: GestureRect | null;
  value: string | null;
  point?: Point;
}

/** Shared DOM probe for any resolved HTMLElement (runs in Chrome via Runtime.callFunctionOn). */
async function probeResolvedElement(this: Element | null, mode: Mode): Promise<Probe> {
  const url = location.href;
  const out = (
    reason: BlockedReason | null,
    rect: GestureRect | null = null,
    hit: string | null = null,
    value: string | null = null,
  ): Probe => ({ url, reason, hit, rect, value });
  const shown = (e: Element) =>
    !e.closest("[inert]") &&
    e.getClientRects().length > 0 &&
    e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const deepActive = (): Element | null => {
    let cur: Element | null = document.activeElement;
    while (cur?.shadowRoot?.activeElement) cur = cur.shadowRoot.activeElement;
    return cur;
  };
  const deepHit = ({ x, y }: Point): Element | null => {
    let cur: Element | null = document.elementFromPoint(x, y);
    while (cur?.shadowRoot) {
      const inner = cur.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === cur) break;
      cur = inner;
    }
    return cur;
  };
  const el = this instanceof HTMLElement ? this : null;
  if (!el || !el.isConnected || !shown(el)) return out("absent");
  const field = el.matches("input, textarea, select")
    ? (el as HTMLInputElement)
    : el.querySelector<HTMLInputElement>("input, textarea, select");
  const read = () => (field ? field.value : el.innerText);
  if (mode === "value") return out(null, null, null, read());
  if (mode === "focus") {
    const active = deepActive();
    if (!active || !(active === el || el.contains(active)))
      return out("focus", null, active ? active.tagName.toLowerCase() : null);
    if (field && "setSelectionRange" in field && typeof field.value === "string")
      try {
        field.setSelectionRange(field.value.length, field.value.length);
      } catch {
        // Input types like email/number refuse selection; caret is already at the end.
      }
    return out(null, null, null, read());
  }
  const box = (r: DOMRect) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
  if (mode === "locate") return out(null, box(el.getBoundingClientRect()));
  if (mode === "press" && (el.matches(":disabled") || el.closest('[aria-disabled="true"]')))
    return out("disabled", box(el.getBoundingClientRect()));
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  let r = el.getBoundingClientRect();
  if (document.visibilityState === "visible") {
    for (let frame = 0; frame < 20; frame++) {
      await new Promise((done) => {
        const timer = setTimeout(done, 50);
        requestAnimationFrame(() => {
          clearTimeout(timer);
          done(undefined);
        });
      });
      const next = el.getBoundingClientRect();
      const still = (["x", "y", "width", "height"] as const).every(
        (k) => Math.abs(next[k] - r[k]) < 0.5,
      );
      r = next;
      if (still) break;
    }
  }
  if (!el.isConnected || !shown(el)) return out("absent");
  const center = (rect: DOMRect): Point => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
  const point = center(r);
  const reaches = (node: Element | null) => node !== null && (node === el || el.contains(node));
  const top = deepHit(point);
  if (reaches(top)) return { ...out(null, box(r)), point };
  for (const fragment of el.getClientRects()) {
    const candidate = center(fragment);
    if (reaches(deepHit(candidate))) return { ...out(null, box(r)), point: candidate };
  }
  if (!top) return out("offscreen", box(r));
  const id = top.id ? `#${top.id}` : "";
  const label = (top.getAttribute("aria-label") ?? (top as HTMLElement).innerText ?? "")
    .trim()
    .slice(0, 80);
  return out("covered", box(r), `${top.tagName.toLowerCase()}${id}${label ? ` "${label}"` : ""}`);
}

/** Locate a CSS or role+name target element in the top document (runs in Chrome). */
function locateTargetElement(spec: Wire): HTMLElement | null {
  const shown = (e: Element) =>
    !e.closest("[inert]") &&
    e.getClientRects().length > 0 &&
    e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const root = spec.within
    ? ([...document.querySelectorAll(spec.within)].find(shown) ?? null)
    : document;
  if (!root) return null;
  const implicit = (e: Element) => {
    const tag = e.tagName;
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "A") return e.hasAttribute("href") ? "link" : "";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return "combobox";
    if (tag !== "INPUT") return "";
    const type = (e as HTMLInputElement).type;
    if (["button", "submit", "reset", "image"].includes(type)) return "button";
    return ["checkbox", "radio"].includes(type) ? type : type === "range" ? "slider" : "textbox";
  };
  const names = (e: HTMLElement) =>
    [
      e.getAttribute("aria-label"),
      e.innerText,
      e.getAttribute("placeholder"),
      ...[...((e as HTMLInputElement).labels ?? [])].map((l) => l.innerText),
    ]
      .map((s) => (s ?? "").trim())
      .filter(Boolean);
  const re = spec.source === null ? null : new RegExp(spec.source, spec.flags);
  const named = (e: HTMLElement) => names(e).some((l) => (re ? re.test(l) : l === spec.text));
  const pool = spec.css
    ? [...root.querySelectorAll<HTMLElement>(spec.css)]
    : [
        ...root.querySelectorAll<HTMLElement>(
          spec.role
            ? "*"
            : 'button, a, summary, input:not([type="hidden"]), textarea, select, [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=tab], [role=option], [role=combobox], [role=checkbox], [role=radio], [role=switch], [role=textbox], [role=searchbox], [role=treeitem]',
        ),
      ].filter(
        (e) => (!spec.role || (e.getAttribute("role") || implicit(e)) === spec.role) && named(e),
      );
  return pool.find(shown) ?? null;
}

const wire = (target: GestureTarget): Wire =>
  typeof target === "string"
    ? { css: target, role: null, text: null, source: null, flags: "", within: null }
    : {
        css: null,
        role: target.role ?? null,
        text: typeof target.name === "string" ? target.name : null,
        source: target.name instanceof RegExp ? target.name.source : null,
        flags: target.name instanceof RegExp ? target.name.flags : "",
        within: target.within ?? null,
      };

export const describeTarget = (target: GestureTarget | null) =>
  target === null
    ? "(focus)"
    : typeof target === "string"
      ? target
      : `${target.role ?? "control"} ${target.name}${target.within ? ` in ${target.within}` : ""}`;

const NAMED: Record<string, [code: string, vk: number, text?: string]> = {
  Enter: ["Enter", 13, "\r"],
  Escape: ["Escape", 27],
  Delete: ["Delete", 46],
  Backspace: ["Backspace", 8],
  Tab: ["Tab", 9],
  Home: ["Home", 36],
  End: ["End", 35],
  PageUp: ["PageUp", 33],
  PageDown: ["PageDown", 34],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowUp: ["ArrowUp", 38],
  ArrowRight: ["ArrowRight", 39],
  ArrowDown: ["ArrowDown", 40],
  " ": ["Space", 32, " "],
};
const MODIFIERS: Record<string, number> = { Alt: 1, Ctrl: 2, Control: 2, Meta: 4, Shift: 8 };

export function gestures(page: GesturePage, opts: GestureOptions = {}) {
  let serial = 0;

  const runOnObjectId = async (objectId: string, mode: Mode): Promise<Probe> => {
    try {
      const response = await page.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: probeResolvedElement.toString(),
        arguments: [{ value: mode }],
        returnByValue: true,
        awaitPromise: true,
      });
      if (response.exceptionDetails) {
        return {
          url: await page.evaluate(() => location.href),
          reason: "absent",
          hit: null,
          rect: null,
          value: null,
        };
      }
      return response.result.value as Probe;
    } finally {
      await page.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  };

  const run = async (target: GestureTarget, mode: Mode): Promise<Probe> => {
    if (typeof target === "string" && isSnapshotRef(target)) {
      const objectId = await resolveRefObjectId(page, target);
      return runOnObjectId(objectId, mode);
    }
    const located = await page.send("Runtime.evaluate", {
      expression: `(${locateTargetElement.toString()})(${JSON.stringify(wire(target))})`,
      returnByValue: false,
    });
    const objectId = located.result.objectId;
    if (located.exceptionDetails || !objectId) {
      return {
        url: await page.evaluate(() => location.href),
        reason: "absent",
        hit: null,
        rect: null,
        value: null,
      };
    }
    return runOnObjectId(objectId, mode);
  };

  const blocked = (p: Probe): GestureResult => ({
    outcome: "blocked",
    reason: p.reason ?? "absent",
    ...(p.hit ? { hit: p.hit } : {}),
    url: p.url,
  });

  const mouse = async (type: "mouseMoved" | "mousePressed" | "mouseReleased", point: Point) => {
    await page.send(
      "Input.dispatchMouseEvent",
      type === "mouseMoved"
        ? { type, ...point }
        : { type, ...point, button: "left", clickCount: 1 },
    );
  };

  const capture = async (file: string, clip: GestureRect | null) => {
    const scroll = clip ? await page.evaluate(() => ({ x: scrollX, y: scrollY })) : null;
    const shot = await page.send("Page.captureScreenshot", {
      format: "png",
      ...(clip && scroll
        ? { clip: { ...clip, x: clip.x + scroll.x, y: clip.y + scroll.y, scale: 1 } }
        : {}),
    });
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.from(shot.data, "base64"));
  };

  const record = async (gesture: string, target: GestureTarget | null, result: GestureResult) => {
    if (!opts.trace) return result;
    const n = ++serial;
    const { dir, name } = parse(opts.trace);
    const shot = opts.shots
      ? join(dir, `${name}-${String(n).padStart(4, "0")}-${gesture}.png`)
      : undefined;
    if (shot) await capture(shot, null).catch(() => undefined);
    const rect = result.outcome === "done" ? result.rect : null;
    const line = {
      at: new Date().toISOString(),
      gesture,
      target: describeTarget(target),
      rect,
      ...result,
      ...(shot ? { shot } : {}),
    };
    await mkdir(dirname(opts.trace), { recursive: true });
    await appendFile(opts.trace, JSON.stringify(line) + "\n");
    return result;
  };

  const point = async (
    gesture: "click" | "hover",
    target: GestureTarget,
  ): Promise<GestureResult> => {
    const p = await run(target, gesture === "click" ? "press" : "hover");
    if (p.reason || !p.rect || !p.point) return blocked(p);
    await mouse("mouseMoved", p.point);
    if (gesture === "click") {
      await mouse("mousePressed", p.point);
      await mouse("mouseReleased", p.point);
    }
    return { outcome: "done", rect: p.rect, url: p.url };
  };

  const focus = async (target: GestureTarget): Promise<GestureResult | Probe> => {
    const clicked = await point("click", target);
    if (clicked.outcome !== "done") return clicked;
    const p = await run(target, "focus");
    return p.reason ? blocked(p) : { ...p, rect: clicked.rect };
  };

  const key = async (spec: string, modifiers = 0) => {
    const [, chord, keyName] = /^((?:(?:Alt|Ctrl|Control|Meta|Shift)\+)*)(.+)$/.exec(spec) ?? [];
    if (!keyName) throw new Error(`Unknown key ${spec}`);
    for (const part of chord.split("+").filter(Boolean)) modifiers |= MODIFIERS[part];
    const named = NAMED[keyName];
    if (!named && String.fromCodePoint(keyName.codePointAt(0)!) !== keyName)
      throw new Error(`Unknown key ${keyName}`);
    const upper = keyName.toUpperCase();
    const [code, vk, text] = named ?? [
      /^[A-Z]$/.test(upper) ? `Key${upper}` : /^\d$/.test(keyName) ? `Digit${keyName}` : "",
      /^[A-Z0-9]$/.test(upper) ? upper.charCodeAt(0) : 0,
      keyName,
    ];
    const base = { key: keyName, code, windowsVirtualKeyCode: vk, modifiers };
    const typed = text !== undefined && !(modifiers & 7) ? text : undefined;
    if (typed && !named) {
      await page.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        ...base,
        text: typed,
        unmodifiedText: typed,
      });
    } else {
      await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      if (typed) await page.send("Input.dispatchKeyEvent", { type: "char", ...base, text: typed });
    }
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };

  const url = () => page.evaluate(() => location.href);

  return {
    click: async (target: GestureTarget) => record("click", target, await point("click", target)),
    clickAt: async (selector: string) => record("click", selector, await point("click", selector)),
    hover: async (target: GestureTarget) => record("hover", target, await point("hover", target)),
    async type(target: GestureTarget, text: string): Promise<GestureResult> {
      const focused = await focus(target);
      if ("outcome" in focused) return record("type", target, focused);
      const before = focused.value ?? "";
      await page.send("Input.insertText", { text });
      const after = await run(target, "value");
      if (after.reason) return record("type", target, blocked(after));
      const wanted = before + text;
      const got = after.value ?? "";
      return record(
        "type",
        target,
        got === wanted
          ? { outcome: "done", rect: focused.rect, url: after.url }
          : { outcome: "mismatch", wanted, got, url: after.url },
      );
    },
    async press(
      keySpec: string,
      options: { target?: GestureTarget; modifiers?: number } = {},
    ): Promise<GestureResult> {
      const target = options.target ?? null;
      let rect: GestureRect | null = null;
      if (target !== null) {
        const focused = await focus(target);
        if ("outcome" in focused) return record("press", target, focused);
        rect = focused.rect;
      }
      await key(keySpec, options.modifiers);
      return record("press", target, { outcome: "done", rect, url: await url() });
    },
    async shot(file: string, target?: GestureTarget): Promise<GestureResult> {
      let rect: GestureRect | null = null;
      if (target !== undefined) {
        const p = await run(target, "hover");
        if (p.reason || !p.rect) return record("shot", target, blocked(p));
        rect = p.rect;
      }
      await capture(file, rect);
      return record("shot", target ?? null, { outcome: "done", rect, url: await url(), file });
    },
    async locate(target: GestureTarget): Promise<GestureRect | null> {
      return (await run(target, "locate")).rect;
    },
  };
}

export type Gestures = ReturnType<typeof gestures>;
