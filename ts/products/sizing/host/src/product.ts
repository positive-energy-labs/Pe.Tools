import {
  feedDep,
  type DecisionKey,
  type DecisionSubject,
  type DocumentKey,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import { defineCommand } from "@pe/host-core";
import type { DocumentDecisions } from "@pe/host-core/decisions";
import { Readings } from "@pe/host-core/readings";
import { defineRead, recordFeedDep } from "@pe/host-core/reads";
import { implement } from "@pe/host-internal/product";
import { openProductDocument, productRefusal } from "@pe/host-internal/product-command";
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
type RecordInput = Parameters<DocumentDecisions["record"]>[0]["decision"];
type Drafted = Omit<Extract<RecordInput, { kind: "value" }>, "kind">;

const publishChoices = (deps: Deps) => (target: string) =>
  Effect.gen(function* () {
    yield* recordFeedDep(feedDep.receipts(target as DocumentKey));
    const read = yield* readUnits(deps, target as DocumentKey);
    return {
      facts: read,
      rows: new Map(
        read.units.flatMap(({ subject, name, recorded, review }) =>
          recorded
            ? [
                [
                  sizingDecision("selection", subject).subject,
                  {
                    label: name,
                    values: {
                      model: { value: recorded.model },
                      review: { value: review?.state ?? null },
                      ...Object.fromEntries(
                        LINES.map((line) => [
                          line,
                          { value: recorded.against[line], unit: "Btu/h" },
                        ]),
                      ),
                    },
                  },
                ] as const,
              ]
            : [],
        ),
      ),
    };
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
    of: (input: I, unit: Unit, read: Read) => Drafted | string,
  ) =>
  (deps: Deps) =>
    defineCommand<I, Parameters<DocumentDecisions["record"]>>(
      { key, input },
      {
        bind: Effect.fn("Sizing.bindDecision")(function* (asked, ctx) {
          const { target } = yield* openProductDocument(ctx.target);
          const read = yield* readUnits(deps, target.key);
          if (read.work.revision !== asked.work?.revision)
            return yield* productRefusal(
              `Work changed to r${read.work.revision}.`,
              "action.stale_revision",
            );
          const unit = read.units.find(({ subject }) => subject === asked.unit);
          const decided =
            unit?.found && read.report.sha256
              ? of(asked, unit, read)
              : unit?.found
                ? "Choose a load report in Rooms first."
                : "That unit is not a placed mechanical unit in this model.";
          if (typeof decided === "string")
            return yield* productRefusal(`Nothing was recorded. ${decided}`, "sizing.decision");
          return {
            prepared: [
              { decision: { kind: "value", ...decided }, saw: asked.saw },
              target,
              ctx.by.caller,
            ],
            target,
            claims: [],
            consumes: [],
            footprint: [],
          };
        }),
        run: (args) => Effect.map(deps.decisions.record(...args), (result) => ({ result })),
      },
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
        const { refusal, choice, inputs, covers } = unit;
        if (refusal) return refusal;
        const changed = LINES.find((line) => against[line] !== unit.against?.[line]);
        if (changed)
          return `${LINE_LABEL[changed]} is now ${unit.against?.[changed]} Btu/h. Look again, then record.`;
        const { page, ...source } = choice.source!;
        const { path, sha256, label } = source;
        const cited = { label, page: page!, supports: "capacity" };
        return {
          key: sizingDecision("selection", unit.subject),
          label: `Equipment for ${unit.name}`,
          value: { model: choice.model, capacity: choice.capacity, at: choice.at, against },
          why,
          basis: { inputs, covers, calc: CALC },
          citations: [
            path ? { path, ...cited } : { sha256: sha256!, ...cited },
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
