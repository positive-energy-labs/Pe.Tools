import type { FansCalcEdits } from "@pe/fans-contract/product";
import type { ListSearch } from "@pe/host-contracts/agent/list-search";
import { openFanCalcSchema } from "@pe/fans-contract/fans-read";
import type { Immutable } from "@pe/host-contracts/agent";
import type { z } from "zod";
export type OpenCalc = Immutable<z.output<typeof openFanCalcSchema>>;
import type { Closer } from "./closer.ts";
import type { FanPort, CalcInputs } from "@pe/ducts-web/calc/model";
import type { CalcBlocker } from "./tiers.ts";

/** Presentation leaves receive only the data their own pane draws. */
export interface RosterProps {
  nameOf: (id: number) => string;
  /** The roster's search and sort live in the page address (`rosterSearch`, `rosterSort`). */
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
  subjectFor?: (id: number) => string;
  sheet: OpenCalc | null;
  blockers: readonly CalcBlocker[];
  taken: readonly string[];
  inputs: CalcInputs | null;
  busy: boolean;
  loading: boolean;
  error: string | null;
  changeInputs: (edits: FansCalcEdits) => void;
  closerOf: (blocker: CalcBlocker, typed: number | null) => Closer;
  close: (closer: Closer) => void;
  closeMany: (closers: readonly Closer[]) => void | Promise<unknown>;
  focusedBlocker: string | null;
  focusBlocker: (id: string | null) => void;
}
