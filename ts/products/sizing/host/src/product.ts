import {
  feedDep,
  type DecisionKey,
  type DecisionSubject,
  type DocumentKey,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import { Readings } from "@pe/host-core/readings";
import { defineRead, recordFeedDep } from "@pe/host-core/reads";
import { implement } from "@pe/host-internal/product";
import {
  decisionCommand,
  productRefusal,
  type DecidedValue,
} from "@pe/host-internal/product-command";
import {
  LINE_LABEL,
  LINES,
  product,
  SIZING_CHOICES,
  sizingDecision,
} from "@pe/sizing-contract/product";
import { Effect } from "effect";
import type { z } from "zod";
import { CALC, readUnits, type Deps } from "./units.ts";

const { handle } = product.readings.units;
type Read = Effect.Success<ReturnType<typeof readUnits>>;
type Unit = Read["units"][number];
const publishChoices = (deps: Deps) => (target: string) =>
  Effect.gen(function* () {
    yield* recordFeedDep(feedDep.receipts(target as DocumentKey));
    const read = yield* readUnits(deps, target as DocumentKey);
    return { facts: read, rows: new Map() };
  });

const unitsRead = defineRead(handle, ({ target }) =>
  Effect.gen(function* () {
    const read = yield* (yield* Readings).consume(SIZING_CHOICES, target);
    if (!read.ok) return yield* productRefusal(read.reason, "sizing.units");
    return handle.data.parse(read.facts);
  }),
);

const decide =
  <
    I extends {
      readonly unit: string;
      readonly saw: string[];
      readonly work?: WorkHandle | undefined;
    },
  >(
    key: string,
    input: z.ZodType<I>,
    of: (input: I, unit: Unit, read: Read) => DecidedValue | string,
  ) =>
  (deps: Deps) =>
    decisionCommand(
      { key, input },
      deps.decisions,
      Effect.fn("Sizing.decide")(function* (asked, target) {
        const read = yield* readUnits(deps, target);
        if (read.work.revision !== asked.work?.revision)
          return yield* productRefusal(
            `Work moved to revision ${read.work.revision} since you read it. Read route:sizing again and send its handle as input.work.`,
            "action.stale_revision",
          );
        const unit = read.units.find(({ subject }) => subject === asked.unit);
        const decided = !unit?.found
          ? "That unit is not a placed mechanical unit in this model."
          : read.report.sha256
            ? of(asked, unit, read)
            : "Choose a load report in Rooms first.";
        if (typeof decided === "string")
          return yield* productRefusal(`Nothing was recorded. ${decided}`, "sizing.decision");
        return decided;
      }),
    );
const reportSource = ({ report }: Read) => ({
  sha256: report.sha256!,
  label: report.fileName ?? "Load report",
});
const covering = (key: DecisionKey): DecisionSubject[] => [key.subject];

const { commands } = product;
export const host = implement<typeof product, Deps>(product, {
  readings: { units: unitsRead },
  publishes: { [SIZING_CHOICES]: publishChoices },
  commands: {
    "sizing.match": decide(
      "sizing.match",
      commands["sizing.match"].input,
      ({ role, systems }, unit, read) => {
        const labels = new Map(read.systems.map(({ id, label }) => [id, label]));
        const gone = systems.find((id) => !labels.has(id));
        if (gone) return `${gone} is not a system in this load report.`;
        const key = sizingDecision("unit-match", unit.subject);
        return {
          key,
          label: `Report systems for ${unit.name}`,
          value: {
            role,
            systems: [...new Set(systems)].map((id) => ({ id, label: labels.get(id)! })),
          },
          why: "",
          basis: { inputs: [], covers: covering(key), calc: "sizing.match@1" },
          citations: [reportSource(read)],
        };
      },
    ),
    "sizing.select": decide(
      "sizing.select",
      commands["sizing.select"].input,
      ({ against, why }, unit, read) => {
        const { refusal, choice, recorded, inputs, covers } = unit;
        if (refusal) return refusal;
        const changed = LINES.find((line) => against[line] !== unit.against?.[line]);
        if (changed)
          return `${LINE_LABEL[changed]} is now ${unit.against?.[changed]} Btu/h. Look again, then record.`;
        const { model, sensible, latent, heating, sourcePath, sourcePage, ...at } = choice.values;
        return {
          key: sizingDecision("selection", unit.subject),
          label: `Equipment for ${unit.name}`,
          value: { model, capacity: { sensible, latent, heating }, at, against },
          why,
          basis: { inputs, covers, calc: CALC },
          citations: [
            {
              ...(recorded?.citations.find(({ sha256 }) => sha256 === choice.sheet) ?? {
                path: sourcePath!,
              }),
              page: sourcePage!,
              supports: "capacity",
            },
            reportSource(read),
          ],
        };
      },
    ),
    "sizing.override": decide(
      "sizing.override",
      commands["sizing.override"].input,
      ({ load, value, why }, unit, read) => {
        if (!unit.inputs.length) return "Match this unit to a report system first.";
        const key = sizingDecision("override", unit.subject, load);
        return {
          key,
          label: `${LINE_LABEL[load]} load for ${unit.name}`,
          value,
          unit: "Btu/h",
          why,
          basis: { inputs: unit.inputs, covers: covering(key), calc: CALC },
          citations: [reportSource(read)],
        };
      },
    ),
  },
});
