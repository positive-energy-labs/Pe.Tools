// Compiled by this package's `check`, never run: every `@ts-expect-error` is a screen `tsc` must refuse.
import type { ReadHandle } from "@pe/agent-contracts/handle";
import { product } from "@pe/agent-contracts/product";
import { scrollBody } from "../body.ts";
import { screen } from "../screen.ts";

const tinyDeclaration = {
  name: "Tiny",
  directory: {
    aliases: [],
    exposure: "Main",
    group: "Calculate loads & airflow",
    icon: "Wind",
    label: "Tiny",
    listed: false,
    resume: "document",
    runtimeNeed: "Nothing",
    satellites: [],
    summary: "A two pane route",
    surfaces: { pwa: "full", tray: false, web: "full" },
  },
  fields: {},
  panes: ["list", "detail"],
} as const;
const tiny = { ...tinyDeclaration, key: "tiny", focus: null } as const;
const pane = {
  title: "Pane",
  purpose: "Draw",
  body: "scroll",
  draw: () => scrollBody(null),
} as const;
screen(tiny, { panes: { list: pane, detail: pane } });

// @ts-expect-error a named pane with no body
screen(tiny, { panes: { list: pane } });
// @ts-expect-error a pane the route does not name
screen(tiny, { panes: { list: pane, detail: pane, extra: pane } });

// A route as `product()` returns it is what `screen()` takes: its key, name, directory and built reads.
declare const roster: ReadHandle<"tiny.roster", { level: string }, number>;
const declared = product({
  id: "tiny",
  says: "Tiny",
  homes: {},
  cells: {},
  readings: { roster: { handle: roster, sources: [] } },
  commands: {},
  routes: {
    tiny: {
      ...tinyDeclaration,
      core: ["roster", () => ({ level: "" })],
      reads: { list: "roster" },
    },
  },
  preflights: [],
});
const productRoute = { ...declared.routes.tiny, focus: null };
const drawn = screen(productRoute, { panes: { list: pane, detail: pane } });
// @ts-expect-error a product route still needs every pane drawn
screen(productRoute, { panes: { list: pane } });
export const used = drawn;
