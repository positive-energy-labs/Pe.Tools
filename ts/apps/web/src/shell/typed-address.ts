import type { AdmissionEntry } from "./admission";

type AddressHistory = "push" | "replace";

/** Application/router adapter. Search values are codec text, never router-decoded JSON. */
export interface AdmittedAddressPort {
  read(): URLSearchParams;
  /** Stable identity when this port navigates between entries. A synthetic address has one entry. */
  entry?(): string;
  historyEntry?(): {
    token: string;
    position: number;
    checkpoint?: AdmissionEntry;
    picker?: boolean;
  };
  checkpoint?(entry: AdmissionEntry): void;
  /** Changes on every address notification, including traversal between identical URLs. */
  revision?(): number;
  write(search: URLSearchParams, history: AddressHistory, picker?: boolean): void;
  /** `traversed`: the address was reached by Back or Forward, so the entry is not ours to rewrite. */
  subscribe(listener: (traversed?: boolean) => void): () => void;
}
