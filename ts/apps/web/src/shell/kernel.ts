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
import type { AdmissionArrival, AdmissionPort } from "./admission-port";
import {
  advanceAdmission,
  createAdmission,
  projectAdmissionEntry,
  type AdmissionState,
} from "./admission";
import { createAdmissionPlaceStore } from "./admission-store";
import { freezePage } from "./freeze-page";
import { parseTarget } from "#/route/target-codec";
import { soleUserDocument } from "#/workbench/sole-user-document";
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

const dockFloor = { pea: 140, tools: 420 };
const dock = split(
  "route-dock",
  {
    axis: "h",
    sized: "start",
    size: 400,
    minSize: dockFloor.pea,
    minOtherSize: dockFloor.tools,
    persist: "pe.peaWidth",
    rails: {
      start: { title: "pea", collapseBelow: dockFloor.pea },
      end: { title: "tools", collapseBelow: dockFloor.tools },
    },
  },
  pane("pea"),
  pane("tools"),
);

function solve(layout: GraphLayoutState, hasTool: boolean) {
  return {
    dock,
    panes: {
      ...layout,
      pea: { ...layout.pea, folded: hasTool && layout.pea?.folded === true },
      tools: { ...layout.tools, folded: layout.tools?.folded ?? !hasTool },
    },
    slots: [shellSlot("pane-body", "pea"), shellSlot("pane-body", "tools")],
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
  docked(hasTool: boolean): void;
  replacePlaces(places: ThreadTab[]): Promise<void>;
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
  savePlaces(places: ThreadTab[], basis: ShellBasis): Promise<ShellActResult>;
  saveFields?(act: Extract<ShellAct, { kind: "write-fields" }>): Promise<ShellActResult>;
  initialLayout?: GraphLayoutState;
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
  let hasTool = false;
  let layout = freezePage(options.initialLayout ?? {});
  let chrome: ChromeInput = { drawer: false, pinned: false, palette: false };
  let current: VersionedFrameView;
  let version = 0;
  let entry: Readonly<{ id: string }> = Object.freeze({ id: "" });

  const admissions = new Map<
    string,
    {
      state: AdmissionState;
      last: AdmissionArrival;
    }
  >();
  const lineage = () => {
    const frame = host.cut?.Inventory.outcome;
    return frame?.kind === "success"
      ? (inventoryKeys.safeParse(frame.value).data?.saveAs ?? [])
      : [];
  };
  const parkStore = createAdmissionPlaceStore(
    () => (host.fresh ? host.cut : null),
    options.saveFields,
  );
  function arrive(route: string, input: AdmissionArrival) {
    const saveAs = lineage();
    const record = admissions.get(route);
    const cut = { documents: [input.target], saveAs };
    if (record && record.state.cut.saveAs.length > saveAs.length) return undefined;
    const checkpoint =
      input.checkpoint && input.checkpoint.through <= saveAs.length ? input.checkpoint : undefined;
    if (!record) {
      const opened = createAdmission(
        { ...cut, parked: parkStore.memory(route) },
        { ...input, checkpoint },
      );
      const state = advanceAdmission(opened, { kind: "claim" });
      admissions.set(route, { state, last: input });
      parkStore.recordParks(route, opened, state);
      return state;
    }
    const before = record.state;
    const rekeyed = before.cut.saveAs.length !== saveAs.length;
    let state = advanceAdmission(before, {
      kind: "cut",
      cut: rekeyed ? { ...cut, parked: parkStore.memory(route) } : cut,
    });
    const postCut = state;
    const reached = state.entries[state.cursor];
    if (!reached) return undefined;
    if (reached.token !== input.token) {
      if (
        input.traversed ||
        checkpoint ||
        state.issued.has(input.token) ||
        input.position <= reached.position
      ) {
        state = advanceAdmission(state, {
          kind: "traverse",
          token: input.token,
          reached: { ...input, checkpoint },
        });
      } else {
        state = advanceAdmission(state, {
          kind: "request-push",
          address: input.address,
          picker: input.picker,
        });
        state = advanceAdmission(state, {
          kind: "settle-push",
          result: { kind: "pushed", token: input.token, position: input.position },
        });
      }
    } else if (
      record.last.address.pin !== input.address.pin &&
      input.address.pin === input.target.key &&
      reached.pin?.key !== input.address.pin
    ) {
      state = advanceAdmission(state, { kind: "pick", key: input.target.key });
    } else if (
      JSON.stringify(record.last.address.fields) !== JSON.stringify(input.address.fields) &&
      JSON.stringify(reached.fields) !== JSON.stringify(input.address.fields)
    ) {
      state = advanceAdmission(state, { kind: "replace-fields", fields: input.address.fields });
    }
    if (state.entries[state.cursor]?.token !== input.token) return undefined;
    state = advanceAdmission(state, { kind: "claim" });
    admissions.set(route, { state, last: input });
    parkStore.recordParks(route, postCut, state);
    return state;
  }

  function publish() {
    const next = Object.freeze<VersionedFrameView>({ version: ++version, [frameVersion]: true });
    current = next;
    views.set(
      next,
      Object.freeze({
        layout: freezePage(solve(layout, hasTool)),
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
      if (view !== current) return null;
      const key = parseTarget(pin);
      if (!key) return soleUserDocument(machine);
      const target = resolveTarget({
        needs: "document",
        key,
        inventory: machineInventory(machine ?? undefined),
        sole: null,
      });
      return target.kind === "resolved" ? { kind: "document", key } : null;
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
      if (hasTool === next) return;
      hasTool = next;
      layout = { ...layout, tools: { ...layout.tools, folded: !next } };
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
              (!options.saveFields && admissions.get(key)?.last.target.key === document))
            ? Object.freeze({ place: id, document })
            : null;
        },
        projectPin(history, raw) {
          const known =
            history?.checkpoint ??
            admissions.get(key)?.state.entries.find((entry) => entry.token === history?.token);
          const saveAs = lineage();
          if (!known || known.pin?.key !== raw || known.through > saveAs.length) return raw;
          return projectAdmissionEntry(known, saveAs).pin?.key ?? raw;
        },
        arrive(input) {
          return active() ? arrive(key, input) : undefined;
        },
        fit(read, fitted) {
          const record = admissions.get(key);
          if (!active() || !record) return undefined;
          const state = record.state;
          const accepted = new Map(
            Object.entries(fitted).map(([name, value]) => [name, new Set([value])]),
          );
          const next = advanceAdmission(state, {
            kind: "roster-ready",
            read,
            allowed: accepted,
            fitted,
          });
          record.state = next;
          parkStore.recordParks(key, state, next);
          return next;
        },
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
