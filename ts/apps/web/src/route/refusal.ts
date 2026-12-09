import type { RouteViewRefusalCode } from "@pe/host-contracts/agent";

/** The contract's list (`routeViewRefusalCodes`): a Page refusal reaches Pea unchanged. */
export type RefusalCode = RouteViewRefusalCode;

export interface Refusal {
  readonly code: RefusalCode;
  readonly message: string;
  /** Words written for Pea, not the person: drawn only behind a disclosure, never parsed. */
  readonly detail?: string;
  /** The cells it names; each draws the refusal itself, so the verb only tints (a cell-scope refusal). */
  readonly cells?: readonly string[];
}

export const refuse = (code: RefusalCode, message: string, detail?: string): Refusal =>
  detail === undefined ? { code, message } : { code, message, detail };
