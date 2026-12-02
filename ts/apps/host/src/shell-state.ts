import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { StateUnavailable } from "@pe/host-contracts/kinds";
import type {
  DocumentActTarget,
  DocumentKey,
  DocumentLineageEvent,
  OpenFence,
  PlacesFile,
  NavigationThread,
} from "@pe/agent-contracts";
import {
  shellActReads,
  shellDomains,
  type ShellAct,
  type OpenPlaceAct,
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
import { placesFileSchema } from "@pe/agent-contracts";
import { basis, compareBasis, type ReadingOutcome } from "@pe/runtime/basis";
import { applyPlaceIntent, type AdmittedRoutes } from "@pe/agent-contracts";
import { emitRuntimeTrace, type ShellLineageOutcome } from "@pe/runtime/trace-port";
import * as unread from "./replies.ts";

export type ShellRoster = Readonly<{
  documents: readonly { readonly key: DocumentKey; readonly fence: OpenFence | null }[];
  sessions: unknown;
  lineage: readonly DocumentLineageEvent[];
}>;
type Threads = {
  selected: string | null;
  directory: readonly NavigationThread[];
};
type Shared = {
  places: PlacesFile;
  seen: ShellRuns["seen"];
  /** Each chat's unread and read replies (`replies.ts`), and when this machine began keeping them. */
  replies: unread.Replies;
  since: number;
  selected: string | null;
  lineage: Readonly<Record<string, number>>;
  lineageThrough?: Readonly<Record<string, number>>;
  saveAs?: readonly DocumentLineageEvent[];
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
  load?: () => Shared;
  persist: (state: Shared, previous: Shared) => void;
  admittedRoutes?: AdmittedRoutes;
  now?: () => string;
};

type MoveLineage = (
  moves: readonly DocumentLineageEvent[],
  finish: () => void,
) => void | Promise<void>;

const ok = <T>(value: T) => ({ kind: "success", value }) as const;
/** A Save As store move is applying: the act waits for it to end (`answer`), then runs. */
const HELD = { kind: "held" } as const;
const refuse = (
  reason: Exclude<ShellActRefusal["reason"], "invalid-place-link">,
): ShellActRefusal => ({
  kind: "refused",
  reason,
});
type ShownPlace = (
  route: string,
  show: { thread: string; facing?: "tutorial" | "settings" },
  id: string,
) => void;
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
  hostStart: string,
): HostFrame<D> {
  return immutable({
    domain,
    basis: vector[domain],
    vector,
    outcome,
    ...(domain === "Places" && { hostStart }),
  });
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

export function createShellState({
  incarnation,
  initial,
  load,
  persist,
  admittedRoutes,
  now,
}: Options) {
  const hostStart = randomUUID();
  let shared = immutable(initial);
  const book = unread.replyBook();
  /** What the person has read, as the Runs reading carries it. */
  const marks = (replies = shared.replies) => ({ seen: shared.seen, replies: book.list(replies) });
  let sequence = 0;
  let applyingLineage = false;
  /** Settles when the Save As store move in flight ends, committed or aborted. */
  let lineageEnds: Promise<void> = Promise.resolve();
  const start = basis(incarnation, 0, 0);
  let bases: ShellVector = immutable(entries(() => start));
  let inventoryFloor = start;
  const outcomes: Required<Update> = {
    Machine: { kind: "failure", error: "Machine has not published" },
    Inventory: { kind: "failure", error: "Inventory has not published" },
    Places: ok(shared.places),
    Work: { kind: "failure", error: "Work census has not published" },
    Runs: ok({ rows: [], ...marks(), delivery: { tray: false, looking: [] } }),
    Threads: ok({ directory: [], selected: shared.selected }),
  };
  let cut = cutOf((domain) => makeFrame(domain, bases, outcomes[domain], hostStart));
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
        ? makeFrame(domain, committedBases, update[domain] ?? cut[domain].outcome, hostStart)
        : cut[domain],
    );
    if (next !== shared) {
      next = immutable(next);
      persist(next, shared);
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

  const opened = new Map<
    number,
    {
      request: OpenPlaceAct;
      result: ShellActResult;
    }
  >();
  // Tickets are ordered when issued, so unused tickets in the last 512 can arrive out of order.
  const ticketWindow = 512;
  let lastTicket = 0;
  const issuePlaceTicket = () => {
    const ticket = ++lastTicket;
    opened.delete(ticket - ticketWindow);
    return { hostStart, ticket };
  };
  const refresh = () => {
    if (!load || applyingLineage) return;
    let stored;
    try {
      stored = load();
    } catch (error) {
      if (!(error instanceof StateUnavailable)) throw error;
      commit({
        Places: { kind: "failure", error: "Could not read your saved tabs. Trying again." },
      });
      return error;
    }
    if (isDeepStrictEqual(stored, shared) && cut.Places.outcome.kind === "success") return;
    shared = immutable(stored);
    commit({
      Places: ok(shared.places),
      Threads: ok({ ...value(cut.Threads.outcome), selected: shared.selected }),
      Runs: ok({ ...value(cut.Runs.outcome), ...marks() }),
    });
  };

  function act(request: ShellAct, showPlace?: ShownPlace) {
    const unavailable = refresh();
    if (unavailable) throw unavailable;
    if (request.kind === "open-place") {
      if (request.hostStart !== hostStart) return refuse("open-expired");
      if (request.ticket <= lastTicket - ticketWindow || request.ticket > lastTicket)
        return refuse("open-forgotten");
      const previous = opened.get(request.ticket);
      if (previous) {
        if (!isDeepStrictEqual(previous.request, request)) return refuse("open-conflict");
        const result = previous.result;
        if (
          result.kind === "place-saved" &&
          !shared.places.places.some(({ id }) => id === result.place.id)
        )
          return refuse("missing");
        return result;
      }
      if (
        [...opened.values()].some(
          ({ request: accepted }) => accepted.requestId === request.requestId,
        )
      )
        return refuse("open-conflict");
    }
    const before = bases;
    const result = apply(request);
    if (result.kind !== "held") {
      if (request.kind === "open-place") {
        opened.set(request.ticket, {
          request: immutable(structuredClone(request)),
          result: immutable(result),
        });
        if (
          result.kind === "place-saved" &&
          "show" in request.destination &&
          request.destination.show
        )
          showPlace?.(request.destination.route, request.destination.show, result.place.id);
      }
      emitRuntimeTrace(trace, () => ({ kind: "shell-act", act: request, before, result }));
    }
    return result;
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
  function apply(act: ShellAct): ShellActResult | typeof HELD {
    const stale = check(act.kind, act.reads);
    if (stale) return stale;
    if (applyingLineage) return HELD;
    switch (act.kind) {
      case "open-place":
      case "retarget-place":
      case "patch-place":
      case "close-place": {
        const result = applyPlaceIntent(
          shared.places.places,
          act,
          shared.saveAs,
          inventory().map(({ key }) => key),
          admittedRoutes,
          now,
        );
        if (result.kind === "refused") return result;
        const { places: rows, ...receipt } = result;
        if (rows === shared.places.places) return { ...receipt, bases };
        // Validate the whole file before it is stored.
        const stored = placesFileSchema.safeParse({ places: rows });
        if (!stored.success)
          return {
            kind: "refused",
            reason: "invalid-place-link",
            error: stored.error.message,
          };
        const places = stored.data;
        return { ...receipt, bases: commit({ Places: ok(places) }, { ...shared, places }) };
      }
      case "select-thread": {
        const threads = value(cut.Threads.outcome);
        if (act.thread !== null && !threads.directory.some((row) => row.id === act.thread))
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
        const seen = { ...shared.seen };
        for (const { id, revision } of act.items) {
          if (!runs.rows.some((row) => row.key === id && row.revision === revision))
            return refuse("missing");
          if ((seen[id] ?? -1) >= revision) return refuse("stale-revision");
          seen[id] = revision;
        }
        return {
          kind: "committed",
          bases: commit({ Runs: ok({ ...runs, seen }) }, { ...shared, seen }),
        };
      }
      case "read-replies": {
        // Reading a reply is always right to record, whatever else moved: no basis to check.
        const replies = unread.readReplies(shared.replies, act.thread, act.runs);
        const Runs = replies && ok({ ...value(cut.Runs.outcome), ...marks(replies) });
        const next = Runs ? commit({ Runs }, { ...shared, replies }) : bases;
        return { kind: "committed", bases: next };
      }
    }
  }
  return {
    issuePlaceTicket,
    hostStart,
    full: () => {
      refresh();
      return full();
    },
    read: () => {
      refresh();
      return cut;
    },
    /** The stored Place `id`, or undefined. */
    place: (id: string) => {
      const unavailable = refresh();
      if (unavailable) throw unavailable;
      return shared.places.places.find((place) => place.id === id);
    },
    /** The Save As journal's length: the basis a patch made now names (`patch-place`). */
    journal: () => (shared.saveAs ?? []).length,
    matches(reads: Partial<ShellVector>) {
      return shellDomains.every((domain) => {
        const stamp = reads[domain];
        return !stamp || compareBasis(stamp, bases[domain]) === 0;
      });
    },
    subscribe(send: Subscriber["send"]) {
      refresh();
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
      projection: Pick<Update, "Work" | "Machine"> & {
        rows: ShellRuns["rows"];
        delivery: ShellRuns["delivery"];
        directory: readonly NavigationThread[];
        /** Every chat the host can see, with its completed replies; omitted chats keep theirs. */
        chats?: readonly unread.ChatReplyView[];
      },
    ) {
      refresh();
      const { Machine, Work, rows, delivery, directory } = projection;
      const replies = book.join(shared.replies, projection.chats ?? [], shared.since);
      const Threads = ok({ selected: shared.selected, directory });
      const Runs = ok({ rows, ...marks(replies), delivery });
      const next = replies === shared.replies ? shared : { ...shared, replies };
      commit({ Machine, Work, Threads, Runs }, next);
    },
    async ingest(
      { documents, sessions, lineage }: ShellRoster,
      relocate?: MoveLineage,
      roll = false,
    ) {
      if (applyingLineage) throw Error("A Save As lineage move is already pending");
      const unavailable = refresh();
      if (unavailable) throw unavailable;
      let places = shared.places;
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
        // A Place's document is its own column: a Save As renames that one value.
        places = {
          places: places.places.map((place) =>
            place.document === fromKey ? { ...place, document: toKey } : place,
          ),
        };
      }
      // Persist appends in host commit order, which also orders saves across SDK incarnations.
      const saveAs = [...(shared.saveAs ?? []), ...moves];
      const inventory = ok({ documents, sessions, saveAs });
      const install = () => {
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
          },
          next,
          applied,
          roll,
        );
      };
      if (!moves.length) return install();
      if (!relocate) throw Error("Save As lineage requires its durable store move");
      applyingLineage = true;
      let ended!: () => void;
      lineageEnds = new Promise((resolve) => (ended = resolve));
      emitRuntimeTrace(trace, () => ({ kind: "shell-lineage", applying: true }));
      let installed = false;
      try {
        await relocate(moves, () => {
          if (installed) throw Error("Lineage published more than once");
          install();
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
        ended();
      }
    },
    act,
    /**
     * The door's act. One that arrives while a Save As store move applies is held until the move
     * ends, committed or aborted, then runs on the rows it left (PlaceStore.tla, HostApplies): the
     * window never retries, and an edit is never dropped by a Save As.
     */
    async answer(request: ShellAct, showPlace?: ShownPlace): Promise<ShellActResult> {
      for (;;) {
        const ends = lineageEnds;
        const result = act(request, showPlace);
        if (result.kind !== "held") return result;
        await ends;
      }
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
