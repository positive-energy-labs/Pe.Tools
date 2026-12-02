import {
  documentKeySchema,
  placesFileSchema,
  locateInventoryDocument,
  resolveInventoryDocument,
  shellDomains,
  type ShellActResult,
  type ShellCut,
  type PlaceAct,
  type PlaceCommit,
  type Place,
  type DocumentKey,
  type ExecutionTarget,
  type TargetInventory,
  type TargetResolution,
} from "@pe/agent-contracts";
import { applyShellTransfer } from "@pe/runtime/resource-stream";
import { compareBasis } from "@pe/runtime/basis";
import { z } from "zod";
import type { AdmissionPort } from "./admission-port";
import { freezePage } from "./freeze-page";
import type { useRouteViewBridge } from "#/route/view-bridge";

type SlotKind = "pane-body" | "picture" | "sheet" | "overlay";
export type ShellSlot<T = unknown> = Readonly<{ kind: SlotKind; body: T }>;

export function shellSlot<T>(kind: SlotKind, body: T): ShellSlot<T> {
  return Object.freeze({ kind, body });
}

const frameVersion: unique symbol = Symbol();
const invocation: unique symbol = Symbol();
export type VersionedFrameView = Readonly<{ version: number; [frameVersion]: true }>;
export type RouteInvocation = Readonly<{ [invocation]: true }>;
export type PlacePublication = Parameters<typeof useRouteViewBridge>[0] & {
  verbs?: readonly { id: string; label: string; refusal: string | null; open(): void }[];
};
type NativeBasis = Readonly<{ cut: ShellCut | null; fresh: boolean }>;
const inventoryKeys = z.object({
  documents: z.array(z.object({ key: documentKeySchema })),
});
type TargetInput = Readonly<{
  needs?: "session" | "project" | "family" | "document";
  seed?: { target?: ExecutionTarget };
  key: DocumentKey | null;
  inventory: TargetInventory;
}>;

function resolveTarget({ needs, seed, key, inventory }: TargetInput): TargetResolution {
  if (seed || !needs) return { kind: "resolved", target: seed?.target ?? { kind: "host" } };
  if (!key) return { kind: "choose", reason: "missing" };
  const result = resolveInventoryDocument(key, inventory);
  if (result.kind !== "resolved" || result.target.kind !== "document") return result;
  // The session is the one roster row that holds the key; resolution already refused a duplicate.
  const located = locateInventoryDocument(result.target.key, inventory);
  if (needs === "session")
    return located
      ? { kind: "resolved", target: { kind: "session", session: located.session } }
      : { kind: "choose", reason: "document-closed" };
  const document = located?.doc;
  return (needs === "family" || needs === "project") && document?.kind !== needs
    ? { kind: "choose", reason: "wrong-document-kind" }
    : result;
}

export type ShellFrame = Readonly<{
  places: readonly Place[];
  ready: boolean;
  error: string | null;
  cut: ShellCut | null;
}>;

export interface FrameHandle {
  view(): VersionedFrameView;
  subscribe(listener: () => void): () => void;
  read(view: VersionedFrameView): ShellFrame | undefined;
  target(view: VersionedFrameView, input: TargetInput): TargetResolution;
}

export interface RouteHandle extends AdmissionPort {
  invocation(): RouteInvocation | null;
  accepts(token: RouteInvocation): boolean;
  publish(view: PlacePublication): void;
}

export interface RootHandle {
  placeTicket(signal: AbortSignal): Promise<import("@pe/agent-contracts").PlaceOpenTicket>;
  offer(cut: ShellCut | null, fresh: boolean): void;
  reach(entry: string): void;
  actPlace(
    act: PlaceAct,
    signal?: AbortSignal,
  ): Promise<PlaceCommit | Extract<ShellActResult, { kind: "refused" }>>;
  attach(
    key: string,
    port: Pick<AdmissionPort, "entry" | "current">,
    place: () => string | null,
  ): RouteHandle;
  retire(route: RouteHandle): void;
  publications: Readonly<{
    read(): readonly { id: string; view: PlacePublication; current(): boolean }[];
    subscribe(listener: () => void): () => void;
  }>;
}

export function createShellKernel(options: {
  sendPlace(act: PlaceAct, signal?: AbortSignal): Promise<ShellActResult>;
  placeTicket?: RootHandle["placeTicket"];
  /** A fixture shell admits Work on the document its route admitted, outside the host roster. */
  fixtureDocuments?: boolean;
}) {
  const listeners = new Set<() => void>();
  const views = new WeakMap<VersionedFrameView, ShellFrame>();
  const leases = new WeakSet<RouteHandle>();
  const routeViews = new Map<RouteHandle, ReturnType<RootHandle["publications"]["read"]>[number]>();
  const routeListeners = new Set<() => void>();
  let published: ReturnType<RootHandle["publications"]["read"]> = [];
  const publishRoutes = () => {
    published = [...routeViews.values()];
    for (const listener of routeListeners) listener();
  };
  let host: NativeBasis = { cut: null, fresh: false };
  let fixtureTicket = 0;
  const fixtureStart = crypto.randomUUID();
  let admissionBasis = {};
  let places: readonly Place[] = Object.freeze([]);
  let documents = new Set<DocumentKey>();
  let ready = false;
  let error: string | null = null;
  let current: VersionedFrameView;
  let version = 0;
  let entry: Readonly<{ id: string }> = Object.freeze({ id: "" });

  function publish() {
    const next = Object.freeze<VersionedFrameView>({ version: ++version, [frameVersion]: true });
    current = next;
    views.set(
      next,
      Object.freeze({
        places,
        ready,
        error,
        cut: host.cut,
      }),
    );
    for (const listener of listeners) listener();
    return next;
  }
  publish();

  const frame: FrameHandle = Object.freeze<FrameHandle>({
    view: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: (view) => views.get(view),
    target(view, input) {
      return view === current ? resolveTarget(input) : { kind: "checking" };
    },
  });

  const root: RootHandle = Object.freeze<RootHandle>({
    reach(next) {
      if (entry.id === next) return;
      entry = Object.freeze({ id: next });
      publish();
    },
    offer(cut, fresh) {
      const previous = host;
      if (fresh && cut) {
        const newer =
          !host.cut ||
          shellDomains.some((domain) => {
            const prior = host.cut?.[domain];
            return prior && compareBasis(cut[domain].basis, prior.basis) > 0;
          });
        if (newer) {
          const validated = applyShellTransfer(host.cut && { sequence: 0, cut: host.cut }, {
            kind: "full",
            sequence: 0,
            frames: shellDomains.map((domain) => cut[domain]),
          });
          if (
            !validated ||
            !shellDomains.every(
              (domain) =>
                cut[domain].basis.incarnation === cut.Inventory.basis.incarnation &&
                cut[domain].basis.epoch === cut.Inventory.basis.epoch,
            )
          )
            return;
          host = { cut: freezePage(validated.cut), fresh: host.fresh };
        } else {
          if (
            shellDomains.some((domain) => {
              const prior = host.cut?.[domain];
              return prior && compareBasis(cut[domain].basis, prior.basis) < 0;
            })
          )
            return;
          if (host.fresh) return;
        }
      } else if (!host.fresh) return;
      host = { cut: host.cut, fresh: fresh && cut !== null };
      // Register and Machine refreshes do not change the Place's read set.
      if (
        previous.fresh !== host.fresh ||
        (["Inventory", "Places"] as const).some((domain) => {
          const before = previous.cut?.[domain].basis;
          const after = host.cut?.[domain].basis;
          return before && after ? compareBasis(before, after) !== 0 : before !== after;
        })
      )
        admissionBasis = {};
      const inventory = host.cut?.Inventory.outcome;
      const observed =
        host.fresh && inventory?.kind === "success"
          ? inventoryKeys.safeParse(inventory.value).data
          : undefined;
      documents = new Set(observed?.documents.map(({ key }) => key));
      const outcome = host.cut?.Places.outcome;
      const parsed = outcome?.kind === "success" ? placesFileSchema.safeParse(outcome.value) : null;
      if (parsed?.success) places = freezePage(parsed.data.places);
      ready = Boolean(host.fresh && parsed?.success);
      error =
        outcome?.kind === "failure"
          ? outcome.error
          : parsed && !parsed.success
            ? "Host Places do not decode."
            : null;
      publish();
    },
    placeTicket:
      options.placeTicket ??
      (async () => ({
        hostStart: host.cut?.Places.hostStart ?? fixtureStart,
        ticket: ++fixtureTicket,
      })),
    async actPlace(act, signal) {
      // An open with a host incarnation can replay while the stream catches up.
      if (!ready && act.kind !== "open-place")
        throw Error("Places are not available from the host yet.");
      const result = await options.sendPlace(act, signal);
      if (result.kind === "committed") throw Error("The host did not return a Places receipt.");
      return result;
    },
    attach(key, port, place) {
      const tickets = new WeakMap<
        RouteInvocation,
        { reached: typeof entry; entry: string; basis: object }
      >();
      const active = () =>
        leases.has(route) && entry.id !== "" && port.current() && port.entry() === entry.id;
      const id = crypto.randomUUID();
      const route: RouteHandle = Object.freeze<RouteHandle>({
        entry: port.entry,
        current: active,
        capture() {
          const ticket = route.invocation();
          return () => ticket !== null && route.accepts(ticket);
        },
        work(document) {
          const id = place();
          return active() &&
            id &&
            // A fixture's documents are its own: no host roster names them.
            (documents.has(document) || options.fixtureDocuments === true)
            ? Object.freeze({ place: id, document })
            : null;
        },
        place,
        invocation() {
          if (!active()) return null;
          const token: RouteInvocation = Object.freeze({ [invocation]: true });
          tickets.set(token, { reached: entry, entry: port.entry(), basis: admissionBasis });
          return token;
        },
        accepts(token) {
          const ticket = tickets.get(token);
          return (
            active() &&
            ticket?.reached === entry &&
            ticket.entry === port.entry() &&
            ticket.basis === admissionBasis
          );
        },
        publish(view) {
          if (!active() || view.route !== key) return;
          const current = route.capture();
          const owned = Object.freeze({
            ...view,
            page: freezePage(view.page),
            context: freezePage(view.context),
            facts: freezePage(view.facts),
            verbs: view.verbs?.map((verb) => ({
              ...verb,
              open: () => {
                if (current()) verb.open();
              },
            })),
          });
          routeViews.set(route, { id, view: owned, current: active });
          publishRoutes();
        },
      });
      leases.add(route);
      return route;
    },
    retire(route) {
      leases.delete(route);
      if (routeViews.delete(route)) publishRoutes();
    },
    publications: Object.freeze<RootHandle["publications"]>({
      read: () => published,
      subscribe(listener) {
        routeListeners.add(listener);
        return () => {
          routeListeners.delete(listener);
        };
      },
    }),
  });
  return { frame, root };
}
