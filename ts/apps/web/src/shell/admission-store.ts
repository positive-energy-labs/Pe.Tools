import {
  documentKeySchema,
  canonicalRouteInput,
  focusSelectionSchema,
  placesFileSchema,
  type DocumentKey,
  type DocumentLineageEvent,
  type ShellAct,
  type ShellActResult,
  type ShellCut,
} from "@pe/agent-contracts";
import {
  advanceAdmission,
  createAdmission,
  projectAdmissionEntry,
  type AdmissionPlace,
  type AdmissionState,
} from "./admission";
import type { AdmissionArrival, AdmissionPort } from "./admission-port";
import { decodeField, encodeField } from "@pe/web-kernel/route/field-codec";
import { focusField, type TypedRoute } from "@pe/web-kernel/route/typed-route";
import { parseTarget } from "#/route/target-codec";
import { isOpenSet, openSet } from "@pe/web-kernel/shell/subject-set";
import type { HostRead } from "@pe/agent-contracts/route";
import type { PlaceInput } from "./typed-address";

/** Persist the engine's parks against the latest closed Places and Inventory Bases. */
export function createAdmissionPlaceStore(
  read: () => ShellCut | null,
  save: ((act: Extract<ShellAct, { kind: "write-fields" }>) => Promise<ShellActResult>) | undefined,
  moves: () => readonly DocumentLineageEvent[],
) {
  const storedFields = () => {
    const frame = read()?.Places.outcome;
    return frame?.kind === "success"
      ? (placesFileSchema.safeParse(frame.value).data?.fields ?? {})
      : {};
  };
  const prefix = (route: string) => "route:" + route + ":";
  function memory(route: string): AdmissionPlace {
    const tag = prefix(route);
    return new Map(
      Object.entries(storedFields()).flatMap(([raw, slot]) => {
        const key = documentKeySchema.safeParse(raw).data;
        if (!key) return [];
        const fields = new Map(
          Object.entries(slot.value).flatMap(([field, value]) =>
            field.startsWith(tag) && typeof value === "string"
              ? [[field.slice(tag.length), { value, order: slot.revision }] as const]
              : [],
          ),
        );
        return fields.size ? [[key, fields] as const] : [];
      }),
    );
  }
  const parkedWrites = new Map<DocumentKey, Map<string, { value: string; order: number }>>();
  let parkOrder = 0;
  let flushing = false;
  async function flushFields() {
    const cut = read();
    if (!save || flushing || !cut) return;
    let first: { key: DocumentKey; order: number } | undefined;
    for (const [key, writes] of parkedWrites)
      for (const write of writes.values())
        if (!first || write.order < first.order) first = { key, order: write.order };
    if (!first) return;
    const { key, order } = first;
    const patch = new Map(
      [...(parkedWrites.get(key) ?? [])].filter(([, write]) => write.order === order),
    );
    const { Inventory, Places } = cut;
    const slot = storedFields()[key];
    flushing = true;
    try {
      const result = await save({
        kind: "write-fields",
        key,
        expected: slot?.revision ?? 0,
        park: true,
        fields: {
          ...slot?.value,
          ...Object.fromEntries([...patch].map(([field, write]) => [field, write.value])),
        },
        wrote: [...patch.keys()],
        reads: { Inventory: Inventory.basis, Places: Places.basis },
      });
      if (result.kind !== "committed") return;
      const pending = parkedWrites.get(key);
      for (const [field, value] of patch) if (pending?.get(field) === value) pending.delete(field);
      if (pending?.size === 0) parkedWrites.delete(key);
    } catch {
      return;
    } finally {
      flushing = false;
      if (read()?.Places !== Places || read()?.Inventory !== Inventory) void flushFields();
    }
  }
  function recordParks(route: string, before: AdmissionState, after: AdmissionState) {
    if (!save || after.order === before.order) return;
    const base = parkOrder;
    parkOrder += after.order - before.order;
    for (const [document, fields] of after.places) {
      for (const [name, field] of fields) {
        if (before.places.get(document)?.get(name) === field) continue;
        const pending = new Map(parkedWrites.get(document));
        // An existing Place slot's insertion order is unrelated to the engine's parking order.
        pending.set(prefix(route) + name, {
          value: field.value,
          order: base + field.order - before.order,
        });
        parkedWrites.set(document, pending);
      }
    }
    void flushFields();
  }
  function rekeyPending(moves: readonly DocumentLineageEvent[]) {
    for (const { fromKey, toKey } of moves) {
      const source = parkedWrites.get(fromKey);
      if (!source) continue;
      const destination = new Map(parkedWrites.get(toKey));
      for (const [name, write] of source)
        if (write.order > (destination.get(name)?.order ?? 0)) destination.set(name, write);
      parkedWrites.delete(fromKey);
      parkedWrites.set(toKey, destination);
    }
  }
  type AdmissionRecord = { state: AdmissionState; last: AdmissionArrival };
  const admissions = new Map<string, AdmissionRecord>();
  const localAdmissions = new WeakMap<object, AdmissionRecord>();
  const admissionAt = (route: string, local?: object) =>
    local ? localAdmissions.get(local) : admissions.get(route);
  function arrive(route: string, input: AdmissionArrival, local?: object) {
    const saveAs = moves();
    const record = admissionAt(route, local);
    const cut = { documents: [input.target], saveAs };
    if (record && record.state.cut.saveAs.length > saveAs.length) return undefined;
    const checkpoint =
      input.checkpoint && input.checkpoint.through <= saveAs.length ? input.checkpoint : undefined;
    if (!record) {
      const opened = createAdmission({ ...cut, parked: memory(route) }, { ...input, checkpoint });
      const state = advanceAdmission(opened, { kind: "claim" });
      if (local) localAdmissions.set(local, { state, last: input });
      else admissions.set(route, { state, last: input });
      recordParks(route, opened, state);
      return state;
    }
    const before = record.state;
    const rekeyed = before.cut.saveAs.length !== saveAs.length;
    let state = advanceAdmission(before, {
      kind: "cut",
      cut: rekeyed ? { ...cut, parked: memory(route) } : cut,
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
    record.state = state;
    record.last = input;
    recordParks(route, postCut, state);
    return state;
  }

  const pin = (
    key: string,
    history: Parameters<AdmissionPort["projectPin"]>[0],
    raw: string | null,
    local?: object,
  ) => {
    const known =
      history?.checkpoint ??
      admissionAt(key, local)?.state.entries.find((entry) => entry.token === history?.token);
    const saveAs = moves();
    if (!known || known.pin?.key !== raw || known.through > saveAs.length) return raw;
    return projectAdmissionEntry(known, saveAs).pin?.key ?? raw;
  };
  const fit = (
    key: string,
    read: Parameters<AdmissionPort["fit"]>[0],
    fitted: Parameters<AdmissionPort["fit"]>[1],
    local?: object,
  ) => {
    const record = admissionAt(key, local);
    if (!record) return undefined;
    const state = record.state;
    const allowed = new Map(
      Object.entries(fitted).map(([name, value]) => [name, new Set([value])]),
    );
    const next = advanceAdmission(state, { kind: "roster-ready", read, allowed, fitted });
    record.state = next;
    recordParks(key, state, next);
    return next;
  };
  return {
    arrive,
    pin,
    fit,
    target: (key: string, local?: object) => admissionAt(key, local)?.last.target.key,
    flushFields,
    recordParks,
    rekeyPending,
  };
}

type Page = Record<string, unknown>;
type Roster = () => readonly unknown[] | undefined;
type Fit<P extends Page> = {
  admitted: P;
  requested: Page;
  corrections: Map<string, unknown>;
  pending: boolean;
};

/** Project the reached entry through the route's codecs and the roster it actually read. */
export function createPageAdmission<P extends Page>(
  spec: TypedRoute["spec"],
  input: PlaceInput,
  options: {
    live: boolean;
    freeze(page: Page): P;
    roster(read: HostRead, page: Page): { value: unknown } | null;
    bound(page: Page, roster?: Roster): Page;
    current(): boolean;
  },
) {
  const { address, admission, target, recordedPage } = input;
  const { freeze: freezeAdmitted, roster, bound, current } = options;
  const subjectSpec = spec.subject;
  const subjectRead = subjectSpec?.read ?? spec.core;
  const fields = Object.entries(spec.fields);
  const targetFields = options.live ? fields.filter(([, field]) => field.target) : [];
  const focus = options.live ? spec.focus : undefined;
  const targetQueries = targetFields.flatMap(([name, field]) => {
    const target = field.target;
    if (!target || target === "subject") return [];
    const read =
      Object.values(spec.reads ?? {}).find(
        (read) => read.key === target.read.key && "args" in read && read.args === target.read.args,
      ) ?? target.read;
    return [{ name, field, read, retain: target.retain }];
  });
  const subjectField =
    subjectSpec && targetFields.find(([name]) => name === subjectSpec.field)?.[1];
  const targetSubject =
    subjectSpec && subjectRead && subjectField?.target === "subject"
      ? {
          name: subjectSpec.field,
          field: subjectField,
          read: subjectRead,
          retain(this: void, value: unknown, roster: unknown) {
            if (!isOpenSet(value) || value.kind === "all") return value;
            const available = new Set<unknown>(subjectSpec.options(roster).map(({ id }) => id));
            const ids = value.ids.filter((id) => available.has(id));
            if (
              ids.length === value.ids.length &&
              (value.active === undefined || ids.includes(value.active))
            )
              return value;
            return openSet<unknown>(canonicalRouteInput, []).select(value, ids);
          },
        }
      : null;
  // A subject roster may depend on an admitted query (the regions on a plan).
  const targetMembership = [...targetQueries, ...(targetSubject ? [targetSubject] : [])];
  const membershipReads = new Set(targetMembership.map(({ read }) => read));
  if (focus) membershipReads.add(focus.read);
  const fitTarget = (candidate: Record<string, unknown>) => {
    // The Page keeps the request. Reads and actions consume only the elements its roster admits.
    let admitted = candidate;
    const corrections = new Map<string, unknown>();
    let pending = false;
    const rosterOf = (read: HostRead) => (pending ? null : roster(read, admitted));
    for (const {
      name,
      read,
      field: { initial, target },
      retain,
    } of targetMembership) {
      const value = admitted[name];
      if (target === "subject" && isOpenSet(value) && value.kind === "all") continue;
      if (canonicalRouteInput(value) === canonicalRouteInput(initial)) continue;
      const roster = rosterOf(read);
      const next = roster ? retain(value, roster.value) : initial;
      if (canonicalRouteInput(value) === canonicalRouteInput(next)) continue;
      admitted = { ...admitted, [name]: next };
      if (roster) corrections.set(name, next);
      else pending = true;
    }
    if (focus) {
      const selected = focusSelectionSchema.parse(candidate.selected);
      if (selected.some(({ id }) => focus.owns(id))) {
        const roster = rosterOf(focus.read);
        const contains = roster ? focus.membership(roster.value) : null;
        const next = selected.filter(({ id }) => !focus.owns(id) || contains?.(id));
        admitted = { ...admitted, selected: next };
        if (contains === null) pending = true;
        else if (next.length !== selected.length) corrections.set("selected", next);
      }
    }
    return {
      admitted: freezeAdmitted(admitted),
      requested: corrections.size
        ? { ...candidate, ...Object.fromEntries(corrections) }
        : candidate,
      corrections,
      pending,
    };
  };
  function demand(active: Set<HostRead>, page: Page) {
    const search = address.read();
    for (const { name, field, read } of targetQueries) {
      const raw = search.get(name);
      if (
        raw !== null &&
        canonicalRouteInput(decodeField(field, raw)) !== canonicalRouteInput(field.initial)
      )
        active.add(read);
    }
    if (focus && focusSelectionSchema.parse(page.selected).some(({ id }) => focus.owns(id)))
      active.add(focus.read);
  }
  const matches = (search: Page, page: Page) =>
    targetFields.every(
      ([name, field]) =>
        search[name] === undefined ||
        canonicalRouteInput(decodeField(field, search[name])) === canonicalRouteInput(page[name]),
    );
  const owned = new Set([...targetFields.map(([name]) => name), ...(focus ? ["selected"] : [])]);
  const read = (search = address.read()): Page => {
    for (const name of spec.retiredPage?.fields ?? [])
      if (search.has(name) || Object.hasOwn(recordedPage ?? {}, name))
        throw Error(`Saved Page field ${name} is retired. Open a new Place.`);
    for (const [name, values] of Object.entries(spec.retiredPage?.values ?? {})) {
      const raw = search.get(name) ?? recordedPage?.[name];
      if (values.some((value) => raw === value || raw === JSON.stringify(value)))
        throw Error(`Saved Page value ${name} is retired. Open a new Place.`);
    }
    return Object.fromEntries(
      [...fields, ["selected", focusField] as const].map(([name, codec]) => [
        name,
        decodeField(codec, search.get(name) ?? recordedPage?.[name] ?? codec.initial),
      ]),
    );
  };
  const invalid = Symbol();
  const malformed = (search: URLSearchParams) =>
    targetFields.filter(([name, field]) => {
      const raw = search.get(name);
      return raw !== null && decodeField({ ...field, initial: invalid }, raw) === invalid;
    });
  const writeField = (search: URLSearchParams, name: string, value: unknown) => {
    const field = name === "selected" ? focusField : spec.fields[name];
    if (
      (name === "selected" || spec.fields[name]?.target) &&
      canonicalRouteInput(field?.initial) === canonicalRouteInput(value)
    )
      search.delete(name);
    else search.set(name, encodeField(field, value));
  };
  const selection = (value: unknown) => focusSelectionSchema.parse(value);
  const choose = (value: unknown, model: boolean) =>
    focus ? selection(value).filter(({ id }) => focus.owns(id) === model) : [];

  function project(roster?: Roster, traversed = false, candidate = read()): Fit<P> {
    const search = address.read();
    const before = search.toString();
    const local = choose(candidate.selected, false);
    const model = choose(candidate.selected, true);
    const fields = Object.fromEntries(
      [...owned].flatMap((name) => {
        const value =
          name === "selected"
            ? model.length
              ? encodeField(focusField, model)
              : null
            : search.get(name);
        return value === null ? [] : [[name, value]];
      }),
    );
    const native =
      options.live &&
      target?.kind === "document" &&
      target.key &&
      admission?.arrive({
        ...address.historyEntry(),
        address: { pin: parseTarget(search.get("target")), fields },
        target: {
          key: target.key,
          fence: target.fence ?? {
            incarnationId: target.ref.session,
            openId: target.ref.openId,
            keyEpoch: 0,
          },
        },
        traversed,
      });
    const entry = native ? native.entries[native.cursor] : undefined;
    const withLocal = (value: string | undefined) => [
      ...local,
      ...selection(decodeField(focusField, value)),
    ];
    const requested = entry
      ? {
          ...candidate,
          ...Object.fromEntries(
            targetFields.map(([name, field]) => [
              name,
              decodeField(field, entry.fields[name] ?? field.initial),
            ]),
          ),
          ...(focus ? { selected: withLocal(entry.fields.selected) } : {}),
        }
      : candidate;
    const next = fitTarget(requested);
    const fitted = next.pending ? next.requested : bound(next.requested, roster);
    const corrections = next.corrections;
    for (const [name, field] of malformed(search)) corrections.set(name, field.initial);
    if (fitted !== next.requested && spec.subject)
      corrections.set(spec.subject.field, fitted[spec.subject.field]);
    if (entry && native && native.binding.phase !== "idle") {
      const encoded = new URLSearchParams(Object.entries(entry.fields));
      if (!next.pending)
        for (const [name, value] of corrections)
          if (owned.has(name))
            writeField(encoded, name, name === "selected" ? choose(value, true) : value);
      const state = next.pending
        ? native
        : (admission?.fit(native.binding.read, Object.fromEntries(encoded)) ?? native);
      const settled = state.entries[state.cursor] ?? entry;
      if (current()) address.checkpoint?.(settled);
      for (const name of owned) {
        const value = settled.fields[name];
        if (name === "selected") writeField(search, name, withLocal(value));
        else if (value === undefined) search.delete(name);
        else search.set(name, value);
        corrections.delete(name);
      }
      if (settled.pin) search.set("target", settled.pin.key);
    }
    for (const [name, value] of corrections) writeField(search, name, value);
    if (search.toString() !== before) {
      const token = address.historyEntry().token,
        revision = address.revision?.();
      queueMicrotask(() => {
        if (
          current() &&
          address.historyEntry().token === token &&
          address.revision?.() === revision &&
          address.read().toString() === before
        )
          address.write(search, "replace");
      });
    }
    return fitted === next.requested
      ? next
      : { ...next, admitted: freezeAdmitted(fitted), requested: fitted };
  }
  function move(search: URLSearchParams, patch: Page, history: "push" | "replace") {
    for (const [name, value] of Object.entries(patch))
      search.set(name, encodeField(spec.fields[name], value));
    address.write(search, history);
  }
  return {
    read,
    malformed,
    project,
    move,
    fit: fitTarget,
    membershipReads,
    demand,
    matches,
    subjectOwned: targetSubject !== null,
  };
}
