import { describe, expect, it } from "vite-plus/test";
import { compareLine, proposedSystem, sizingLoads, systemLoads, type Capacity } from "./compare.ts";

const values = (over: Record<string, number | boolean> = {}) =>
  Object.fromEntries(
    Object.entries({
      CalculatedPeakMethodForSystem: false,
      CalculatedCoolingSensibleLoadAverage: 10_000,
      CalculatedCoolingLatentLoadAverage: 2_000,
      CalculatedCoolingSensibleLoadPeak: 13_000,
      CalculatedCoolingLatentLoadPeak: 2_500,
      CalculatedRoomsOnlyLatentGainAverage: 1_500,
      CalculatedRoomsOnlyLatentGainPeak: 1_500,
      CalculatedHeatingLoad: 20_000,
      MiscellaneousReturnLatentGain: 0,
      MiscellaneousSupplyLatentGain: 0,
      ...over,
    }).map(([field, value]) => [field, { value }]),
  );
const blank = { low: null, high: null };
const compare = (
  systems: ReturnType<typeof systemLoads>[],
  capacity: Capacity,
  limits: { low: number | null; high: number | null } = blank,
) => {
  const loads = sizingLoads(systems);
  return Object.fromEntries(
    (["sensible", "latent", "heating", "totalCooling"] as const).map((line) => [
      line,
      compareLine(line, systems, loads, capacity, limits),
    ]),
  );
};

describe("equipment compared with a load report", () => {
  it("names a latent shortfall that total cooling hides", () => {
    const lines = compare([systemLoads(values(), false)], {
      sensible: 12_500,
      latent: 1_500,
      heating: 21_000,
    });
    expect(lines.totalCooling).toMatchObject({ load: 12_000, capacity: 14_000, percent: 117 });
    expect(lines.totalCooling!.short).toBeNull();
    expect(lines.latent).toMatchObject({ percent: 75, short: 500 });
    expect(lines.sensible!.short).toBeNull();
  });

  it("gives no verdict without limits, and one limit alone never says within", () => {
    const system = [systemLoads(values(), false)];
    const capacity = { sensible: 11_000, latent: 2_200, heating: 22_000 };
    const verdicts = (limits: typeof blank | { low: number | null; high: number | null }) =>
      Object.values(compare(system, capacity, limits)).map(({ limit }) => limit);
    expect(verdicts(blank)).toEqual([null, null, null, null]);
    expect(verdicts({ low: 100, high: null })).toEqual([null, null, null, null]);
    expect(verdicts({ low: 100, high: 115 })).toEqual(Array(4).fill("within"));
    expect(verdicts({ low: 111, high: null })).toEqual(Array(4).fill("below"));
    expect(verdicts({ low: null, high: 109 })).toEqual(Array(4).fill("above"));
  });

  it("prints a negative latent load as it is and counts it as zero", () => {
    const system = systemLoads(values({ CalculatedCoolingLatentLoadAverage: -300 }), false);
    const { latent, totalCooling } = compare([system, systemLoads(values(), false)], {
      sensible: 25_000,
      latent: 2_000,
      heating: 45_000,
    });
    expect(system.printed.latent).toBe(-300);
    expect(latent).toMatchObject({ load: 2_000, printed: 1_700, short: null });
    expect(totalCooling!.load).toBe(22_000);
    expect(
      compare([system], { sensible: 12_000, latent: 0, heating: 22_000 }).latent,
    ).toMatchObject({ load: 0, percent: null, short: null });
  });

  it("replaces a typed return-air credit instead of adding to it", () => {
    const typed = values({
      CalculatedCoolingLatentLoadAverage: 1_700,
      CalculatedRoomsOnlyLatentGainAverage: 1_500,
      MiscellaneousReturnLatentGain: -400,
      MiscellaneousSupplyLatentGain: 0,
    });
    expect(systemLoads(typed, false)).toMatchObject({
      printed: { latent: 1_700 },
      typedCredit: -400,
    });
    expect(systemLoads(typed, true).printed.latent).toBe(1_700 + 400 - 600 / 2);
    const { CalculatedRoomsOnlyLatentGainAverage: _gone, ...without } = typed;
    expect(systemLoads(without, true)).toMatchObject({ printed: { latent: null }, noCredit: true });
  });

  it("uses the method the report flags and shows the other beneath it", () => {
    const system = systemLoads(values({ CalculatedPeakMethodForSystem: true }), false);
    const { sensible, heating } = compare([system], {
      sensible: 12_000,
      latent: 3_000,
      heating: 20_000,
    });
    expect(sensible).toMatchObject({
      load: 13_000,
      short: 1_000,
      other: { method: "average", load: 10_000, percent: 120 },
    });
    expect(heating!.other).toBeNull();
  });

  it("proposes a system only when one label holds the whole mark", () => {
    const systems = ["1 AHU-1", "10 AHU-10", "3 FC-3", "4 FC-3"].map((label) => ({ label }));
    expect(proposedSystem("AHU-1", systems)).toBe(systems[0]);
    expect(proposedSystem("ahu-10", systems)).toBe(systems[1]);
    expect(proposedSystem("FC-3", systems)).toBeNull();
    expect(proposedSystem("AHU", systems)).toBeNull();
    expect(proposedSystem("", systems)).toBeNull();
  });
});
