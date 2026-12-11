/** ground falsifiers F1–F7 (src/ground/SPEC.md). */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { act, renderHook } from "@testing-library/react";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { setTheme, themeBoot, useScheme, useTheme, type Token } from "../src/ground/index.ts";

const pkg = join(import.meta.dirname, "..");
const src = join(pkg, "src");
const entry = join(src, "ground", "ground.css");
const css = readFileSync(entry, "utf8");

const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path, ext) : ext.test(name) ? [path] : [];
  });
const uncomment = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
/** Innermost `selector { body }` blocks (nesting flattened to its leaves). */
const blocks = (text: string) =>
  [...uncomment(text).matchAll(/([^{}]*)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    sel: sel!.trim(),
    body: body!,
  }));
/** Every block `:root` heads, alone or with the planes that restore a root token (F4's hairline). */
const rootBlock = blocks(css)
  .filter((b) => b.sel.split(/\s*,\s*/).includes(":root"))
  .map((b) => b.body)
  .join("");
const rootTokens = new Map(
  [...rootBlock.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [
    name!,
    value!.trim(),
  ]),
);

describe("F1 candidates against the real entry", async () => {
  const tw = join(pkg, "node_modules", "tailwindcss");
  const compiler = await compile(`@import "tailwindcss";\n@import "./src/ground/ground.css";`, {
    base: pkg,
    async loadStylesheet(id, base) {
      const path = id === "tailwindcss" ? join(tw, "index.css") : resolve(base, id);
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
  });
  const emit = [
    "text-small",
    "text-display",
    "text-ink-2",
    "border-line",
    "font-mono",
    "font-serif",
  ].concat(["font-strong", "caps", "gap-gutter", "h-row", "p-2"]);
  const never = ["bg-red-500", "text-xs", "text-alarm", "bg-ink", "font-bold", "shadow-md"].concat([
    "rounded-lg",
    "md:flex",
    "fill-line",
  ]);
  const out = compiler.build([...emit, ...never]);
  const rule = (name: string) =>
    out.match(new RegExp(`\\.${name.replace(":", "\\\\:")}\\s*\\{([^}]*)\\}`))?.[1];

  it.each(emit)("emits %s", (name) => expect(rule(name)).toBeDefined());
  it.each(never)("emits nothing for %s", (name) => expect(rule(name)).toBeUndefined());
  it("ink and hairlines resolve at the use site", () => {
    expect(rule("border-line")).toContain("var(--line)");
    expect(rule("text-ink-2")).toContain("var(--ink-2)");
  });
});

describe("F2 every Token exists", () => {
  // The union is a string the compiler splits, so its source text is the list varOf accepts.
  const union = readFileSync(join(src, "ground", "index.ts"), "utf8")
    .match(/Words<"([^"]+)">/)![1]!
    .split(" ");
  it("the Token union and :root name the same tokens", () => {
    const probe: Token = "line-2-dim";
    expect(union).toContain(probe);
    expect(union.toSorted()).toEqual([...rootTokens.keys()].toSorted());
  });
});

describe("F3 sibling rendering", () => {
  const invariant = ["alarm", "scrim", "on", "select", "hover", "indirect", "press"];
  const notColour = /^(shadow-|radius|dash-|motion-|ease-)/;
  /** The arms of a top-level `light-dark(a, b)`, split on depth-0 commas. */
  const arms = (value: string) => {
    let depth = 0;
    return value
      .slice("light-dark(".length, -1)
      .split("")
      .reduce(
        (parts, ch) => {
          depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
          if (ch === "," && depth === 0) parts.push("");
          else parts[parts.length - 1] += ch;
          return parts;
        },
        [""],
      );
  };
  it.each([...rootTokens].filter(([k]) => !invariant.includes(k) && !notColour.test(k)))(
    "%s is one light-dark() pair",
    (_, value) => {
      expect(value).toMatch(/^light-dark\(.+\)$/);
      expect(arms(value)).toHaveLength(2);
    },
  );
  it("invariant tokens are not light-dark()", () => {
    for (const k of ["alarm", "scrim"]) expect(rootTokens.get(k)).not.toContain("light-dark");
  });
});

describe("F4 declared once across src/**/*.css", () => {
  it("no custom property, class or attribute selector is declared in two files", () => {
    const owners = new Map<string, string>();
    for (const file of walk(src, /\.css$/)) {
      const text = uncomment(readFileSync(file, "utf8"));
      const names = new Set([
        ...[...text.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!),
        ...blocks(text).flatMap(({ sel }) => sel.match(/\.[a-z][\w-]*|\[[^\]]+\]/g) ?? []),
      ]);
      for (const name of names) {
        expect(owners.get(name) ?? file, `${name} declared in two files`).toBe(file);
        owners.set(name, file);
      }
    }
  });
});

describe("display voice and quiet scrollbars", () => {
  const rule = (sel: string) => blocks(css).find((b) => b.sel === sel)?.body ?? "";
  it("the head and display rungs set Newsreader, which a face utility still overrides", () => {
    expect(rule(":where(.text-head, .text-display)")).toMatch(/font-family:\s*var\(--font-serif\)/);
    expect(css).toMatch(
      /font-family: "Newsreader";\s*src: url\("\.\/fonts\/newsreader-normal-500-600\.woff2"\)/,
    );
    expect(
      statSync(join(src, "ground", "fonts", "newsreader-normal-500-600.woff2")).size,
    ).toBeGreaterThan(0);
  });
  it("a scroller's thumb is clear at rest and its track width never changes", () => {
    expect(rule("[data-scroll]")).toMatch(/scrollbar-color:\s*transparent transparent/);
    const shown = rule("[data-scroll]:is(:hover, :focus-within)");
    expect(shown).toMatch(/scrollbar-color:\s*var\(--line-2\) transparent/);
    expect(shown).not.toMatch(/scrollbar-width|scrollbar-gutter/);
  });
});

describe("F5 hover moves nothing", () => {
  const layout =
    /(^|[;\s])(width|height|margin[\w-]*|padding[\w-]*|inset[\w-]*|border(-[\w-]+)?-width|font-size|font-weight|letter-spacing|display)\s*:/;
  it("no :hover/:focus/:active/[data-reach rule declares a layout property", () => {
    for (const file of walk(src, /\.css$/))
      for (const { sel, body } of blocks(readFileSync(file, "utf8")))
        if (/:hover|:focus|:active|\[data-reach/.test(sel))
          expect(body, `${file} ${sel}`).not.toMatch(layout);
  });
});

/** Authoring guard: rows 7 and 19, plus native `title=` hints are zero (LEDGER L211). */
const authoringFaults = (text: string) =>
  [
    /\bdark:/.test(text) && "dark: variant",
    /\b[a-z-]+-\[[^\]]+\]/.test(text) && "arbitrary value",
    /\bopacity-(?!0\b|100\b)\d/.test(text) && "opacity utility", // row 15: the 0/100 fade pair is legal on chrome
    // A lowercase (native) element's title; a component's `title` prop and an iframe's accessible
    // name are not hover hints.
    /<(?!iframe\b)[a-z][\w-]*(?:\s[^<>]*?)?\stitle=/.test(text) && "native title",
    /\b(z-\d+|rounded-[a-z0-9]+|duration-\d+|ring-[a-z0-9]+|outline-[a-z0-9]+|leading-\d+)\b/.test(
      text,
    ) && "styling utility outside the ladder", // row 19: z, radius, motion, strokes need a primitive
    [...text.matchAll(/["'`][^"'`]*["'`]/g)].some(
      ([s]) => s.includes("font-mono") && s.includes("text-ink-mute"),
    ) && "mono below ink-2",
  ].filter(Boolean);

/**
 * Residue of the "arbitrary value" rule outside @pe/ui, listed 2026-12-09 at ub-delete-kit for a
 * follow-up to judge (a family layout primitive or a product CSS rule); every other rule still bites.
 */
const arbitraryResidue: Record<string, string> = {
  "apps/web/src/frame/find.tsx": "max-h-[60dvh]: a viewport-share cap with no ladder step",
  "apps/web/src/scene/picture/floaters.tsx": "max-w-[50cqi]: a container-query share",
  "apps/web/src/work/sheet.tsx": "a four-track grid template for the sheet's columns",
  "apps/web/src/routes/rooms.tsx": "grid-cols-[auto_1fr]: a label/value grid",
  "apps/web/src/ops/mount.tsx": "min-[1100px]: a breakpoint; ground clears Tailwind's",
  "apps/web/src/design-system/mount.tsx": "an auto-fill specimen grid template",
  "products/ducts/web/src/facts.tsx": "grid-cols-[auto_1fr_auto]: a label/value/unit grid",
  "products/ducts/web/src/issues.tsx": "grid-cols-[auto_1fr]: a label/value grid",
  "products/ducts/web/src/legend.tsx": "grid-cols-[auto_1fr_auto]: a swatch/name/value grid",
  "products/ducts/web/src/duct-loss/panes.tsx": "a two-track label/value grid template",
  "products/ducts/web/src/duct-loss/duct/charts.tsx": "min-[64rem] breakpoint and a chart grid",
  "products/fans/web/src/calc/blocker-row.tsx": "a three-track row grid template",
  "products/fans/web/src/calc/calc-breakdown-table.tsx": "fixed-track table grid templates",
  "products/fans/web/src/calc/fitting-readouts.tsx": "a three-track readout grid template",
  "products/fans/web/src/calc/view.tsx": "readout and auto-fit card grid templates",
};

describe("F6 authoring guard", () => {
  it("bites on a bad sample", () => {
    expect(
      authoringFaults(
        `<b className="dark:text-ink bg-[#fff] opacity-50 z-10 font-mono text-ink-mute" title="x" />`,
      ),
    ).toHaveLength(6);
  });
  it("src/**/*.tsx is clean", () => {
    for (const file of walk(src, /\.tsx$/))
      expect(authoringFaults(readFileSync(file, "utf8")), file).toEqual([]);
  });
  it("the app, the product web packages and the kernel are clean", () => {
    const ts = join(pkg, "..", "..");
    const roots = ["apps/web/src", "packages/web-kernel/src"].concat(
      readdirSync(join(ts, "products"))
        .map((p) => `products/${p}/web/src`)
        .filter((dir) => statSync(join(ts, dir), { throwIfNoEntry: false })?.isDirectory()),
    );
    for (const root of roots)
      for (const file of walk(join(ts, root), /\.tsx$/)) {
        const name = file.slice(ts.length + 1);
        const faults = authoringFaults(readFileSync(file, "utf8"));
        expect(
          faults.filter((rule) => rule !== "arbitrary value" || !arbitraryResidue[name]),
          name,
        ).toEqual([]);
      }
  });
  it("the residue list names only files that still break it", () => {
    const ts = join(pkg, "..", "..");
    for (const name of Object.keys(arbitraryResidue))
      expect(authoringFaults(readFileSync(join(ts, name), "utf8")), name).toContain(
        "arbitrary value",
      );
  });
});

describe("F7 theme", () => {
  // Node 25+ ships its own (file-less, undefined) global localStorage, which shadows jsdom's.
  const page = (globalThis as unknown as { jsdom: { window: Window } }).jsdom.window;
  Object.defineProperty(globalThis, "localStorage", { value: page.localStorage });
  let dark = false;
  const html = () => document.documentElement;
  beforeEach(() => {
    localStorage.clear();
    html().removeAttribute("style");
    window.matchMedia = ((q: string) => ({
      matches: dark && q.includes("dark"),
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof matchMedia;
  });
  afterEach(() => {
    delete (window as { chrome?: unknown }).chrome;
    history.replaceState(null, "", "/");
    dark = false;
  });

  it("setTheme sets inline color-scheme, stores it, notifies useScheme; auto clears", () => {
    const scheme = renderHook(() => useScheme());
    expect(scheme.result.current).toBe("light");
    act(() => setTheme("dark"));
    expect(html().getAttribute("style")).toBe("color-scheme: dark;");
    expect(localStorage.getItem("pe.theme")).toBe("dark");
    expect(scheme.result.current).toBe("dark");
    act(() => setTheme("auto"));
    expect(html().style.colorScheme).toBe("");
    dark = true;
    scheme.rerender();
    expect(scheme.result.current).toBe("dark");
  });

  it("a storage event from another tab re-applies", () => {
    const theme = renderHook(() => useTheme());
    localStorage.setItem("pe.theme", "light");
    act(() => {
      dispatchEvent(new StorageEvent("storage", { key: "pe.theme", newValue: "light" }));
    });
    expect(html().style.colorScheme).toBe("light");
    expect(theme.result.current).toBe("light");
  });

  it("inside Revit's WebView a saved choice yields auto unless ?shell", () => {
    (window as { chrome?: unknown }).chrome = { webview: {} };
    localStorage.setItem("pe.theme", "dark");
    expect(renderHook(() => useTheme()).result.current).toBe("auto");
    setTheme("dark");
    expect(html().style.colorScheme).toBe("");
    history.replaceState(null, "", "/?shell=tray");
    setTheme("dark");
    expect(html().style.colorScheme).toBe("dark");
  });

  it("themeBoot in a fresh page yields the same <html> as setTheme", () => {
    setTheme("dark");
    const frame = document.body.appendChild(document.createElement("iframe"));
    const fresh = frame.contentWindow as Window & typeof globalThis;
    fresh.eval(themeBoot);
    const style = fresh.document.documentElement.getAttribute("style");
    expect(style).toBe("color-scheme: dark;");
    expect(style).toBe(html().getAttribute("style"));
  });

  it("importing with no window does not throw", () => {
    const run = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(join(src, "ground", "index.ts"))});`,
      ],
      { cwd: pkg, encoding: "utf8" },
    );
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});
