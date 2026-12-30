import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import type { CdpClient } from "./cdp.ts";
import { BrowserError } from "./errors.ts";
import { MISPLACED_NEXT } from "./guide.ts";
import { isSnapshotRef, resolveRefObjectId } from "./snapshot.ts";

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
  | { outcome: "mismatch"; had: number; typed: number; has: number; url: string }
  | { outcome: "misplaced"; wanted: string; hit: string; next: string; url: string };
export interface UploadResult {
  files: string[];
  count: number;
  url: string;
}
export interface GestureOptions {
  trace?: string;
  shots?: boolean;
}
export type GesturePage = Pick<CdpClient, "send" | "evaluate">;

interface Wire {
  css: string | null;
  role: string | null;
  text: string | null;
  source: string | null;
  flags: string;
  within: string | null;
  hidden?: boolean;
}
type Mode = "press" | "arm" | "hover" | "locate" | "focus" | "select" | "value";
type Point = { x: number; y: number };
interface Probe {
  url: string;
  reason: BlockedReason | null;
  hit: string | null;
  rect: GestureRect | null;
  value: string | null;
  point?: Point;
  objectId?: string;
}
type Landed = { hit: string; stopped: boolean } | null;
type Guard = { judged: Promise<Landed>; end(): Promise<Landed>; off(): void };
type Armed = Window & { pePress?: Guard };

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
  const read = () => (field ? field.value : el.innerText.replace(/\n$/, ""));
  if (mode === "value") return out(null, null, null, read());
  if (mode === "focus" || mode === "select") {
    const active = deepActive();
    if (!active || !(active === el || el.contains(active)))
      return out("focus", null, active ? active.tagName.toLowerCase() : null);
    if (mode === "select") document.execCommand("selectAll");
    else if (field && "setSelectionRange" in field && typeof field.value === "string")
      try {
        field.setSelectionRange(field.value.length, field.value.length);
      } catch {}
    return out(null, null, null, read());
  }
  const box = (r: DOMRect) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
  if (mode === "locate") return out(null, box(el.getBoundingClientRect()));
  if (mode !== "hover" && (el.matches(":disabled") || el.closest('[aria-disabled="true"]')))
    return out("disabled", box(el.getBoundingClientRect()));
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  let r = el.getBoundingClientRect();
  if (document.visibilityState === "visible") {
    const turns = performance.getEntriesByType("visibility-state");
    let moved = performance.now();
    const woke = turns.length > 49 || (turns.length > 1 && moved - turns.at(-1)!.startTime < 250);
    const quiet = woke && mode === "arm" ? 250 : 0;
    for (let frame = 0; frame < (quiet ? 90 : 20); frame++) {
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
      if (!still) moved = performance.now();
      else if (performance.now() - moved >= quiet) break;
    }
  }
  if (!el.isConnected || !shown(el)) return out("absent");
  const center = (rect: DOMRect): Point => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
  const point = center(r);
  const own = [el, ...((el as HTMLInputElement).labels ?? [])];
  const reaches = (node: Node | null): boolean =>
    !!node &&
    (own.some((e) => e.contains(node)) || reaches((node.getRootNode() as ShadowRoot).host ?? null));
  const describe = (hit: Element) => {
    const label = (hit.ariaLabel ?? (hit as HTMLElement).innerText ?? "").trim().slice(0, 80);
    return `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${label ? ` "${label}"` : ""}`;
  };
  const armed = (at: Point): Probe => {
    if (mode !== "arm") return { ...out(null, box(r)), point: at };
    const types = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"] as const;
    const expires = performance.now() + 2000;
    let judge!: (landed: Landed) => void;
    const judged = new Promise<Landed>((done) => (judge = done));
    let stopping = false;
    const off = () => {
      judge(null);
      types.forEach((type) => removeEventListener(type, guard, true));
      delete (window as Armed).pePress;
    };
    const guard = (event: MouseEvent) => {
      if (performance.now() > expires) return off();
      if (!event.isTrusted || Math.hypot(event.clientX - at.x, event.clientY - at.y) > 1.5) return;
      const node = event.composedPath()[0] as Element;
      if (!(stopping ||= !reaches(node))) return off();
      judge({ hit: describe(node), stopped: true });
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    (window as Armed).pePress?.off();
    types.forEach((type) => addEventListener(type, guard, true));
    const end = () => {
      const under = deepHit(at);
      const intoFrame = under?.matches("iframe, frame, object, embed") && !reaches(under);
      if (intoFrame) judge({ hit: describe(under!), stopped: false });
      if (!stopping) off();
      return judged;
    };
    (window as Armed).pePress = { judged, end, off };
    return { ...out(null, box(r)), point: at };
  };
  const top = deepHit(point);
  if (reaches(top)) return armed(point);
  for (const fragment of el.getClientRects()) {
    const candidate = center(fragment);
    if (reaches(deepHit(candidate))) return armed(candidate);
  }
  if (!top) return out("offscreen", box(r));
  return out("covered", box(r), describe(top));
}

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
  return pool.find(shown) ?? (spec.hidden ? pool[0] : null) ?? null;
}

function fileInputOf(this: HTMLElement): HTMLInputElement | null {
  const isFile = (e: Element | null | undefined) => e?.matches('input[type="file"]');
  const labelled = (this as HTMLLabelElement).control;
  if (isFile(this)) return this as HTMLInputElement;
  return isFile(labelled)
    ? (labelled as HTMLInputElement)
    : this.querySelector<HTMLInputElement>('input[type="file"]');
}

type Choosing = HTMLSelectElement & { peChosen?: string };
function stepsToOption(this: Element, value: string): number | null {
  if (!(this instanceof HTMLSelectElement) || this.multiple) return null;
  const list = this as Choosing;
  const open = [...list.options].filter(
    (option) => !option.disabled && !option.closest("optgroup")?.disabled,
  );
  const wanted = open.find((option) => option.value === value);
  if (!wanted) return null;
  const [from, to] = [list.selectedIndex, wanted.index];
  list.peChosen = from === to ? value : undefined;
  const note = () => (list.peChosen = list.value);
  list.addEventListener("change", note, { capture: true, once: true });
  return to > from
    ? open.filter(({ index }) => index > from && index <= to).length
    : -open.filter(({ index }) => index < from && index >= to).length;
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
    let held = false;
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
      const probe = response.result.value as Probe;
      held = mode === "press" && !probe.reason;
      return held ? { ...probe, objectId } : probe;
    } finally {
      if (!held) await page.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  };

  const resolveObjectId = async (target: GestureTarget, hidden = false) => {
    if (typeof target === "string" && isSnapshotRef(target))
      return resolveRefObjectId(page, target);
    const spec: Wire = { ...wire(target), hidden };
    const located = await page.send("Runtime.evaluate", {
      expression: `(${locateTargetElement.toString()})(${JSON.stringify(spec)})`,
      returnByValue: false,
    });
    return located.exceptionDetails ? undefined : located.result.objectId;
  };

  const run = async (target: GestureTarget, mode: Mode): Promise<Probe> => {
    const objectId = await resolveObjectId(target);
    if (!objectId) {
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
    let p = await run(target, gesture === "click" ? "press" : "hover");
    if (p.reason || !p.rect || !p.point) return blocked(p);
    await mouse("mouseMoved", p.point);
    if (gesture === "hover") return { outcome: "done", rect: p.rect, url: p.url };
    p = await runOnObjectId(p.objectId!, "arm");
    if (p.reason === "absent") p = await run(target, "arm");
    if (p.reason || !p.rect || !p.point) return blocked(p);
    const nothing = () => null;
    const judged = page.evaluate(() => (window as Armed).pePress!.judged).catch(nothing);
    const pressing = mouse("mousePressed", p.point);
    await pressing.catch(nothing);
    const ended = page.evaluate(() => (window as Armed).pePress?.end() ?? null).catch(nothing);
    await pressing;
    await mouse("mouseReleased", p.point).catch((error) => {
      if (!(error instanceof BrowserError && error.code === "TargetDetached")) throw error;
    });
    const heldByDialog = new Promise<null>((done) => setTimeout(done, 250, null).unref());
    const landed = await Promise.race([judged, ended, heldByDialog]);
    if (landed?.stopped) await page.evaluate(() => (window as Armed).pePress?.off() ?? null);
    if (landed?.stopped) return blocked({ ...p, reason: "covered", hit: landed.hit });
    if (landed) {
      const wanted = describeTarget(target);
      return { outcome: "misplaced", wanted, hit: landed.hit, next: MISPLACED_NEXT, url: p.url };
    }
    return { outcome: "done", rect: p.rect, url: p.url };
  };
  const focus = async (
    target: GestureTarget,
    mode: "focus" | "select" = "focus",
  ): Promise<GestureResult | Probe> => {
    const clicked = await point("click", target);
    if (clicked.outcome !== "done") return clicked;
    const p = await run(target, mode);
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
    async type(
      target: GestureTarget,
      text: string,
      { replace = false }: { replace?: boolean } = {},
    ): Promise<GestureResult> {
      const focused = await focus(target, replace ? "select" : "focus");
      if ("outcome" in focused) return record("type", target, focused);
      const before = focused.value ?? "";
      if (text) await page.send("Input.insertText", { text });
      else if (replace) await key("Delete");
      const after = await run(target, "value");
      if (after.reason) return record("type", target, blocked(after));
      const got = after.value ?? "";
      return record(
        "type",
        target,
        got === (replace ? text : before + text)
          ? { outcome: "done", rect: focused.rect, url: after.url }
          : {
              outcome: "mismatch",
              had: before.length,
              typed: text.length,
              has: got.length,
              url: after.url,
            },
      );
    },
    async choose(target: GestureTarget, value: string): Promise<GestureResult> {
      const objectId = await resolveObjectId(target);
      const found =
        objectId &&
        (await page.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: stepsToOption.toString(),
          arguments: [{ value }],
          returnByValue: true,
        }));
      const steps = found ? (found.result.value as number | null) : null;
      if (steps === null)
        return record("choose", target, { outcome: "blocked", reason: "absent", url: await url() });
      const opened = await point("click", target);
      if (opened.outcome !== "done") return record("choose", target, opened);
      for (let left = Math.abs(steps); left > 0; left--)
        await key(steps < 0 ? "ArrowUp" : "ArrowDown");
      await key("Enter");
      const read = await page.send("Runtime.callFunctionOn", {
        objectId: objectId!,
        functionDeclaration: "function () { return this.peChosen; }",
        returnByValue: true,
      });
      const hit = read.result.value as string | undefined;
      if (hit === value) return record("choose", target, opened);
      return record("choose", target, {
        outcome: "misplaced",
        wanted: `${value} in ${describeTarget(target)}`,
        hit: hit ?? "nothing",
        next: "Look at the page before choosing again; its list may have changed while it was open.",
        url: opened.url,
      });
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
    async upload(target: GestureTarget, files: string[]): Promise<UploadResult> {
      const near = await resolveObjectId(target, true);
      const found = near
        ? await page.send("Runtime.callFunctionOn", {
            objectId: near,
            functionDeclaration: fileInputOf.toString(),
          })
        : undefined;
      const objectId = found?.result.objectId;
      if (!objectId)
        throw new BrowserError(
          "NotFileInput",
          `${describeTarget(target)} is not a file input and holds none. Try --selector 'input[type=file]', which finds a hidden one too; some pages add it only after you click their upload button.`,
          { outcome: "not-sent" },
        );
      const read = async (functionDeclaration: string) =>
        (
          await page.send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration,
            returnByValue: true,
          })
        ).result.value;
      if (files.length > 1 && !(await read("function () { return this.multiple; }")))
        throw new BrowserError(
          "InvalidArgument",
          `${describeTarget(target)} takes one file at a time. Run upload once per --file.`,
          { outcome: "not-sent" },
        );
      await page.send("DOM.setFileInputFiles", { files, objectId });
      const names = (await read(
        "function () { return [...this.files].map((file) => file.name); }",
      )) as string[];
      return { files: names, count: names.length, url: await url() };
    },
    async locate(target: GestureTarget): Promise<GestureRect | null> {
      return (await run(target, "locate")).rect;
    },
  };
}

export type Gestures = ReturnType<typeof gestures>;
