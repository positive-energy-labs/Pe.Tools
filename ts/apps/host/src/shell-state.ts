import { isDeepStrictEqual } from "node:util";
import type {
  DocumentActTarget,
  DocumentKey,
  DocumentLineageEvent,
  OpenFence,
  PlacesFile,
  ThreadHead,
  NavigationThread,
} from "@pe/agent-contracts";
import {
  shellActReads,
  shellDomains,
  type ShellAct,
  type ShellActRefusal,
  type ShellActResult,
  type ShellRuns,
  shellWorkSchema,
  type ShellDispatchFence,
  type ShellDomain,
  type ShellFrame,
  type ShellTransfer,
  type ShellVector,
} from "../../../packages/agent-contracts/src/shell-state.ts";
import type { z } from "zod";
import { basis, compareBasis, type ReadingOutcome } from "@pe/runtime/basis";
import { moveFields, moveTab, placeUrl } from "./shell-lineage.ts";
import { emitRuntimeTrace, type ShellLineageOutcome } from "@pe/runtime/trace-port";

export type ShellRoster = Readonly<{
  documents: readonly { readonly key: DocumentKey; readonly fence: OpenFence | null }[];
  sessions: unknown;
  lineage: readonly DocumentLineageEvent[];
}>;
type Threads = {
  heads: readonly { readonly id: string; readonly head?: ThreadHead }[];
  selected: string | null;
  directory?: readonly NavigationThread[];
};
type Shared = {
  places: PlacesFile;
  delivered: ShellRuns["delivered"];
  seen: ShellRuns["seen"];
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
  Work: ReadingOutcome<z.infer<typeof shellWorkSchema>, string>;
  Runs: ReadingOutcome<ShellRuns, string>;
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
};

type MoveLineage = (
  moves: readonly DocumentLineageEvent[],
  finish: (heads: Threads["heads"]) => void,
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
  Work: read("Work"),
  Runs: read("Runs"),
  Threads: read("Threads"),
});

function cutOf(frame: <D extends ShellDomain>(domain: D) => HostFrame<D>): HostCut {
  return Object.freeze({
    Machine: frame("Machine"),
    Inventory: frame("Inventory"),
    Places: frame("Places"),
    Work: frame("Work"),
    Runs: frame("Runs"),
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

// What an Inventory read fences on. `sessions` is a Revit sample, so a read holds across it.
const inventoryIdentity = ({ Inventory: { outcome } }: HostCut) =>
  outcome.kind === "success" && [outcome.value.documents, outcome.value.saveAs];
type Subscriber = {
  send: (transfer: ShellTransfer) => void;
  ready: boolean;
  pending: ShellTransfer[];
};

export function createShellState({ incarnation, initial, persist }: Options) {
  let shared = immutable(initial);
  let sequence = 0;
  let applyingLineage = false;
  const start = basis(incarnation, 0, 0);
  let bases: ShellVector = immutable(entries(() => start));
  let inventoryFloor = start;
  const outcomes: Required<Update> = {
    Machine: { kind: "failure", error: "Machine has not published" },
    Inventory: { kind: "failure", error: "Inventory has not published" },
    Places: ok(shared.places),
    Work: { kind: "failure", error: "Work census has not published" },
    Runs: ok({
      rows: [],
      delivered: shared.delivered,
      seen: shared.seen,
      delivery: { tray: false, looking: [] },
    }),
    Threads: ok({ heads: [], selected: shared.selected }),
  };
  let cut = cutOf((domain) => makeFrame(domain, bases, outcomes[domain]));
  const subscribers = new Set<Subscriber>();
  const trace = {};
  const lineageTrace = (outcome: ShellLineageOutcome) =>
    emitRuntimeTrace(trace, () => ({ kind: "shell-lineage", applying: false, outcome }));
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
        // The failed send lost a transfer: resync this subscriber from a full cut, once now and
        // again on the next commit if it still throws. Only its own release removes it.
        subscriber.pending.splice(0, subscriber.pending.length, full());
        try {
          drain(subscriber);
        } catch {}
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
    if (applyingLineage && events.length) {
      applyingLineage = false;
      lineageTrace({ kind: "commit" });
    }
    if (!changed.length) return bases;
    if (roll || !isDeepStrictEqual(inventoryIdentity(nextCut), inventoryIdentity(cut)))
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
  function target(key: DocumentKey) {
    const matches = inventory().filter((document) => document.key === key);
    return matches.length === 1 ? undefined : refuse(matches.length ? "ambiguous" : "closed");
  }
  // The published roster must still hold the exact open; dispatch.ts beforeWrite checks the live one.
  function fenced({ key, fence }: DocumentActTarget) {
    const published = inventory().find((document) => document.key === key)?.fence;
    return target(key) ?? (isDeepStrictEqual(fence, published) ? undefined : refuse("stale-fence"));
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
      case "see": {
        const runs = value(cut.Runs.outcome);
        const records = new Map(Object.entries(shared[act.mark]));
        for (const { id, revision } of act.items) {
          if (!runs.rows.some((row) => row.key === id && row.revision === revision))
            return refuse("missing");
          if ((records.get(id) ?? -1) >= revision) return refuse("stale-revision");
          records.set(id, revision);
        }
        const mark = { [act.mark]: Object.fromEntries(records) };
        return {
          kind: "committed",
          bases: commit({ Runs: ok({ ...runs, ...mark }) }, { ...shared, ...mark }),
        };
      }
    }
  }
  return {
    full,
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
    project(
      heads: Threads["heads"],
      projection: Pick<Update, "Work" | "Machine"> & {
        rows: ShellRuns["rows"];
        delivery: ShellRuns["delivery"];
        directory: readonly NavigationThread[];
      },
    ) {
      const targets = (entries: Threads["heads"]) =>
        entries.map(({ id, head }) => [id, head?.targets]);
      const moved = !isDeepStrictEqual(targets(value(cut.Threads.outcome).heads), targets(heads));
      const { Machine, Work, rows, delivery, directory } = projection;
      commit({
        Machine:
          Machine ??
          (moved && cut.Machine.outcome.kind === "success"
            ? { kind: "failure", error: "Machine census is awaiting the current thread targets" }
            : undefined),
        Work,
        Threads: ok({ heads, selected: shared.selected, directory }),
        Runs: ok({
          rows: moved ? rows.filter((row) => Machine || !row.key.startsWith("machine:")) : rows,
          delivered: shared.delivered,
          seen: shared.seen,
          delivery,
        }),
      });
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
      const install = (heads: Threads["heads"] | undefined) => {
        const inventoryMoved = !isDeepStrictEqual(inventory, cut.Inventory.outcome);
        const runs = value(cut.Runs.outcome);
        const dependent = inventoryMoved
          ? ok({
              ...runs,
              rows: runs.rows.filter(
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
        commit(
          {
            Machine: machine,
            Inventory: inventory,
            Places: ok(places),
            Runs: dependent,
            Work:
              inventoryMoved && cut.Work.outcome.kind === "success"
                ? { kind: "failure", error: "Work census is awaiting the current inventory" }
                : undefined,
            Threads: heads ? ok({ ...value(cut.Threads.outcome), heads }) : undefined,
          },
          next,
          applied,
          roll,
        );
      };
      if (!moves.length) return install(undefined);
      if (!relocate) throw Error("Save As lineage requires its durable store move");
      applyingLineage = true;
      emitRuntimeTrace(trace, () => ({ kind: "shell-lineage", applying: true }));
      let installed = false;
      try {
        await relocate(moves, (heads) => {
          if (installed) throw Error("Lineage published more than once");
          install(heads);
          installed = true;
        });
        if (!installed) {
          applyingLineage = false;
          lineageTrace({ kind: "abort", reason: "unpublished" });
          throw Error("Lineage store move did not publish the roster");
        }
      } catch (error) {
        if (applyingLineage) lineageTrace({ kind: "abort", reason: "move" });
        throw error;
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
      return { target, reads: { Inventory: bases.Inventory } };
    },
    dispatch<T>(fence: ShellDispatchFence, send: () => T): T | ShellActRefusal {
      const refusal =
        check("native", fence.reads) ??
        fenced(fence.target) ??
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
