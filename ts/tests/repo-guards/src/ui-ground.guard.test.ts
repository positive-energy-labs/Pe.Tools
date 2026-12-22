import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const TS = resolve(import.meta.dirname, "../../..");
const pkg = join(TS, "packages", "ui");
const src = join(pkg, "src");
const entry = join(src, "ground", "ground.css");
const css = readFileSync(entry, "utf8");

type CompileFn = (
  input: string,
  opts: {
    base: string;
    loadStylesheet: (
      id: string,
      base: string,
    ) => Promise<{ path: string; base: string; content: string }>;
  },
) => Promise<{ build: (candidates: string[]) => string }>;

const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? name === "node_modules"
        ? []
        : walk(path, ext)
      : ext.test(name)
        ? [path]
        : [];
  });
const uncomment = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
const blocks = (text: string) =>
  [...uncomment(text).matchAll(/([^{}]*)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    sel: sel!.trim(),
    body: body!,
  }));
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
  const { compile } = (await import(pathToFileURL(join(tw, "dist", "lib.mjs")).href)) as {
    compile: CompileFn;
  };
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
  const union = readFileSync(join(src, "ground", "index.ts"), "utf8")
    .match(/Words<"([^"]+)">/)![1]!
    .split(" ");
  it("the Token union and :root name the same tokens", () => {
    expect(union).toContain("line-2-dim");
    expect(union.toSorted()).toEqual([...rootTokens.keys()].toSorted());
  });
});

describe("F3 sibling rendering", () => {
  const invariant = ["alarm", "scrim", "on", "select", "hover", "indirect", "press"];
  const notColour = /^(shadow-|radius|dash-|motion-|ease-)/;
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

const webRoots = ["packages/ui/src", "apps/web/src", "packages/web-kernel/src"].concat(
  readdirSync(join(TS, "products"))
    .map((p) => `products/${p}/web/src`)
    .filter((dir) => statSync(join(TS, dir), { throwIfNoEntry: false })?.isDirectory()),
);
const webCss = webRoots.flatMap((root) => walk(join(TS, root), /\.css$/));
const rel = (file: string) => file.slice(TS.length + 1).replaceAll("\\", "/");

const selectorNames = (sel: string) => {
  const [subjects, modifiers] = [new Set<string>(), new Set<string>()];
  let compound: string[] = [];
  const close = () => {
    const lead = compound.find((t) => t.startsWith(".")) ?? compound[0];
    for (const t of compound) (t.startsWith(".") || t === lead ? subjects : modifiers).add(t);
    compound = [];
  };
  for (const [token] of sel.matchAll(/\.[a-z][\w-]*|\[[^\]]+\]|[\s>+~,()]+/g))
    if (/^[\s>+~,()]+$/.test(token)) close();
    else compound.push(token);
  close();
  return { subjects, modifiers };
};

describe("F4 declared once across every web stylesheet", () => {
  it("reads compounds by role", () => {
    const { subjects, modifiers } = selectorNames(
      `.pe-option[data-disabled] > [data-line][data-compact] :is([data-shed="1"], .x)`,
    );
    expect([...subjects]).toEqual([".pe-option", "[data-line]", '[data-shed="1"]', ".x"]);
    expect([...modifiers]).toEqual(["[data-disabled]", "[data-compact]"]);
  });
  it("no custom property, class or attribute is declared in two files", () => {
    const [owners, used] = [new Map<string, string>(), new Map<string, Set<string>>()];
    for (const file of webCss) {
      const text = uncomment(readFileSync(file, "utf8"));
      const names = blocks(text).map(({ sel }) => selectorNames(sel));
      const declared = new Set([
        ...[...text.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!),
        ...names.flatMap(({ subjects }) => [...subjects]),
      ]);
      for (const name of declared) {
        expect(owners.get(name) ?? rel(file), `${name} declared in two files`).toBe(rel(file));
        owners.set(name, rel(file));
      }
      for (const name of names.flatMap(({ modifiers }) => [...modifiers]))
        used.set(name, (used.get(name) ?? new Set()).add(rel(file)));
    }
    for (const [name, files] of used)
      for (const file of files)
        expect(owners.get(name) ?? file, `${name} declared in one file, qualified in another`).toBe(
          file,
        );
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
  it("no :hover/:focus/:active/[data-reach rule in any web stylesheet declares a layout property", () => {
    expect(webCss.map(rel)).toContain("apps/web/src/frame/line.css");
    for (const file of webCss)
      for (const { sel, body } of blocks(readFileSync(file, "utf8")))
        if (/:hover|:focus|:active|\[data-reach/.test(sel))
          expect(body, `${rel(file)} ${sel}`).not.toMatch(layout);
  });
});

describe("F8 data-slot is the SDK's", () => {
  it("no web source authors a data-slot", () => {
    for (const root of webRoots)
      for (const file of walk(join(TS, root), /\.(tsx?|css)$/))
        expect(readFileSync(file, "utf8"), rel(file)).not.toMatch(
          /data-slot\s*=|["']data-slot["']\s*:|dataset\.slot/,
        );
  });
});

const authoringFaults = (text: string) =>
  [
    /\bdark:/.test(text) && "dark: variant",
    /\b[a-z-]+-\[[^\]]+\]/.test(text) && "arbitrary value",
    /\bopacity-(?!0\b|100\b)\d/.test(text) && "opacity utility",
    /<(?!iframe\b)[a-z][\w-]*(?:\s[^<>]*?)?\stitle=/.test(text) && "native title",
    /\b(z-\d+|rounded-[a-z0-9]+|duration-\d+|ring-[a-z0-9]+|outline-[a-z0-9]+|leading-\d+)\b/.test(
      text,
    ) && "styling utility outside the ladder",
    [...text.matchAll(/["'`][^"'`]*["'`]/g)].some(
      ([s]) => s.includes("font-mono") && s.includes("text-ink-mute"),
    ) && "mono below ink-2",
  ].filter(Boolean);

const arbitraryResidue: Record<string, string> = {
  "apps/web/src/frame/find.tsx": "max-h-[60dvh]: a viewport-share cap with no ladder step",
  "apps/web/src/scene/picture/floaters.tsx": "max-w-[50cqi]: a container-query share",
  "apps/web/src/routes/rooms.tsx": "grid-cols-[auto_1fr]: a label/value grid",
  "apps/web/src/ops/mount.tsx": "min-[1100px]: a breakpoint; ground clears Tailwind's",
  "apps/web/src/design-system/mount.tsx": "an auto-fill specimen grid template",
  "products/ducts/web/src/facts.tsx": "grid-cols-[auto_1fr_auto]: a label/value/unit grid",
  "products/ducts/web/src/issues.tsx": "grid-cols-[auto_1fr]: a label/value grid",
  "products/ducts/web/src/legend.tsx": "grid-cols-[auto_1fr_auto]: a swatch/name/value grid",
  "products/ducts/web/src/duct-loss/panes.tsx": "a two-track label/value grid template",
  "products/ducts/web/src/duct-loss/duct/charts.tsx": "min-[64rem] breakpoint and a chart grid",
  "products/ducts/web/src/fans/calc/blocker-row.tsx": "a three-track row grid template",
  "products/ducts/web/src/fans/calc/calc-breakdown-table.tsx": "fixed-track table grid templates",
  "products/ducts/web/src/fans/calc/fitting-readouts.tsx": "a three-track readout grid template",
  "products/ducts/web/src/fans/calc/view.tsx": "readout and auto-fit card grid templates",
};

describe("F6 authoring guard & F7 no native/SVG title hints", () => {
  it("bites on a bad sample", () => {
    expect(
      authoringFaults(
        `<b className="dark:text-ink bg-[#fff] opacity-50 z-10 font-mono text-ink-mute" title="x" />`,
      ),
    ).toHaveLength(6);
  });
  it("packages/ui/src/**/*.tsx is clean (including zero SVG <title>)", () => {
    for (const file of walk(src, /\.tsx$/)) {
      const text = readFileSync(file, "utf8");
      expect(authoringFaults(text), file).toEqual([]);
      expect(text.match(/<title[\s>]/g) ?? [], file).toEqual([]);
    }
  });
  it("the app, the product web packages and the kernel are clean", () => {
    const roots = ["apps/web/src", "packages/web-kernel/src"].concat(
      readdirSync(join(TS, "products"))
        .map((p) => `products/${p}/web/src`)
        .filter((dir) => statSync(join(TS, dir), { throwIfNoEntry: false })?.isDirectory()),
    );
    for (const root of roots)
      for (const file of walk(join(TS, root), /\.tsx$/)) {
        const name = file.slice(TS.length + 1).replaceAll("\\", "/");
        const faults = authoringFaults(readFileSync(file, "utf8"));
        expect(
          faults.filter((rule) => rule !== "arbitrary value" || !arbitraryResidue[name]),
          name,
        ).toEqual([]);
      }
  });
  it("the residue list names only files that still break it", () => {
    for (const name of Object.keys(arbitraryResidue))
      expect(authoringFaults(readFileSync(join(TS, name), "utf8")), name).toContain(
        "arbitrary value",
      );
  });
});
