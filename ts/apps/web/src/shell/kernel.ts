import {
  pane,
  documentKeySchema,
  documentLineageEventSchema,
  machineInventory,
  placesFileSchema,
  resolveCallTarget,
  resolveInventoryDocument,
  shellDomains,
  split,
  type ShellActResult,
  type ShellBasis,
  type ShellCut,
  type ThreadTab,
  type DocumentKey,
  type DocumentRequest,
  type ShellAct,
  type ExecutionTarget,
  type Machine,
  type TargetInventory,
  type TargetResolution,
} from "@pe/agent-contracts";
import { applyShellTransfer } from "@pe/runtime/resource-stream";
import { compareBasis } from "@pe/runtime/basis";
import { z } from "zod";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";
import type { GraphLayoutState } from "@pe/kit";
import type { AdmissionPort } from "./admission-port";
import { createAdmissionPlaceStore } from "./admission-store";
import { freezePage } from "./freeze-page";
import { parseTarget } from "#/route/target-codec";
import type { useRouteViewBridge } from "#/route/view-bridge";
import { refuse } from "#/route/refusal";

type SlotKind = "pane-body" | "picture" | "sheet" | "overlay";
export type ShellSlot<T = unknown> = Readonly<{ kind: SlotKind; body: T }>;

export function shellSlot<T>(kind: SlotKind, body: T): ShellSlot<T> {
  return Object.freeze({ kind, body });
}

const frameVersion: unique symbol = Symbol();
const reversal: unique symbol = Symbol();
const invocation: unique symbol = Symbol();
export type VersionedFrameView = Readonly<{ version: number; [frameVersion]: true }>;
export type ShellUndo = Readonly<{ [reversal]: true }>;
export type RouteInvocation = Readonly<{ [invocation]: true }>;
export type PlacePublication = Parameters<typeof useRouteViewBridge>[0];
type FrameDispatch = Readonly<{ kind: "applied"; undo?: ShellUndo } | { kind: "stale" }>;

type ChromeInput = Readonly<{ drawer: boolean; pinned: boolean; palette: boolean }>;
type FrameAct =
  | { kind: "layout"; value: GraphLayoutState }
  | { kind: "drawer" | "pinned" | "palette"; value: boolean };
type NativeBasis = Readonly<{ cut: ShellCut | null; fresh: boolean }>;
const inventoryKeys = z.object({
  documents: z.array(z.object({ key: documentKeySchema })),
  saveAs: z.array(documentLineageEventSchema).optional(),
});
type TargetInput = Readonly<{
  needs?: "session" | "project" | "family" | "document";
  seed?: { target?: ExecutionTarget };
  key: DocumentKey | null;
  sole: DocumentRequest | null;
  inventory: TargetInventory;
}>;

function resolveTarget({ needs, seed, key, sole, inventory }: TargetInput): TargetResolution {
  if (seed || !needs) return { kind: "resolved", target: seed?.target ?? { kind: "host" } };
  const result = key
    ? resolveInventoryDocument(key, inventory)
    : resolveCallTarget({ needs: "document" }, sole ? [sole] : [], inventory);
  if (result.kind !== "resolved" || result.target.kind !== "document") return result;
  const { ref, key: selected } = result.target;
  if (needs === "session")
    return { kind: "resolved", target: { kind: "session", session: ref.session } };
  const observed = inventory.kind === "ready" ? inventory.sessions[ref.session] : null;
  const document =
    observed?.kind === "ready" ? observed.values.find((row) => row.key === selected) : null;
  return (needs === "family" || needs === "project") && document?.kind !== needs
    ? { kind: "choose", reason: "wrong-document-kind" }
    : result;
}

export function readShellTarget(input: TargetInput): TargetResolution {
  return resolveTarget(input);
}

function soleCandidate(inventory: TargetInventory): DocumentRequest | null {
  if (inventory.kind !== "ready") return null;
  const sessions = Object.values(inventory.sessions);
  const only = sessions.length === 1 ? sessions[0] : undefined;
  const key = only?.kind === "ready" && only.values.length === 1 ? only.values[0]?.key : null;
  return key ? { kind: "document", key } : null;
}

export function readSoleTarget(
  machine: Machine | null,
  last: DocumentRequest | null,
  live?: TargetInventory,
) {
  const census = machineInventory(machine ?? undefined);
  const busy =
    census.kind !== "ready" ||
    Object.values(census.sessions).some((session) => session.kind !== "ready") ||
    (machine?.revit.sessions?.some(
      ({ row, attachment }) => "process" in row && row.process != null && attachment === null,
    ) ??
      false);
  const answered = live?.kind === "ready";
  const observed = answered ? live : census;
  const held = last && resolveInventoryDocument(last.key, observed);
  const keep = answered ? held?.kind !== "choose" : busy || held?.kind === "resolved";
  const request = last && keep ? last : answered || !busy ? soleCandidate(observed) : null;
  const bound = request && resolveInventoryDocument(request.key, observed);
  if (bound?.kind !== "resolved" || bound.target.kind !== "document") return { request, busy };
  const { session, openId } = bound.target.ref;
  const attached = [
    ...(machine?.revit.sessions ?? []).flatMap((row) => (row.attachment ? [row.attachment] : [])),
    ...(machine?.revit.unclassifiedAttachments ?? []),
  ].find((row) => row.session === session);
  const access = attached?.documents?.find((doc) => doc.openId === openId)?.access;
  return { request: access?.kind === "pea" ? null : request, busy };
}

export function readDraftTarget(pin: string | undefined, machine: Machine | null) {
  const key = parseTarget(pin);
  if (!key) return readSoleTarget(machine, null).request;
  const result = resolveInventoryDocument(key, machineInventory(machine ?? undefined));
  return result.kind === "resolved" ? { kind: "document" as const, key } : null;
}

function dockLayout(widthKey?: string, titles = ["Start", "End"]) {
  return split(
    "route-dock",
    {
      axis: "h",
      sized: "start",
      size: 400,
      minSize: 140,
      minOtherSize: 420,
      ...(widthKey ? { persist: widthKey } : {}),
      rails: {
        start: { title: titles[0] ?? "Start", collapseBelow: 140 },
        end: { title: titles[1] ?? "End", collapseBelow: 420 },
      },
    },
    pane("start"),
    pane("end"),
  );
}

function solve(
  dock: ReturnType<typeof dockLayout>,
  layout: GraphLayoutState,
  hasSecondary: boolean,
) {
  return {
    dock,
    panes: {
      ...layout,
      start: { ...layout.start, folded: hasSecondary && layout.start?.folded === true },
      end: { ...layout.end, folded: layout.end?.folded ?? !hasSecondary },
    },
    slots: [shellSlot("pane-body", "start"), shellSlot("pane-body", "end")],
  };
}

function computeChrome(input: ChromeInput, options: NativeBasis) {
  const outcome = options.cut?.Inventory.outcome;
  return {
    ...input,
    inventory: outcome ?? null,
    notice: outcome?.kind === "failure" ? outcome.error : null,
    fresh: options.fresh,
  };
}

export type ShellFrame = Readonly<{
  layout: ReturnType<typeof solve>;
  chrome: ReturnType<typeof computeChrome>;
  places: readonly ThreadTab[];
  ready: boolean;
  error: string | null;
  cut: ShellCut | null;
  focus: string | null;
}>;

export interface FrameHandle {
  view(): VersionedFrameView;
  subscribe(listener: () => void): () => void;
  read(view: VersionedFrameView): ShellFrame | undefined;
  target(view: VersionedFrameView, input: TargetInput): TargetResolution;
  draftTarget(
    view: VersionedFrameView,
    pin: string | undefined,
    machine: Machine | null,
  ): DocumentRequest | null;
  dispatch(view: VersionedFrameView, act: FrameAct): FrameDispatch;
  undo(receipt: ShellUndo): boolean;
}

export interface RouteHandle extends AdmissionPort {
  invocation(): RouteInvocation | null;
  accepts(token: RouteInvocation): boolean;
  publish(view: PlacePublication): void;
}

export interface RootHandle {
  offer(cut: ShellCut | null, fresh: boolean): void;
  reach(entry: string): void;
  focus(id: string | null): void;
  docked(hasSecondary: boolean): void;
  replacePlaces(places: ThreadTab[]): Promise<void>;
  attach(
    key: string,
    port: Pick<AdmissionPort, "entry" | "current"> & { localHistory?: object },
    place: () => string | null,
  ): RouteHandle;
  retire(route: RouteHandle): void;
  publications: Readonly<{
    read(): readonly { id: string; view: PlacePublication; current(): boolean }[];
    subscribe(listener: () => void): () => void;
  }>;
}

export function createShellKernel(options: {
  savePlaces(places: ThreadTab[], basis: ShellBasis): Promise<ShellActResult>;
  saveFields?(act: Extract<ShellAct, { kind: "write-fields" }>): Promise<ShellActResult>;
  initialLayout?: GraphLayoutState;
  dockWidthKey?: string;
  dockTitles?: string[];
}) {
  const identity = {};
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
  const undo = new WeakMap<ShellUndo, { at: VersionedFrameView; apply: () => void }>();
  let host: NativeBasis = { cut: null, fresh: false };
  let places: readonly ThreadTab[] = Object.freeze([]);
  let documents = new Set<DocumentKey>();
  let focus: string | null = null;
  let ready = false;
  let error: string | null = null;
  let saving = false;
  let hasSecondary = false;
  const dock = dockLayout(options.dockWidthKey, options.dockTitles);
  let layout = freezePage(options.initialLayout ?? {});
  let chrome: ChromeInput = { drawer: false, pinned: false, palette: false };
  let current: VersionedFrameView;
  let version = 0;
  let entry: Readonly<{ id: string }> = Object.freeze({ id: "" });

  const lineage = () => {
    const frame = host.cut?.Inventory.outcome;
    return frame?.kind === "success"
      ? (inventoryKeys.safeParse(frame.value).data?.saveAs ?? [])
      : [];
  };
  const parkStore = createAdmissionPlaceStore(
    () => (host.fresh ? host.cut : null),
    options.saveFields,
    lineage,
  );
  function publish() {
    const next = Object.freeze<VersionedFrameView>({ version: ++version, [frameVersion]: true });
    current = next;
    views.set(
      next,
      Object.freeze({
        layout: freezePage(solve(dock, layout, hasSecondary)),
        chrome: Object.freeze(computeChrome(chrome, host)),
        places,
        ready,
        error,
        cut: host.cut,
        focus,
      }),
    );
    emitRuntimeTrace(identity, (id) => ({
      kind: "kernel-frame",
      action: "publish",
      id: id(next),
      version: next.version,
    }));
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
    draftTarget(view, pin, machine) {
      return view === current ? readDraftTarget(pin, machine) : null;
    },
    dispatch(view, act) {
      const accepted = view === current;
      emitRuntimeTrace(identity, (id) => ({
        kind: "kernel-frame",
        action: "dispatch",
        id: id(view),
        version: view.version,
        accepted,
      }));
      if (!accepted) return { kind: "stale" };
      const prior = { layout, chrome };
      if (act.kind === "layout") layout = freezePage(act.value);
      else if (chrome[act.kind] === act.value) return { kind: "applied" };
      else chrome = { ...chrome, [act.kind]: act.value };
      const at = publish();
      if (act.kind === "layout") return { kind: "applied" };
      const receipt: ShellUndo = Object.freeze({ [reversal]: true });
      undo.set(receipt, {
        at,
        apply: () => {
          ({ layout, chrome } = prior);
          publish();
        },
      });
      emitRuntimeTrace(identity, (id) => ({
        kind: "kernel-frame",
        action: "receipt",
        id: id(receipt),
        version: at.version,
      }));
      return { kind: "applied", undo: receipt };
    },
    undo(receipt) {
      const act = undo.get(receipt);
      undo.delete(receipt);
      const accepted = act?.at === current;
      emitRuntimeTrace(identity, (id) => ({
        kind: "kernel-frame",
        action: "undo",
        id: id(receipt),
        accepted,
      }));
      if (!accepted || !act) return false;
      act.apply();
      return true;
    },
  });

  const root: RootHandle = Object.freeze<RootHandle>({
    reach(next) {
      if (entry.id === next) return;
      entry = Object.freeze({ id: next });
      publish();
    },
    offer(cut, fresh) {
      const priorLineage = lineage().length;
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
      const inventory = host.cut?.Inventory.outcome;
      const observed =
        host.fresh && inventory?.kind === "success"
          ? inventoryKeys.safeParse(inventory.value).data
          : undefined;
      if (host.fresh) parkStore.rekeyPending(lineage().slice(priorLineage));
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
      void parkStore.flushFields();
    },
    focus(id) {
      if (focus === id) return;
      focus = id;
      publish();
    },
    docked(next) {
      if (hasSecondary === next) return;
      hasSecondary = next;
      layout = { ...layout, end: { ...layout.end, folded: !next } };
      publish();
    },
    async replacePlaces(next) {
      const basis = host.cut?.Places.basis;
      if (!ready || !basis) throw Error("Places are not available from the host yet.");
      if (saving) throw Error("A Places update is still pending.");
      saving = true;
      try {
        const result = await options.savePlaces(freezePage(next), basis);
        if (result.kind === "refused") throw Error(`Places update refused (${result.reason}).`);
      } finally {
        saving = false;
      }
    },
    attach(key, port, place) {
      const { localHistory } = port;
      const tickets = new WeakMap<
        RouteInvocation,
        { reached: typeof entry; entry: string; basis: NativeBasis }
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
            (documents.has(document) ||
              (!options.saveFields && parkStore.target(key, localHistory) === document))
            ? Object.freeze({ place: id, document })
            : null;
        },
        projectPin: (history, raw) => parkStore.pin(key, history, raw, localHistory),
        arrive: (input) => (active() ? parkStore.arrive(key, input, localHistory) : undefined),
        fit: (read, fitted) =>
          active() ? parkStore.fit(key, read, fitted, localHistory) : undefined,
        invocation() {
          if (!active()) return null;
          const token: RouteInvocation = Object.freeze({ [invocation]: true });
          tickets.set(token, { reached: entry, entry: port.entry(), basis: host });
          return token;
        },
        accepts(token) {
          const ticket = tickets.get(token);
          return (
            active() &&
            ticket?.reached === entry &&
            ticket.entry === port.entry() &&
            ticket.basis === host
          );
        },
        publish(view) {
          if (!active() || view.route !== key) return;
          const current = route.capture();
          const apply: PlacePublication["apply"] = (patch) =>
            current()
              ? view.apply(patch)
              : { ok: false, refusal: refuse("not-ready", "The Place or its basis changed") };
          const owned = Object.freeze({
            ...view,
            page: freezePage(view.page),
            context: freezePage(view.context),
            facts: freezePage(view.facts),
            apply,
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
