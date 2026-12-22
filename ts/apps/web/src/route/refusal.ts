import type { RouteViewRefusalCode } from "@pe/host-contracts/agent";

export type RefusalCode = RouteViewRefusalCode;

export interface Refusal {
  readonly code: RefusalCode;
  readonly message: string;
  readonly detail?: string;
  readonly cells?: readonly string[];
}

export const refuse = (code: RefusalCode, message: string, detail?: string): Refusal =>
  detail === undefined ? { code, message } : { code, message, detail };
