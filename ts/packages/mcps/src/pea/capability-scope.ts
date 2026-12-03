import type { Capability } from "@pe/agent-contracts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type {
  CapabilityContent,
  ListedRows,
  NativeRows,
  RevitCommandListing,
} from "./capabilities.ts";

export type PageBinding = { pointer: string | null; bridgeSessionId: string };
export type ScopedPages = ListedRows & PageBinding;
export type Sample<T> = { value: T; at: number };
export type Source<T> = {
  wanted: number;
  settled: number;
  sample?: Sample<T>;
  flight?: Promise<void>;
  /** Model edits no landed read has seen: the first of the burst and the latest. */
  edited?: { first: number; last: number };
};

export type Parts = {
  native: Source<NativeRows>;
  content: Source<CapabilityContent>;
  pages: Source<ScopedPages | undefined>;
  revit: Source<RevitCommandListing>;
};
export type Entry = {
  scope: HostSessionScope;
  parts: Parts;
  readers: Map<object, () => void>;
  uses: number;
  routeRevision?: string;
  projection?: {
    native: NativeRows | undefined;
    content: CapabilityContent;
    pages: readonly Capability[] | undefined;
    checkingPages: boolean;
    availabilityKnown: boolean;
    routes: string;
    rows: Capability[];
  };
  timer?: ReturnType<typeof setInterval>;
};
export const source = <T>(): Source<T> => ({ wanted: 0, settled: -1 });
export const ready = { state: "ready" } as const;
export const unknown = (reason: string) => ({ state: "unknown", reason }) as const;
export const emptyContent: CapabilityContent = { packages: [], skills: [], diagnostics: [] };
export const noRibbon = (reason: string): RevitCommandListing => ({
  rows: [],
  status: unknown(reason),
});
export const targetRequired =
  "Select a Revit session and document to discover document capabilities.";
export const hasCatalogTarget = (scope: HostSessionScope) =>
  Boolean(scope.documentKey && (scope.bridgeSessionId || scope.session));
export const scopeKey = (scope: HostSessionScope) =>
  JSON.stringify([scope.bridgeSessionId, scope.documentKey, scope.documentFence, scope.session]);

export function inSession(entry: Entry, sessionId: string): boolean {
  const { native, revit, pages } = entry.parts;
  const attachments = [
    entry.scope.bridgeSessionId,
    native.sample?.value.bridgeSessionId,
    revit.sample?.value.bridgeSessionId,
    pages.sample?.value?.bridgeSessionId,
  ];
  return (
    attachments.includes(sessionId) || attachments.every((attachment) => attachment === undefined)
  );
}
