import type { DocumentKey } from "@pe/agent-contracts";
import { createContext } from "react";

/** Place is the browser's named shelf. The document key is the stable Work address. */
export type ShellWork = Readonly<{ place: string; document: DocumentKey }>;

export interface AdmissionPort {
  /** The currently reached entry, as minted by the router. */
  entry(): string;
  /** Whether this retained body may use the entry now. */
  current(): boolean;
  /** Capture an invocation at this entry and attachment basis. */
  capture(): () => boolean;
  /** Shell occupancy only. The route journal retains authority over persisted Work. */
  work(document: DocumentKey): ShellWork | null;
}

export const AdmissionScope = createContext<AdmissionPort | null>(null);
