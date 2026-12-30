import { decisionSubject, uniqueIdSchema, type ReadingName } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { checkInputs, makeReadings, type ReadingRow } from "../src/readings/index.ts";
import { collectFeedDeps } from "../src/reads/feed-deps.ts";
import { Refused } from "../src/services.ts";
import { effectTest } from "./effect-test.ts";

const pump = decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("pump-1") });
const NAME: ReadingName = "pod.flow";
const declared = { fields: { flow: { label: "Flow", unit: "gpm", tolerance: 0.5 } } };
const row = (value: number, unit = "gpm"): ReadingRow => ({
  label: "Pump 1",
  values: { flow: { value, unit } },
});
const consume = (readings: ReturnType<typeof makeReadings>) =>
  collectFeedDeps(readings.consume(NAME, "model")).pipe(
    Effect.map(({ value, deps }) => {
      expect(deps).toEqual(["reading:pod.flow/model"]);
      return value;
    }),
  ) as Effect.Effect<any>;

effectTest("Any caller publishes and consumes by name, and whatever cannot be read says why", () =>
  Effect.gen(function* () {
    const readings = makeReadings();
    const basis = {
      inputs: [{ reading: NAME, subject: pump, values: { flow: { value: 10, unit: "gpm" } } }],
      covers: [],
      calc: "pod@1",
    };
    const check = () =>
      Effect.map(consume(readings), (read) => checkInputs(basis, new Map([[NAME, read]])));
    expect(yield* check()).toEqual({
      state: "cant-check",
      reason: "nothing on this computer publishes pod.flow",
    });

    let answer: Effect.Effect<{ rows: Map<typeof pump, ReadingRow> }, Refused> = Effect.succeed({
      rows: new Map([[pump, row(10.4)]]),
    });
    const withdraw = readings.publish(NAME, declared, () => Effect.suspend(() => answer));
    expect(readings.publishes(NAME)).toBe(true);
    expect(() => readings.publish(NAME, declared, () => answer)).toThrow("already published");
    expect(yield* check()).toEqual({ state: "unchanged" });

    answer = Effect.succeed({ rows: new Map([[pump, row(12)]]) });
    expect(yield* check()).toEqual({
      state: "changed",
      changes: [
        {
          label: "Pump 1",
          field: "Flow",
          recorded: { value: 10, unit: "gpm" },
          current: { value: 12, unit: "gpm" },
        },
      ],
    });
    for (const [next, reason] of [
      [Effect.succeed({ rows: new Map([[pump, row(10, "L/s")]]) }), "recorded in gpm"],
      [Effect.succeed({ rows: new Map([[pump, { label: "Pump 1", values: {} }]]) }), "field flow"],
      [Effect.succeed({ rows: new Map() }), "no longer has UniqueId:pump-1"],
      [
        Effect.fail(
          new Refused({
            next: { kind: "again" },
            problem: "read.timeout",
            status: 504,
            message: "timed out after 120s",
          }),
        ),
        "timed out after 120s",
      ],
    ] as const) {
      answer = next;
      expect(yield* check()).toMatchObject({
        state: "cant-check",
        reason: expect.stringContaining(reason),
      });
    }
    withdraw();
    expect(readings.publishes(NAME)).toBe(false);
    expect(yield* consume(readings)).toEqual({
      ok: false,
      reason: "nothing on this computer publishes pod.flow",
    });
    readings.publish(NAME, declared, () => answer);
    const [fan, coil] = ["fan-1", "coil-1"].map((key) =>
      decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse(key) }),
    ) as [typeof pump, typeof pump];
    const grouped = { ...basis, covers: [pump, fan] };
    const rows = new Map([[pump, row(10)]]);
    const reading = new Map([[NAME, { ok: true as const, declaration: declared, rows }]]);
    const member = (label: string, now: boolean) => ({
      label,
      field: "covered",
      recorded: { value: !now },
      current: { value: now },
    });
    expect(checkInputs(grouped, reading, [fan, pump])).toEqual({ state: "unchanged" });
    expect(checkInputs(grouped, reading)).toEqual({ state: "unchanged" });
    expect(checkInputs(grouped, reading, [coil, pump, fan])).toEqual({
      state: "changed",
      changes: [member(coil, true)],
    });
    expect(checkInputs(grouped, reading, [fan])).toEqual({
      state: "changed",
      changes: [member("Pump 1", false)],
    });
    expect(checkInputs({ ...grouped, inputs: [] }, reading, [fan, pump])).toMatchObject({
      state: "cant-check",
    });
    expect(checkInputs({ ...grouped, inputs: [] }, new Map(), [pump])).toEqual({
      state: "changed",
      changes: [member(fan, false)],
    });
    expect(checkInputs(undefined, new Map())).toMatchObject({ state: "cant-check" });
  }),
);
