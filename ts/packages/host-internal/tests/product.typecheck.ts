// Compiled by this package's `check`, never run: every `@ts-expect-error` is a declaration `tsc` must refuse.
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { z } from "zod";
import type { ReadHandle } from "@pe/host-contracts/agent/handle";
import { cell, homeFile, product, productRead } from "@pe/host-contracts/agent/product";
import type { HomeReader } from "../src/home-files.ts";
import { implement, type CommandBody } from "../src/product.ts";

declare const roster: ReadHandle<"tiny.roster", { name: string }, number>;
declare const calc: ReadHandle<"tiny.calc", { id: number }, string>;
declare const executor: CommandBody;
const command = {
  says: "",
  input: z.object({}),
  needs: "nothing",
  effect: "query",
  dirties: [],
  native: [],
  writes: {},
} as const;
const parts = {
  says: "Tiny",
  cells: {},
  readings: { roster: { handle: roster, sources: [] }, calc: { handle: calc, sources: [] } },
  commands: { "tiny.write": command, "tiny.draw": command },
  routes: {},
  preflights: [],
} as const;
const tiny = product({ id: "tiny", homes: {}, ...parts });
const readings = {
  roster: defineRead(roster, ({ name }) => Effect.succeed(name.length)),
  calc: defineRead(calc, ({ id }) => Effect.succeed(String(id))),
};
const commands = { "tiny.write": executor, "tiny.draw": executor };
implement(tiny, { readings, commands });

// @ts-expect-error a declared reading with no host body
implement(tiny, { readings: { roster: readings.roster }, commands });
// @ts-expect-error a host reading the product does not declare, even through a spread
implement(tiny, { readings: { ...readings, extra: readings.calc }, commands });
// @ts-expect-error a declared command with no host body
implement(tiny, { readings, commands: { "tiny.write": executor } });
// @ts-expect-error a host command the product does not declare
implement(tiny, { readings, commands: { ...commands, "tiny.merge": executor } });
// @ts-expect-error a body that answers with the wrong data
implement(tiny, { readings: { ...readings, calc: readings.roster }, commands });

cell({ kind: "text", shape: z.string() }, "route");
// @ts-expect-error text is not an enum with an empty static choice list
cell({ kind: "enum", shape: z.string(), choices: [] }, "route");

const withSheet = product({ ...tiny, sheetWrites: { route: "tiny", writes: {} } });
implement(withSheet, {
  readings,
  commands: { ...commands, "sheet.plan": executor, "sheet.apply": executor },
});
// @ts-expect-error selecting a product sheet requires both platform command bodies
implement(withSheet, { readings, commands: { ...commands, "sheet.plan": executor } });

// The product that owns a home it reads itself owes the one reader. A product that uses the home owes none.
declare const reader: HomeReader;
const owner = product({ id: "owner", homes: { units: productRead(homeFile("Units")) }, ...parts });
implement(owner, { homes: { units: reader }, readings, commands });
// @ts-expect-error the owner hands over no reader
implement(owner, { readings, commands });
const user = product({ id: "user", homes: owner.homes, ...parts });
implement(user, { readings, commands });
// @ts-expect-error a second reader for a home another product owns
implement(user, { homes: { units: reader }, readings, commands });
