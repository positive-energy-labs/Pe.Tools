import type { DuctsInputs } from "@pe/ducts-contract/duct-inputs";
import { stableFanKey } from "../../calc/model.ts";
import type {
  DuctsRosterResponse,
  DuctsCalcResponse,
  FittingPricing,
} from "@pe/ducts-contract/fans/calc-read";
import type { Immutable } from "@pe/host-contracts/agent";

export { stableFanKey };

export type FanPort = DuctsRosterResponse["rows"][number];

export type Detail<K extends DuctsCalcResponse["kind"]> = Immutable<
  Extract<DuctsCalcResponse, { kind: K }>
>;

export const pressure = (value: number | null | undefined) =>
  value == null ? "—" : value.toFixed(4);

export const rosterOrder = (rows: readonly FanPort[]) =>
  [...rows].sort((a, b) => {
    const rank = (row: FanPort) =>
      (row.blockerCount ?? 0) > 0 ? 0 : row.complete !== undefined ? 1 : 2;

    return (
      rank(a) - rank(b) ||
      (b.blockerCount ?? 0) - (a.blockerCount ?? 0) ||
      a.mark.localeCompare(b.mark) ||
      a.unitId - b.unitId ||
      a.portIndex - b.portIndex
    );
  });

type Labelled = { mark: string; uniqueId: string; portIndex: number } & Partial<
  Pick<FanPort, "level" | "system">
>;
/** A duplicate mark is told apart by where it is (level, then system), else by its order; never by its key. */
export const fanLabel = (fan: Labelled, rows: readonly Labelled[]) => {
  const twins = rows.filter((row) => row.mark === fan.mark && row.uniqueId !== fan.uniqueId);
  const where = (["level", "system"] as const).find(
    (key) => fan[key] && twins.every((row) => row[key] !== fan[key]),
  );
  const units = [...new Set([fan, ...twins].map((row) => row.uniqueId))].sort();
  const place = !twins.length
    ? ""
    : where
      ? ` · ${fan[where]}`
      : ` (${units.indexOf(fan.uniqueId) + 1} of ${units.length})`;
  return `${fan.mark}${place} / port ${fan.portIndex}`;
};

export type CalcInputs = Immutable<DuctsInputs>;
export type CalcFitting = Immutable<FittingPricing>;

export const TIERS = ["taken", "accept", "preview"] as const;
export type Tier = (typeof TIERS)[number];
