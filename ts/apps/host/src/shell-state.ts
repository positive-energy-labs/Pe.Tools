import { isDeepStrictEqual } from "node:util";
import type {
  DocumentActTarget,
  DocumentKey,
  DocumentLineageEvent,
  OpenFence,
  ThreadHead,
} from "@pe/agent-contracts";
import {
  shellActReads,
  shellDomains,
  type ShellAct,
  type ShellActRefusal,
  type ShellActResult,
  type ShellAttention,
  type ShellDispatchFence,
  type ShellDomain,
  type ShellFrame,
  type ShellTransfer,
  type ShellVector,
} from "../../../packages/agent-contracts/src/shell-state.ts";
import { basis, compareBasis, type ReadingOutcome } from "@pe/runtime/basis";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";
import type { PlacesFile } from "@pe/agent-contracts";

export type ShellRoster = Readonly<{
  documents: readonly {
    readonly key: DocumentKey;
    readonly fence: OpenFence | null;
  }[];
  sessions: unknown;
  lineage: readonly DocumentLineageEvent[];
}>;
type Threads = {
  heads: readonly { readonly id: string; readonly head?: ThreadHead }[];
  selected: string | null;
};
type Shared = {
  places: PlacesFile;
  disposition: ShellAttention["disposition"];
  selected: string | null;
  lineage: Readonly<Record<string, number>>;
  lineageThrough?: Readonly<Record<string, number>>;
  saveAs?: readonly DocumentLineageEvent[];
  fieldOrder?: Readonly<Record<string, Readonly<Record<string, number>>>>;
};
type Update = Partial<{
  Machine: ReadingOutcome<unknown, string>;
  Inventory: ReadingOutcome<
    Omit<ShellRoster, "lineage"> & { saveAs: readonly DocumentLineageEvent[] },
    string
  >;
  Places: ReadingOutcome<PlacesFile, string>;
  Attention: ReadingOutcome<ShellAttention, string>;
  Threads: ReadingOutcome<Threads, string>;
}>;
type HostFrame<D extends ShellDomain> = Omit<ShellFrame, "domain" | "outcome"> & {
  domain: D;
  outcome: Required<Update>[D];
};
type HostCut = { readonly [D in ShellDomain]: HostFrame<D> };
type Options = {
  incarnation: number;
  initial: Shared;
  persist: (state: Shared) => void;
  now: () => number;
};

type MoveLineage = (
  moves: readonly DocumentLineageEvent[],
  finish: (heads?: Threads["heads"]) => void,
) => void | Promise<void>;

const ok = <T>(value: T) => ({ kind: "success", value }) as const;
const refuse = (reason: ShellActRefusal["reason"]): ShellActRefusal => ({
  kind: "refused",
  reason,
});
const entries = <T>(read: (domain: ShellDomain) => T) => ({
  Machine: read("Machine"),
  Inventory: read("Inventory"),
  Places: read("Places"),
  Attention: read("Attention"),
  Threads: read("Threads"),
});

function cutOf(frame: <D extends ShellDomain>(domain: D) => HostFrame<D>): HostCut {
  return Object.freeze({
    Machine: frame("Machine"),
    Inventory: frame("Inventory"),
    Places: frame("Places"),
    Attention: frame("Attention"),
    Threads: frame("Threads"),
  });
}

function makeFrame<D extends ShellDomain>(
  domain: D,
  vector: ShellVector,
  outcome: Required<Update>[D],
): HostFrame<D> {
  return immutable({ domain, basis: vector[domain], vector, outcome });
}

function value<T>(outcome: ReadingOutcome<T, string>): T {
  if (outcome.kind === "failure") throw Error(outcome.error);
  return outcome.value;
}

function placeUrl(link: string) {
  if (!link.startsWith("/") || link.startsWith("//")) return null;
  const url = URL.parse(link, "https://place.invalid");
  return url?.origin === "https://place.invalid" ? url : null;
}

function moveTab(link: string, from: DocumentKey, to: DocumentKey) {
  const url = placeUrl(link);
  if (url?.searchParams.get("target") !== from) return link;
  const params = url.search
    .slice(1)
    .split("&")
    .map((part) =>
      new URLSearchParams(part).has("target") ? "target=" + encodeURIComponent(to) : part,
    );
  return url.pathname + "?" + params.join("&") + url.hash;
}

// Own the published postimage, including nested arrays and records the source may later mutate.
const immutable = <T>(value: T): T => {
  const copy = structuredClone(value);
  function freeze(node: unknown) {
    if (node === null || typeof node !== "object" || Object.isFrozen(node)) return;
    for (const child of Object.values(node)) freeze(child);
    Object.freeze(node);
  }
  freeze(copy);
  return copy;
};

/**
 * The part of an Inventory reading an act fences on: which documents are open, under which
 * lifetimes, and the Save As chain. `sessions` is a Revit sample (active view, change revision)
 * that readers see and no act depends on.
 */
const inventoryIdentity = (outcome: Required<Update>["Inventory"]) =>
  outcome.kind === "success"
    ? {
        documents: outcome.value.documents.map(({ key, fence }) => ({ key, fence })),
        saveAs: outcome.value.saveAs,
      }
    : null;

type BridgeMessage = {
  readonly sessionId: string;
  readonly kind: string;
  readonly openDocumentIds?: readonly string[];
};

/**
 * Which bridge messages could have moved a document lifetime since the roster was last ingested.
 * A state-sync that repeats its session's open lifetimes is a sample, so it leaves native sends alone.
 * A Save As keeps its open lifetime; the dispatcher checks that exact fence against live state.
 */
export function createLifetimeWatch() {
  const lifetimes = new Map<string, string>();
  let moved = false;
  let since = new WeakSet<object>();
  return {
    note(message: BridgeMessage) {
      const lifetime =
        message.kind === "state-sync" && message.openDocumentIds
          ? JSON.stringify(message.openDocumentIds)
          : undefined;
      if (lifetime === undefined || lifetimes.get(message.sessionId) !== lifetime) {
        moved = true;
        since = new WeakSet();
      }
      if (lifetime === undefined) lifetimes.delete(message.sessionId);
      else lifetimes.set(message.sessionId, lifetime);
      since.add(message);
    },
    /** True while the last ingested message predates the latest lifetime move. */
    unseen: (ingested: object | undefined) => moved && !(ingested && since.has(ingested)),
  };
}

type Subscriber = {
  send: (transfer: ShellTransfer) => void;
  ready: boolean;
  pending: ShellTransfer[];
};

function moveFields(
  fields: PlacesFile["fields"],
  order: NonNullable<Shared["fieldOrder"]>,
  from: DocumentKey,
  to: DocumentKey,
) {
  const slots = new Map(Object.entries(fields));
  const source = slots.get(from);
  if (!source) return { fields, order };
  const stamps = new Map(Object.entries(order));
  const sourceStamps = new Map(Object.entries(stamps.get(from) ?? {}));
  const destinationStamps = new Map(Object.entries(stamps.get(to) ?? {}));
  const destination = slots.get(to);
  const merged = new Map(Object.entries(destination?.value ?? {}));
  for (const [field, fieldValue] of Object.entries(source.value)) {
    const written = sourceStamps.get(field) ?? 0;
    if (merged.has(field) && written <= (destinationStamps.get(field) ?? 0)) continue;
    merged.set(field, fieldValue);
    destinationStamps.set(field, written);
  }
  slots.delete(from);
  stamps.delete(from);
  slots.set(
    to,
    destination
      ? { revision: destination.revision + 1, value: Object.fromEntries(merged) }
      : source,
  );
  stamps.set(to, Object.fromEntries(destinationStamps));
  return { fields: Object.fromEntries(slots), order: Object.fromEntries(stamps) };
}

export function createShellState({ incarnation, initial, persist, now }: Options) {
  let shared = immutable(initial);
  let sequence = 0;
  let applyingLineage = false;
  const start = basis(incarnation, 0, 0);
  let bases: ShellVector = immutable(entries(() => start));
  // The Inventory basis at which identity last moved. Only `commit` advances it.
  let inventoryFloor = start;
  const outcomes: Required<Update> = {
    Machine: { kind: "failure", error: "Machine has not published" },
    Inventory: { kind: "failure", error: "Inventory has not published" },
    Places: ok(shared.places),
    Attention: ok({ rows: [], disposition: shared.disposition }),
    Threads: ok({ heads: [], selected: shared.selected }),
  };
  let cut = cutOf((domain) => makeFrame(domain, bases, outcomes[domain]));
  const subscribers = new Set<Subscriber>();
  const trace = {};
  const full = (): ShellTransfer =>
    immutable({
      kind: "full",
      sequence,
      frames: shellDomains.map((d) => cut[d]),
    });
  const deliver = (subscriber: Subscriber, transfer: ShellTransfer) => {
    emitRuntimeTrace(trace, (id) => ({
      kind: "shell-delivery",
      subscriber: id(subscriber),
      transfer,
    }));
    subscriber.send(transfer);
  };
  const publish = (transfer: ShellTransfer) => {
    for (const subscriber of subscribers) {
      // A send may synchronously acquire another reading or trigger a write.
      const queued = subscriber.pending;
      if (queued.length >= 32) queued.splice(0, queued.length, full());
      else queued.push(transfer);
    }
    for (const subscriber of subscribers) {
      try {
        drain(subscriber);
      } catch {
        subscribers.delete(subscriber);
      }
    }
  };
  const drain = (subscriber: Subscriber) => {
    if (!subscriber.ready) return;
    subscriber.ready = false;
    try {
      while (subscribers.has(subscriber)) {
        const next = subscriber.pending.shift();
        if (!next) break;
        deliver(subscriber, next);
      }
    } finally {
      subscriber.ready = true;
    }
  };

  function commit(
    update: Update,
    next = shared,
    events: readonly DocumentLineageEvent[] = [],
    roll = false,
  ) {
    const changed = shellDomains.filter(
      (d) => roll || (update[d] !== undefined && !isDeepStrictEqual(update[d], cut[d].outcome)),
    );
    const committedBases = changed.length
      ? immutable(
          entries((d) => {
            const current = bases[d];
            return roll
              ? basis(current.incarnation, current.epoch + 1, 0)
              : changed.includes(d)
                ? basis(current.incarnation, current.epoch, current.rev + 1)
                : current;
          }),
        )
      : bases;
    const nextCut = cutOf((domain) =>
      changed.includes(domain)
        ? makeFrame(domain, committedBases, update[domain] ?? cut[domain].outcome)
        : cut[domain],
    );
    if (next !== shared) {
      next = immutable(next);
      persist(next);
      shared = next;
    }
    if (!changed.length) return bases;
    if (
      changed.includes("Inventory") &&
      (roll ||
        !isDeepStrictEqual(
          inventoryIdentity(nextCut.Inventory.outcome),
          inventoryIdentity(cut.Inventory.outcome),
        ))
    )
      inventoryFloor = committedBases.Inventory;
    bases = committedBases;
    cut = nextCut;
    const transfer = immutable({
      kind: roll ? "full" : "delta",
      sequence: ++sequence,
      frames: changed.map((domain) => nextCut[domain]),
    } as const);
    emitRuntimeTrace(trace, () => ({
      kind: "shell-commit",
      transfer,
      bases: committedBases,
      lineage: events,
    }));
    publish(transfer);
    return committedBases;
  }

  function check(kind: keyof typeof shellActReads, reads: Partial<ShellVector>) {
    const required: readonly ShellDomain[] = shellActReads[kind];
    if (Object.keys(reads).length !== required.length || required.some((d) => !reads[d]))
      return refuse("read-set");
    if (
      required.some((d) => {
        const stamp = reads[d];
        // Inventory publishes samples too, so its read holds from the last identity move on.
        const floor = d === "Inventory" ? inventoryFloor : bases[d];
        return !stamp || compareBasis(stamp, bases[d]) > 0 || compareBasis(stamp, floor) < 0;
      })
    )
      return refuse("stale-basis");
    return undefined;
  }

  function inventory() {
    const value = cut.Inventory.outcome;
    return value.kind === "success" ? value.value.documents : [];
  }
  function target(key: DocumentKey, fence?: OpenFence) {
    const matches = inventory().filter((document) => document.key === key);
    if (matches.length !== 1) return refuse(matches.length ? "ambiguous" : "closed");
    if (fence && !isDeepStrictEqual(fence, matches[0]?.fence)) return refuse("stale-fence");
    return undefined;
  }
  function keepSavedTargets(tabs: PlacesFile["places"]) {
    const journal = shared.saveAs;
    if (!journal?.length) return tabs;
    const earlier = new Map(shared.places.places.map((tab) => [tab.id, tab]));
    const openKeys = new Set<string>(inventory().map(({ key }) => key));
    return tabs.map((tab) => {
      const saved = earlier.get(tab.id);
      if (saved?.route !== tab.route || saved.link === tab.link) return tab;
      const kept = placeUrl(saved.link)?.searchParams.get("target");
      let key = placeUrl(tab.link)?.searchParams.get("target");
      if (!kept || !key || key === kept || openKeys.has(key)) return tab;

      // A browser can read the new Places basis before its URL adopts the Save As.
      // Keep the new Page edits and project the retired pin up to this Place's committed key.
      let link = tab.link;
      for (const move of journal) {
        if (move.fromKey !== key) continue;
        link = moveTab(link, move.fromKey, move.toKey);
        key = move.toKey;
        if (key === kept) return { ...tab, link };
      }
      return tab;
    });
  }
  function apply(act: ShellAct): ShellActResult {
    const stale = check(act.kind, act.reads);
    if (stale) return stale;
    if (applyingLineage)
      return (act.kind === "write-fields" ? target(act.key) : undefined) ?? refuse("stale-basis");
    switch (act.kind) {
      case "replace-tabs": {
        const places = { ...shared.places, places: keepSavedTargets(act.places) };
        return { kind: "committed", bases: commit({ Places: ok(places) }, { ...shared, places }) };
      }
      case "write-fields": {
        const invalid = act.park ? undefined : target(act.key);
        if (invalid) return invalid;
        const fields = shared.places.fields;
        const current = Object.hasOwn(fields, act.key) ? fields[act.key] : undefined;
        if ((current?.revision ?? 0) !== act.expected) return refuse("stale-revision");
        const order = new Map(Object.entries(shared.fieldOrder ?? {}));
        const prior = new Map(Object.entries(order.get(act.key) ?? {}));
        let newest = 0;
        for (const stamps of order.values())
          for (const stamp of Object.values(stamps)) newest = Math.max(newest, stamp);
        const wrote = new Set(act.wrote ?? []);
        const previous = new Map(Object.entries(current?.value ?? {}));
        order.set(
          act.key,
          Object.fromEntries(
            Object.entries(act.fields).map(([field, value]) => [
              field,
              wrote.has(field) ||
              !previous.has(field) ||
              !isDeepStrictEqual(previous.get(field), value)
                ? newest + 1
                : (prior.get(field) ?? 0),
            ]),
          ),
        );
        const places = {
          ...shared.places,
          fields: {
            ...fields,
            [act.key]: { revision: act.expected + 1, value: act.fields },
          },
        };
        return {
          kind: "committed",
          bases: commit(
            { Places: ok(places) },
            { ...shared, places, fieldOrder: Object.fromEntries(order) },
          ),
        };
      }
      case "select-thread": {
        const threads = value(cut.Threads.outcome);
        if (act.thread !== null && !threads.heads.some((head) => head.id === act.thread))
          return refuse("missing");
        return {
          kind: "committed",
          bases: commit(
            { Threads: ok({ ...threads, selected: act.thread }) },
            { ...shared, selected: act.thread },
          ),
        };
      }
      case "dispose-notice": {
        const attention = value(cut.Attention.outcome);
        const records = new Map(Object.entries(shared.disposition));
        const until = now() + 3_600_000;
        for (const { id, revision } of act.items) {
          if (!attention.rows.some((row) => row.key === id && row.revision === revision))
            return refuse("missing");
          const previous = records.get(id);
          if (previous?.kind === "ack" && previous.revision >= revision)
            return refuse("stale-revision");
          records.delete(id);
          records.set(
            id,
            act.disposition === "ack"
              ? { kind: "ack", revision }
              : { kind: "snooze", revision, until },
          );
        }
        const disposition = Object.fromEntries([...records].slice(-200));
        return {
          kind: "committed",
          bases: commit(
            { Attention: ok({ ...attention, disposition }) },
            { ...shared, disposition },
          ),
        };
      }
    }
  }
  return {
    full,
    lifetimes: createLifetimeWatch(),
    read: () => cut,
    matches(reads: Partial<ShellVector>) {
      return shellDomains.every((domain) => {
        const stamp = reads[domain];
        return !stamp || compareBasis(stamp, bases[domain]) === 0;
      });
    },
    subscribe(send: Subscriber["send"]) {
      const subscriber: Subscriber = { send, ready: true, pending: [full()] };
      subscribers.add(subscriber);
      try {
        drain(subscriber);
      } catch (error) {
        subscribers.delete(subscriber);
        throw error;
      }
      return () => {
        subscribers.delete(subscriber);
      };
    },
    update(update: Pick<Update, "Machine" | "Inventory">) {
      commit(update);
    },
    project(heads: Threads["heads"], rows: ShellAttention["rows"], machine?: Update["Machine"]) {
      const targets = (entries: Threads["heads"]) =>
        entries.map(({ id, head }) => [id, head?.targets]);
      const moved = !isDeepStrictEqual(targets(value(cut.Threads.outcome).heads), targets(heads));
      const rest = moved
        ? rows.filter(
            (row) => !row.key.startsWith("work:") && (machine || !row.key.startsWith("machine:")),
          )
        : rows;
      commit({
        Machine:
          machine ??
          (moved && cut.Machine.outcome.kind === "success"
            ? { kind: "failure", error: "Machine census is awaiting the current thread targets" }
            : undefined),
        Threads: ok({ heads, selected: shared.selected }),
        Attention: ok({ rows: rest, disposition: shared.disposition }),
      });
      return rest;
    },
    async ingest(
      { documents, sessions, lineage }: ShellRoster,
      relocate?: MoveLineage,
      roll = false,
    ) {
      if (applyingLineage) throw Error("A Save As lineage move is already pending");
      let places = shared.places;
      let fieldOrder = shared.fieldOrder ?? {};
      const watermark = new Map(Object.entries(shared.lineage));
      const through = new Map(Object.entries(shared.lineageThrough ?? {}));
      let advanced = false;
      const applied: DocumentLineageEvent[] = [];
      const moves: DocumentLineageEvent[] = [];
      for (const event of immutable(lineage).toSorted(
        (a, b) => a.incarnationId.localeCompare(b.incarnationId) || a.seq - b.seq,
      )) {
        const sequence = through.get(event.incarnationId) ?? 0;
        const known = watermark.get(event.lineageId);
        if (known === event.seq && event.seq <= sequence) continue;
        // The SDK numbers every event from 1 in an incarnation. An unseen roster row is fine;
        // a missing event would leave the sequence incomplete. Validate before opening any store.
        if (known !== undefined || event.seq !== sequence + 1)
          throw Error(
            `Document lineage sequence gap or conflict in ${event.incarnationId}: expected ${sequence + 1}, received ${event.seq}`,
          );
        through.set(event.incarnationId, event.seq);
        advanced = true;
        watermark.set(event.lineageId, event.seq);
        applied.push(event);
        if (event.kind !== "save-as" || event.fromKey === event.toKey) continue;
        const { fromKey, toKey } = event;
        moves.push(event);
        const parked = moveFields(places.fields, fieldOrder, fromKey, toKey);
        fieldOrder = parked.order;
        places = {
          places: places.places.map((tab) => ({ ...tab, link: moveTab(tab.link, fromKey, toKey) })),
          fields: parked.fields,
        };
      }
      // Persist appends in host commit order, which also orders saves across SDK incarnations.
      const saveAs = [...(shared.saveAs ?? []), ...moves];
      const inventory = ok({ documents, sessions, saveAs });
      const install = (heads?: Threads["heads"]) => {
        const inventoryMoved = !isDeepStrictEqual(inventory, cut.Inventory.outcome);
        const attention = cut.Attention.outcome;
        const dependent =
          inventoryMoved && attention.kind === "success"
            ? ok({
                ...attention.value,
                rows: attention.value.rows.filter(
                  (row) => !row.key.startsWith("work:") && !row.key.startsWith("machine:"),
                ),
              })
            : undefined;
        const machine =
          inventoryMoved && cut.Machine.outcome.kind === "success"
            ? {
                kind: "failure" as const,
                error: "Machine census is awaiting the current inventory",
              }
            : undefined;
        const next = advanced
          ? {
              ...shared,
              places,
              lineage: Object.fromEntries(watermark),
              lineageThrough: Object.fromEntries(through),
              saveAs,
              fieldOrder,
            }
          : shared;
        applyingLineage = false;
        commit(
          {
            Machine: machine,
            Inventory: inventory,
            Places: ok(places),
            Attention: dependent,
            Threads: heads ? ok({ heads, selected: shared.selected }) : undefined,
          },
          next,
          applied,
          roll,
        );
      };
      if (!moves.length) return install();
      if (!relocate) throw Error("Save As lineage requires its durable store move");
      applyingLineage = true;
      let installed = false;
      try {
        await relocate(moves, (heads) => {
          if (installed) throw Error("Lineage published more than once");
          install(heads);
          installed = true;
        });
        if (!installed) throw Error("Lineage store move did not publish the roster");
      } finally {
        applyingLineage = false;
      }
    },
    act(act: ShellAct) {
      const before = bases;
      const result = apply(act);
      emitRuntimeTrace(trace, () => ({ kind: "shell-act", act, before, result }));
      return result;
    },
    captureDispatch(target: DocumentActTarget): ShellDispatchFence {
      return { target, reads: { Inventory: bases.Inventory, Places: bases.Places } };
    },
    dispatch<T>(fence: ShellDispatchFence, send: () => T): T | ShellActRefusal {
      const refusal =
        check("native", fence.reads) ??
        target(fence.target.key, fence.target.fence) ??
        (applyingLineage ? refuse("stale-basis") : undefined);
      emitRuntimeTrace(trace, () => ({
        kind: "shell-dispatch",
        fence,
        bases,
        outcome: refusal ?? { kind: "dispatched" },
      }));
      return refusal ?? send();
    },
  };
}
export type ShellState = ReturnType<typeof createShellState>;
