import type { DocumentKey } from "@pe/agent-contracts";
import { createContext } from "react";

/** Place is the browser's named shelf. The document key is the stable Work address. */
type ShellWork = Readonly<{ place: string; document: DocumentKey }>;

export interface AdmissionPort {
  /** The currently reached entry, as minted by the router. */
  entry(): string;
  /** Whether this retained body may use the entry now. */
  current(): boolean;
  /** Capture an invocation at this entry and attachment basis. */
  capture(): () => boolean;
  /** The admitted Place this body is attached to: its device pose key, never a URL. */
  place(): string | null;
  /** Shell occupancy only. The route journal retains authority over persisted Work. */
  work(document: DocumentKey): ShellWork | null;
}

export const AdmissionScope = createContext<AdmissionPort | null>(null);
