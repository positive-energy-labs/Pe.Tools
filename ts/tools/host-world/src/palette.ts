/**
 * 3D palette resolved at runtime from the house tokens in ts/packages/kit/src/base.css (single SoT).
 * Monotone neutral architecture; colour is spent ONLY where meaning changes (I3):
 * host = commit blue, pea = Pea green, caution = staged/queued/refused, done = committed, alarm = fault.
 */
export interface ThemePalette {
  bg: number;
  desk: number;
  slab: number;
  slabAlt: number;
  recess: number;
  edge: number;
  edgeSoft: number;
  grid: number;
  ink: number;
  paper: number;
  host: number;
  pea: number;
  caution: number;
  done: number;
  alarm: number;
  dark: boolean;
}

// Each slot is a CSS expression over --pe-* tokens; masses are small mixes so 3D lighting keeps them legible.
const SLOTS: Record<Exclude<keyof ThemePalette, "dark">, string> = {
  bg: "var(--pe-page)",
  desk: "color-mix(in srgb, var(--pe-desk) 70%, var(--pe-page))",
  slab: "color-mix(in srgb, var(--pe-artifact) 90%, var(--pe-ink))",
  slabAlt: "color-mix(in srgb, var(--pe-recess) 88%, var(--pe-ink))",
  recess: "color-mix(in srgb, var(--pe-recess) 80%, var(--pe-ink))",
  edge: "var(--pe-ink-2)",
  edgeSoft: "var(--pe-line-2)",
  grid: "var(--pe-line)",
  ink: "var(--pe-ink)",
  paper: "var(--pe-document)",
  host: "var(--pe-commit)",
  pea: "var(--pe-pea)",
  caution: "var(--pe-caution)",
  done: "var(--pe-done)",
  alarm: "var(--pe-alarm)",
};

let probe: HTMLElement | null = null;

/** Computed colours arrive as `rgb(r, g, b)` or, for color-mix in srgb, `color(srgb r g b)` with 0..1 channels. */
function resolveColor(expr: string): number {
  probe ??= document.body.appendChild(Object.assign(document.createElement("i"), { hidden: true }));
  probe.style.color = expr;
  const computed = getComputedStyle(probe).color;
  const nums = (computed.match(/[\d.]+/g) ?? []).map(Number);
  const scale = computed.startsWith("color(srgb") ? 255 : 1;
  const [r = 0, g = 0, b = 0] = nums.slice(0, 3).map((n) => Math.round(Math.min(255, n * scale)));
  return (r << 16) | (g << 8) | b;
}

/** Reads the palette for the document's current color-scheme; call after toggling it. */
export function getPalette(dark: boolean): ThemePalette {
  const out = { dark } as ThemePalette;
  for (const [k, expr] of Object.entries(SLOTS))
    (out as unknown as Record<string, number>)[k] = resolveColor(expr);
  return out;
}

export function cssHex(n: number): string {
  return `#${n.toString(16).padStart(6, "0")}`;
}
