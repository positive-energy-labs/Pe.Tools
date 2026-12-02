import { windowKeys, type Address, type ExecutionTarget } from "@pe/agent-contracts";
import {
  captureVisit,
  replaceAddress,
  type AddressHistory,
  type Visit,
} from "#/route/address-transport";
import type { AdmissionPort } from "./admission-port";

/** A field move: each named field's codec text, or null to clear it. */
export type FieldPatch = Readonly<Record<string, string | null>>;

/**
 * Where a typed page reads and moves its fields. Search values are codec text, never
 * router-decoded JSON. A Place's port reads the host's row; Pea's dock and a page with no Place
 * read their own address.
 */
export interface AdmittedAddressPort {
  /** The page's fields with its `target` and `work`, plus the window keys it is viewed with. */
  read(): URLSearchParams;
  /** The person's (or Pea's) field move. The one write that saves a Place (`patch-place`). */
  patch(fields: FieldPatch): void;
  /** A move of the window keys only (`at`, `compare`, ...): it replaces the entry, never a save. */
  view(search: URLSearchParams, visit?: Visit): void;
  subscribe(listener: () => void): () => void;
  ownLease?: boolean;
}

export type PlaceInput = Readonly<{
  address: AdmittedAddressPort;
  fixture: string | null;
  target: ExecutionTarget | null;
  work: Readonly<{ address: Address | null }>;
  custody: Readonly<{ current(): boolean }>;
  recordedPage?: Readonly<Record<string, unknown>>;
  history?: import("./history.ts").HistorySnapshot;
  readOnly?: boolean;
  publicationInstance?: string;
}> &
  Readonly<{ admission: AdmissionPort } | { admission: null }>;

/** `search` with `patch` applied. */
export function patched(search: URLSearchParams, patch: FieldPatch) {
  const next = new URLSearchParams(search);
  for (const [name, value] of Object.entries(patch))
    if (value === null) next.delete(name);
    else next.set(name, value);
  return next;
}

/** `search` keeping only the window keys of `view`. */
export function withView(search: URLSearchParams, view: URLSearchParams) {
  const next = new URLSearchParams(search);
  for (const key of windowKeys) {
    next.delete(key);
    for (const value of view.getAll(key)) next.append(key, value);
  }
  return next;
}

/** The href a write of `search` lands on: the entry's path and hash, `search`'s query. */
function admittedHref(at: { pathname: string; hash: string }, search: URLSearchParams) {
  const query = search.toString();
  return `${at.pathname}${query ? `?${query}` : ""}${at.hash}`;
}

/**
 * A page with no Place (chat's own page, a route mounted outside the desk) keeps its fields in the
 * router's address. A field or window-key move replaces the entry: Back never undoes one.
 */
export function admittedRouterAddress(history: AddressHistory): AdmittedAddressPort {
  const search = () => new URLSearchParams(history.location.search);
  return {
    read: search,
    patch: (fields) =>
      replaceAddress(
        captureVisit(history),
        history,
        admittedHref(history.location, patched(search(), fields)),
        history.location.state,
      ),
    view: (next, visit = captureVisit(history)) =>
      replaceAddress(
        visit,
        history,
        admittedHref(history.location, withView(search(), next)),
        history.location.state,
      ),
    subscribe: (listener) => history.subscribe(() => listener()),
  };
}
