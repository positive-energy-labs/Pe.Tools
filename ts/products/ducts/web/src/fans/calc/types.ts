import type { ListSearch } from "@pe/host-contracts/agent/list-search";
import { openFanCalcSchema } from "@pe/ducts-contract/product/fans";
import type { Immutable } from "@pe/host-contracts/agent";
import type { z } from "zod";
export type OpenCalc = Immutable<z.output<typeof openFanCalcSchema>>;
import type { Closer } from "./closer.ts";
import type { FanPort, CalcInputs } from "./model.ts";
import type { CalcBlocker } from "./tiers.ts";

export interface RosterProps {
  nameOf: (id: number) => string;
  address?: {
    search: ListSearch;
    sort: "name" | "";
    onChange(search: ListSearch, sort: "name" | ""): void;
  };
  roster: readonly FanPort[];
  picked?: readonly string[];
  open: (row: FanPort) => void;
  busy: boolean;
  loading: boolean;
}
export interface LedgerProps {
  sheet: OpenCalc | null;
  blockers: readonly CalcBlocker[];
  taken: readonly string[];
  inputs: CalcInputs | null;
  busy: boolean;
  loading: boolean;
  error: string | null;
  setFlow: (terminal: number, cfm: number | null) => Promise<unknown>;
  closerOf: (blocker: CalcBlocker, typed: number | null) => Closer;
  close: (closer: Closer) => void;
  closeMany: (closers: readonly Closer[]) => void | Promise<unknown>;
  focusedBlocker: string | null;
  focusBlocker: (id: string | null) => void;
}
