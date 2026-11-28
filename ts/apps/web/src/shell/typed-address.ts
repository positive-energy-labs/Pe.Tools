import type { Address, DocumentRef, ExecutionTarget } from "@pe/agent-contracts";
import type { AdmissionPort } from "./admission-port";
import { routerEntryToken, type EntryHistory } from "./router-entry-history";
import type { AdmissionEntry } from "./admission";

type AddressHistory = "push" | "replace";

/** Application/router adapter. Search values are codec text, never router-decoded JSON. */
export interface AdmittedAddressPort {
  read(): URLSearchParams;
  ownLease?: boolean;
  /** Stable identity of the current entry. A synthetic address has one entry. */
  historyEntry(): {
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

export type PlaceInput = Readonly<{
  address: AdmittedAddressPort;
  fixture: string | null;
  target: ExecutionTarget | null;
  work: Readonly<{ address: Address | null; open: DocumentRef | null }>;
  custody: Readonly<{ current(): boolean }>;
  recordedPage?: Readonly<Record<string, unknown>>;
  history?: import("./history.ts").HistorySnapshot;
  readOnly?: boolean;
  publicationInstance?: string;
}> &
  Readonly<{ admission: AdmissionPort } | { admission: null }>;

/** The href an admitted write of `search` lands on: the entry's path and hash, `search`'s query. */
export function admittedHref(at: { pathname: string; hash: string }, search: URLSearchParams) {
  const query = search.toString();
  return `${at.pathname}${query ? `?${query}` : ""}${at.hash}`;
}

/** The router's existing history is the only URL owner; writes also notify Back/Forward listeners. */
export function admittedRouterAddress(history: EntryHistory): AdmittedAddressPort {
  return {
    read: () => new URLSearchParams(history.location.search),
    historyEntry: () => {
      const state = history.location.state;
      const entry = routerEntryToken(state);
      return {
        token: entry.id,
        position: state.__TSR_index,
        checkpoint: entry.admission,
        picker: "__peDocumentPick" in state && state.__peDocumentPick === true,
      };
    },
    checkpoint: (entry) => history.recordAdmission?.(entry),
    write(search, mode, picker) {
      // Carry the entry's state: a dropped route-tab tag left the tab without custody until re-render.
      history[mode](admittedHref(history.location, search), {
        ...history.location.state,
        __peDocumentPick: picker === true,
      });
    },
    subscribe: (listener) =>
      history.subscribe(({ action }) => listener(/^(BACK|FORWARD|GO)$/.test(action.type))),
  };
}
