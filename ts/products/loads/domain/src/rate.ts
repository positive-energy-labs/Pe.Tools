import type { TraceStep } from "@pe/loads-contract/report";

export interface Rate {
  readonly heating: number;
  readonly cooling: number;
  readonly trace: readonly TraceStep[];
}

export interface GlassRate extends Rate {
  readonly hourlyCooling: readonly number[];
}

export const step = (
  quantity: string,
  value: number,
  unit: string,
  basis: TraceStep["basis"],
  reference: string,
): TraceStep => ({ quantity, value, unit, basis, reference });
