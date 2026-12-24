import type { ReadingValue } from "@pe/host-contracts/agent";
import type { Line, LoadLine, Sizing, SizingUnit } from "@pe/sizing-contract/product";

type Values = Readonly<Record<string, ReadingValue>>;
type PerLoad<T> = Readonly<Record<LoadLine, T>>;
type Compared = SizingUnit["lines"][number];
export type Capacity = SizingUnit["choice"]["capacity"];
const METHODS = { average: "Average", peak: "Peak" } as const;
type Method = keyof typeof METHODS;

const sum = (values: readonly (number | null)[]) =>
  values.reduce<number | null>(
    (total, value) => (total === null || value === null ? null : total + value),
    0,
  );
const whole = (value: number | null) => (value === null ? null : Math.round(value));

export function systemLoads(values: Values, replaceCredit: boolean) {
  const at = (field: string) => {
    const value = values[field]?.value;
    return typeof value === "number" ? value : null;
  };
  const peak = values.CalculatedPeakMethodForSystem?.value;
  const method: Method | null = peak === true ? "peak" : peak === false ? "average" : null;
  const typed = at("MiscellaneousReturnLatentGain");
  const latentOf = (by: Method) => {
    const total = at(`CalculatedCoolingLatentLoad${METHODS[by]}`);
    if (!replaceCredit) return total;
    const others = sum([
      at(`CalculatedRoomsOnlyLatentGain${METHODS[by]}`),
      typed,
      at("MiscellaneousSupplyLatentGain"),
    ]);
    if (total === null || typed === null || others === null) return null;
    return total - Math.min(0, typed) - Math.max(0, total - others) / 2;
  };
  const cooling = (by: Method | null) => ({
    sensible: by && at(`CalculatedCoolingSensibleLoad${METHODS[by]}`),
    latent: by && latentOf(by),
  });
  const other: Method | null = method && (method === "peak" ? "average" : "peak");
  return {
    method,
    other,
    printed: { ...cooling(method), heating: at("CalculatedHeatingLoad") },
    otherwise: cooling(other),
    typedCredit: Math.min(0, typed ?? 0),
    noCredit: replaceCredit && method !== null && latentOf(method) === null,
    fields: [
      "CalculatedPeakMethodForSystem",
      ...(method
        ? [
            `CalculatedCoolingSensibleLoad${METHODS[method]}`,
            `CalculatedCoolingLatentLoad${METHODS[method]}`,
          ]
        : []),
      "CalculatedHeatingLoad",
      "MiscellaneousReturnLatentGain",
      ...(replaceCredit && method
        ? [`CalculatedRoomsOnlyLatentGain${METHODS[method]}`, "MiscellaneousSupplyLatentGain"]
        : []),
      "SummerOutdoorDryBulb",
      "SummerOutdoorWetBulb",
      "SummerIndoorDryBulb",
      "WinterOutdoorDryBulb",
    ].filter((field) => values[field] !== undefined),
  };
}
export type SystemLoads = ReturnType<typeof systemLoads>;

const counted = (values: readonly (number | null)[]) =>
  whole(sum(values.map((value) => value && Math.max(0, value))));

export function sizingLoads(
  systems: readonly SystemLoads[],
  overrides: Partial<PerLoad<number>> = {},
): Readonly<Record<Line, number | null>> {
  const of = (line: LoadLine) =>
    overrides[line] ??
    (systems.length ? counted(systems.map(({ printed }) => printed[line])) : null);
  const [sensible, latent] = [of("sensible"), of("latent")];
  return { sensible, latent, heating: of("heating"), totalCooling: sum([sensible, latent]) };
}

const totalCapacity = ({ sensible, latent }: Capacity) =>
  sensible === null || latent === null
    ? null
    : sensible === "none" && latent === "none"
      ? "none"
      : (sensible === "none" ? 0 : sensible) + (latent === "none" ? 0 : latent);

const ratio = (load: number | null, capacity: number | "none" | null) =>
  load && typeof capacity === "number" ? (capacity * 100) / load : null;

export function compareLine(
  line: Line,
  systems: readonly SystemLoads[],
  loads: Readonly<Record<Line, number | null>>,
  capacities: Capacity,
  { low, high }: Sizing["settings"]["limits"][Line],
): Pick<
  Compared,
  "line" | "printed" | "load" | "other" | "capacity" | "percent" | "short" | "limit"
> {
  const load = loads[line];
  const capacity = line === "totalCooling" ? totalCapacity(capacities) : capacities[line];
  const exact = ratio(load, capacity);
  const [method] = new Set(systems.map(({ other }) => other));
  const elsewhere =
    (line === "sensible" || line === "latent") && method
      ? counted(systems.map(({ otherwise }) => otherwise[line]))
      : null;
  const missing =
    line !== "totalCooling" && load !== null && typeof capacity === "number"
      ? Math.round(load - capacity)
      : 0;
  return {
    line,
    printed:
      line === "totalCooling" || !systems.length
        ? null
        : whole(sum(systems.map(({ printed }) => printed[line]))),
    load,
    other:
      elsewhere === null || elsewhere === load
        ? null
        : { method: method!, load: elsewhere, percent: whole(ratio(elsewhere, capacity)) },
    capacity,
    percent: whole(exact),
    short: missing > 0 ? missing : null,
    limit:
      exact === null
        ? null
        : low !== null && exact < low
          ? "below"
          : high !== null && exact > high
            ? "above"
            : low !== null && high !== null
              ? "within"
              : null,
  };
}

export function proposedSystem<S extends { readonly label: string }>(
  mark: string | null | undefined,
  systems: readonly S[],
): S | null {
  const word = mark?.trim();
  if (!word) return null;
  const named = new RegExp(`(?<![\\w-])${RegExp.escape(word)}(?![\\w-])`, "i");
  const found = systems.filter(({ label }) => named.test(label));
  return found.length === 1 ? found[0]! : null;
}
