import type { DocumentActTarget, DocumentKey, DocumentLineageEvent } from "@pe/agent-contracts";
import { emitRuntimeTrace, type AdmissionTraceMark } from "@pe/runtime/trace-port";

export type AdmissionFields = Readonly<Record<string, string>>;
export type AdmissionAddress = Readonly<{ pin: DocumentKey | null; fields: AdmissionFields }>;
type AddressOwner = Readonly<{ key: DocumentKey; fence: DocumentActTarget["fence"] | null }>;
type PushRequest = Readonly<{
  pin: AddressOwner | null;
  fields: AdmissionFields;
  picker?: boolean;
}>;
type Owned = Readonly<{ owner: AddressOwner; value: string }>;
type Parked = Readonly<{ value: string; order: number }>;
export type AdmissionPlace = ReadonlyMap<DocumentKey, ReadonlyMap<string, Parked>>;

export type AdmissionEntry = Readonly<{
  token: string;
  position: number;
  pin: AddressOwner | null;
  last: DocumentActTarget | null;
  fields: AdmissionFields;
  supplied: AddressOwner | null;
  own: ReadonlyMap<string, Owned>;
  through: number;
}>;

/** Inventory and Place come from one closed shell cut. */
export type AdmissionCut = Readonly<{
  documents: readonly DocumentActTarget[];
  saveAs: readonly DocumentLineageEvent[];
  /** The host can supply the authoritative Place postimage from the same closed cut. */
  parked?: AdmissionPlace;
}>;

export type AdmissionRead = Readonly<{
  token: string;
  epoch: number;
  target: DocumentActTarget;
  incarnation: object;
}>;
type ReachedEntry = Readonly<{
  position: number;
  address: AdmissionAddress;
  checkpoint?: AdmissionEntry;
}>;
type Binding = { phase: "idle" } | { phase: "loading" | "ready"; read: AdmissionRead };
type Arrival = "retarget" | "traversal" | "restart";
type TraceScope = { symbols: Map<string, object> };
export type AdmissionState = Readonly<{
  entries: readonly AdmissionEntry[];
  cursor: number;
  issued: ReadonlySet<string>;
  request: PushRequest | null;
  cut: AdmissionCut;
  places: AdmissionPlace;
  order: number;
  epoch: number;
  pending: Arrival | null;
  binding: Binding;
  trace: TraceScope;
}>;

export type AdmissionAction =
  | { kind: "cut"; cut: AdmissionCut }
  | { kind: "replace-fields"; fields: AdmissionFields }
  | { kind: "pick"; key: DocumentKey }
  | { kind: "request-push"; address: AdmissionAddress; picker?: boolean }
  | {
      kind: "settle-push";
      result: { kind: "pushed"; token: string; position?: number } | { kind: "blocked" };
    }
  | { kind: "traverse"; token: string; reached?: ReachedEntry }
  | { kind: "reload" | "restart" | "claim" | "discard" }
  | {
      kind: "roster-ready";
      read: AdmissionRead;
      allowed: ReadonlyMap<string, ReadonlySet<string>>;
      fitted?: AdmissionFields;
    };

const idle = { phase: "idle" } as const;
function active(state: AdmissionState) {
  const entry = state.entries[state.cursor];
  if (!entry) throw Error("Admission cursor has no entry");
  return entry;
}

function sameFence(a: DocumentActTarget["fence"], b: DocumentActTarget["fence"]): boolean {
  return a.incarnationId === b.incarnationId && a.openId === b.openId && a.keyEpoch === b.keyEpoch;
}

function unique(documents: AdmissionCut["documents"], key: DocumentKey) {
  const [first, duplicate] = documents.filter((document) => document.key === key);
  return duplicate ? undefined : first;
}

function pinOwner(
  documents: AdmissionCut["documents"],
  key: DocumentKey | null,
): AddressOwner | null {
  return key === null ? null : (unique(documents, key) ?? { key, fence: null });
}

function entryAt(
  token: string,
  position: number,
  pin: AddressOwner | null,
  fields: AdmissionFields,
  through: number,
): AdmissionEntry {
  return {
    token,
    position,
    pin,
    supplied: pin,
    last: null,
    fields: { ...fields },
    own: new Map(),
    through,
  };
}

function rekeyOwner<T extends AddressOwner>(owner: T, move: DocumentLineageEvent): T {
  const from = move.fromFence;
  const to = move.toFence;
  if (
    move.kind !== "save-as" ||
    owner.key !== move.fromKey ||
    !owner.fence ||
    !from ||
    !to ||
    !sameFence(owner.fence, from)
  )
    return owner;
  return { ...owner, key: move.toKey, fence: to };
}

/** Project a saved entry from its last committed host lineage position. */
export function projectAdmissionEntry(
  entry: AdmissionEntry,
  saveAs: readonly DocumentLineageEvent[],
): AdmissionEntry {
  if (entry.through > saveAs.length) throw Error("Admission lineage moved backwards");
  for (const move of saveAs.slice(entry.through)) {
    entry = {
      ...entry,
      pin: entry.pin && rekeyOwner(entry.pin, move),
      supplied: entry.supplied && rekeyOwner(entry.supplied, move),
      last: entry.last && rekeyOwner(entry.last, move),
      own: new Map(
        [...entry.own].map(([field, held]) => [
          field,
          { ...held, owner: rekeyOwner(held.owner, move) },
        ]),
      ),
    };
  }
  return entry.through === saveAs.length ? entry : { ...entry, through: saveAs.length };
}

function currentOrder(places: AdmissionPlace) {
  let order = 0;
  for (const fields of places.values())
    for (const field of fields.values()) order = Math.max(order, field.order);
  return order;
}

export function createAdmission(
  cut: AdmissionCut,
  arrival: Omit<ReachedEntry, "position"> & { token: string; position?: number },
): AdmissionState {
  const position = arrival.position ?? arrival.checkpoint?.position ?? 0;
  const entry = reachedEntry(cut, arrival.token, { ...arrival, position });
  const places = cut.parked ?? new Map();
  return {
    entries: [entry],
    cursor: 0,
    issued: new Set([entry.token]),
    request: null,
    cut,
    places,
    order: currentOrder(places),
    epoch: 0,
    pending: "retarget",
    binding: idle,
    trace: { symbols: new Map() },
  };
}

function reachedEntry(cut: AdmissionCut, token: string, reached: ReachedEntry): AdmissionEntry {
  const { checkpoint, position, address } = reached;
  if (
    !token ||
    !Number.isSafeInteger(position) ||
    (checkpoint && (checkpoint.token !== token || checkpoint.position !== position))
  )
    throw Error("Invalid history entry identity");
  return checkpoint
    ? projectAdmissionEntry(checkpoint, cut.saveAs)
    : entryAt(
        token,
        position,
        pinOwner(cut.documents, address.pin),
        address.fields,
        cut.saveAs.length,
      );
}

export function admissionVisible(state: AdmissionState): AdmissionFields {
  return state.binding.phase === "ready" ? active(state).fields : {};
}

function fieldOwner(entry: AdmissionEntry, field: string, value: string): AddressOwner | null {
  const own = entry.own.get(field);
  return own?.value === value ? own.owner : entry.supplied;
}

function park(
  state: AdmissionState,
  fields: Iterable<readonly [string, string, AddressOwner]>,
): AdmissionState {
  const places = new Map(state.places);
  const order = state.order + 1;
  let wrote = false;
  for (const [field, value, owner] of fields) {
    const slot = new Map(places.get(owner.key));
    slot.set(field, { value, order });
    places.set(owner.key, slot);
    wrote = true;
  }
  return wrote ? { ...state, places, order } : state;
}

function truncate(state: AdmissionState): AdmissionState {
  for (const entry of state.entries.slice(state.cursor + 1).reverse()) {
    const owned = Object.entries(entry.fields).flatMap(([field, value]) => {
      const owner = fieldOwner(entry, field, value);
      return owner ? [[field, value, owner] as const] : [];
    });
    state = park(state, owned);
  }
  return { ...state, entries: state.entries.slice(0, state.cursor + 1) };
}

function replaceActive(state: AdmissionState, entry: AdmissionEntry): AdmissionState {
  return {
    ...state,
    entries: state.entries.map((old, index) => (index === state.cursor ? entry : old)),
  };
}

function arrive(state: AdmissionState, pending: Arrival): AdmissionState {
  return { ...state, pending, binding: idle };
}

function movePlaces(
  places: AdmissionPlace,
  moves: readonly DocumentLineageEvent[],
): AdmissionPlace {
  const moved = new Map(places);
  for (const move of moves) {
    if (move.kind !== "save-as" || move.fromKey === move.toKey) continue;
    const from = moved.get(move.fromKey);
    if (!from) continue;
    const to = new Map(moved.get(move.toKey));
    for (const [field, held] of from)
      if (held.order > (to.get(field)?.order ?? -1)) to.set(field, held);
    moved.delete(move.fromKey);
    moved.set(move.toKey, to);
  }
  return moved;
}

function applyCut(state: AdmissionState, cut: AdmissionCut): AdmissionState {
  const before = state.cut.saveAs;
  if (
    before.length > cut.saveAs.length ||
    before.some((event, index) => event.lineageId !== cut.saveAs[index]?.lineageId)
  )
    throw Error("Admission lineage is not a committed prefix");
  const moves = cut.saveAs.slice(before.length);
  const places = cut.parked ?? (moves.length ? movePlaces(state.places, moves) : state.places);
  const entries = moves.length
    ? state.entries.map((entry) => projectAdmissionEntry(entry, cut.saveAs))
    : state.entries;
  const request =
    state.request?.pin && moves.length
      ? { ...state.request, pin: moves.reduce(rekeyOwner<AddressOwner>, state.request.pin) }
      : state.request;
  const changed =
    moves.length ||
    state.cut.documents.length !== cut.documents.length ||
    state.cut.documents.some(
      (old) => !cut.documents.some((doc) => old.key === doc.key && sameFence(old.fence, doc.fence)),
    );
  const updated = {
    ...state,
    cut,
    entries,
    places,
    request,
    order: Math.max(state.order, currentOrder(places)),
  };
  return changed ? arrive(updated, "retarget") : updated;
}

function claim(state: AdmissionState): AdmissionState {
  if (!state.pending) return state;
  const entry = active(state);
  const documents = state.cut.documents;
  const target = entry.pin
    ? unique(documents, entry.pin.key)
    : documents.length === 1
      ? documents[0]
      : undefined;
  const epoch = state.epoch + 1;
  if (!target) return { ...state, pending: null, binding: idle, epoch };
  const fields = new Map(Object.entries(entry.fields));
  const own = new Map(entry.own);
  const parked: [string, string, AddressOwner][] = [];
  for (const [field, value] of fields) {
    const owner = fieldOwner(entry, field, value);
    if (!owner || owner.key === target.key) continue;
    parked.push([field, value, owner]);
    fields.delete(field);
  }
  const first = entry.last === null;
  const restoring = state.pending === "retarget" && entry.last?.key !== target.key;
  if (first || restoring) {
    for (const [field, held] of state.places.get(target.key) ?? []) {
      if (fields.has(field)) continue;
      const prior = own.get(field);
      if (first || (prior?.owner.key === target.key && prior.value === held.value)) {
        fields.set(field, held.value);
        own.set(field, { value: held.value, owner: target });
      }
    }
  }

  const pin = entry.pin?.key === target.key ? target : entry.pin;
  const supplied = entry.supplied?.key === target.key ? target : entry.supplied;
  return replaceActive(
    {
      ...park(state, parked),
      pending: null,
      epoch,
      binding: {
        phase: "loading",
        read: { token: entry.token, epoch, target, incarnation: state.trace },
      },
    },
    { ...entry, pin, supplied, last: target, fields: Object.fromEntries(fields), own },
  );
}

function rosterReady(
  state: AdmissionState,
  action: Extract<AdmissionAction, { kind: "roster-ready" }>,
) {
  if (state.binding.phase === "idle") return state;
  const { read } = state.binding;
  if (
    action.read.incarnation !== read.incarnation ||
    action.read.token !== read.token ||
    action.read.epoch !== read.epoch ||
    action.read.target.key !== read.target.key ||
    !sameFence(action.read.target.fence, read.target.fence)
  )
    return state;
  const entry = active(state);
  const fields = new Map<string, string>();
  const own = new Map(entry.own);
  const parked: [string, string, AddressOwner][] = [];
  for (const [field, value] of Object.entries(entry.fields)) {
    if (action.allowed.get(field)?.has(value)) {
      fields.set(field, value);
      own.set(field, { value, owner: read.target });
    } else {
      const owner = fieldOwner(entry, field, value);
      if (owner) parked.push([field, value, owner]);
      const fitted = action.fitted?.[field];
      if (fitted !== undefined) {
        fields.set(field, fitted);
        own.set(field, { value: fitted, owner: read.target });
      }
    }
  }
  return replaceActive(
    { ...park(state, parked), binding: { phase: "ready", read } },
    { ...entry, fields: Object.fromEntries(fields), own },
  );
}

function transition(state: AdmissionState, action: AdmissionAction): AdmissionState {
  if (
    state.request &&
    action.kind !== "settle-push" &&
    action.kind !== "cut" &&
    action.kind !== "roster-ready"
  )
    return state;
  switch (action.kind) {
    case "cut":
      return applyCut(state, action.cut);
    case "replace-fields":
      return arrive(
        replaceActive(state, {
          ...active(state),
          supplied: active(state).last ?? active(state).supplied,
          fields: { ...action.fields },
        }),
        "retarget",
      );
    case "claim":
      return claim(state);
    case "roster-ready":
      return rosterReady(state, action);
    case "reload":
      return arrive(state, "retarget");
    case "restart":
      return arrive(state, "restart");
    case "discard":
      return replaceActive(state, { ...active(state), fields: {}, own: new Map(), supplied: null });
    case "pick": {
      const target = unique(state.cut.documents, action.key);
      if (!target) return state;
      return arrive(replaceActive(truncate(state), { ...active(state), pin: target }), "retarget");
    }
    case "traverse": {
      const cursor = state.entries.findIndex((entry) => entry.token === action.token);
      if (cursor >= 0)
        return cursor === state.cursor ? state : arrive({ ...state, cursor }, "traversal");
      if (!action.reached || state.issued.has(action.token)) return state;
      const entry = reachedEntry(state.cut, action.token, action.reached);
      if (state.entries.some((other) => other.position === entry.position))
        throw Error("Reached history entry conflicts with a known position");
      const entries = [...state.entries, entry].sort((a, b) => a.position - b.position);
      return arrive(
        {
          ...state,
          entries,
          cursor: entries.indexOf(entry),
          issued: new Set([...state.issued, entry.token]),
        },
        "traversal",
      );
    }
    case "request-push":
      return {
        ...state,
        request: {
          pin: pinOwner(state.cut.documents, action.address.pin),
          picker: action.picker,
          fields: { ...action.address.fields },
        },
      };
    case "settle-push": {
      if (!state.request) return state;
      if (action.result.kind === "blocked") return { ...state, request: null };
      const { token } = action.result;
      if (!token || state.issued.has(token))
        throw Error("History push must supply a fresh entry token");
      let truncated = truncate(state);
      const { pin, fields, picker } = state.request;
      const requested = new Map(Object.entries(fields));
      if (picker && pin) {
        const origin = active(state);
        const parked = Object.entries(origin.fields).flatMap(([name, value]) => {
          const owner = fieldOwner(origin, name, value);
          if (!owner || owner.key === pin.key) return [];
          requested.delete(name);
          return [[name, value, owner] as const];
        });
        truncated = park(truncated, parked);
      }
      const entry = entryAt(
        token,
        action.result.position ?? active(state).position + 1,
        pin,
        Object.fromEntries(requested),
        state.cut.saveAs.length,
      );
      return arrive(
        {
          ...truncated,
          request: null,
          entries: [...truncated.entries, entry],
          cursor: state.cursor + 1,
          issued: new Set([...state.issued, token]),
        },
        "retarget",
      );
    }
  }
}

function traceMark(
  state: AdmissionState,
  encode: (domain: string, text: string | undefined) => number,
): AdmissionTraceMark {
  const fields = (record: AdmissionFields) =>
    Object.entries(record).map(
      ([slot, value]) => [encode("field", slot), encode("value", value)] as const,
    );
  return {
    documents: state.cut.documents.map(({ key }) => encode("key", key)),
    entries: state.entries.map((entry) => ({
      token: encode("token", entry.token),
      pin: encode("key", entry.pin?.key),
      key: encode("key", entry.last?.key),
      fields: fields(entry.fields),
    })),
    cursor: state.cursor,
    request: state.request
      ? { pin: encode("key", state.request.pin?.key), fields: fields(state.request.fields) }
      : null,
    target: encode(
      "key",
      state.binding.phase === "idle" ? undefined : state.binding.read.target.key,
    ),
    phase: state.binding.phase,
    visible: fields(admissionVisible(state)),
    parks: [...state.places].map(([key, slot]) => [
      encode("key", key),
      fields(Object.fromEntries([...slot].map(([field, held]) => [field, held.value]))),
    ]),
  };
}

export function advanceAdmission(state: AdmissionState, action: AdmissionAction): AdmissionState {
  const after = transition(state, action);
  emitRuntimeTrace(state.trace, (id) => {
    const encode = (domain: string, text: string | undefined) => {
      if (text === undefined) return 0;
      const name = domain + ":" + text;
      let token = state.trace.symbols.get(name);
      if (!token) state.trace.symbols.set(name, (token = {}));
      return id(token);
    };
    return {
      kind: "transition-admission",
      action: action.kind,
      before: traceMark(state, encode),
      after: traceMark(after, encode),
    };
  });
  return after;
}
