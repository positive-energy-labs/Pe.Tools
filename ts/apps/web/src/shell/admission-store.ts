import { canonicalRouteInput, focusSelectionSchema } from "@pe/agent-contracts";
import type { HostRead } from "@pe/agent-contracts/route";
import { decodeField, encodeField, fieldCodec, valueField } from "@pe/web-kernel/route/field-codec";
import { focusField, type TypedRoute } from "@pe/web-kernel/route/typed-route";
import { isOpenSet, openSet } from "@pe/web-kernel/shell/subject-set";
import type { PlaceInput } from "./typed-address";

type RouteFields = Record<string, unknown>;
type Roster = () => readonly unknown[] | undefined;
type Fit<P extends RouteFields> = {
  admitted: P;
  requested: RouteFields;
  corrections: Map<string, unknown>;
  pending: boolean;
};

/** Project the reached entry through the route's codecs and the roster it actually read. */
export function createPageAdmission<P extends RouteFields>(
  spec: TypedRoute["spec"],
  input: PlaceInput,
  options: {
    live: boolean;
    freeze(page: RouteFields): P;
    roster(read: HostRead, page: RouteFields): { value: unknown } | null;
    bound(page: RouteFields, roster?: Roster): RouteFields;
  },
) {
  const { address, recordedPage } = input;
  const { freeze: freezeAdmitted, roster, bound } = options;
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
  function demand(active: Set<HostRead>, page: RouteFields) {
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
  /** Whether a link's search (link text) names the target fields `page` holds. */
  const matches = (search: RouteFields, page: RouteFields) =>
    targetFields.every(([name, field]) => {
      const text = search[name];
      return (
        text === undefined ||
        (typeof text === "string" &&
          canonicalRouteInput(decodeField(field, text)) === canonicalRouteInput(page[name]))
      );
    });
  const read = (search = address.read()): RouteFields => {
    for (const name of spec.retiredPage?.fields ?? [])
      if (search.has(name) || Object.hasOwn(recordedPage ?? {}, name))
        throw Error(`Saved Page field ${name} is retired. Open a new Place.`);
    for (const [name, values] of Object.entries(spec.retiredPage?.values ?? {})) {
      // A retired value no longer reads, so it is matched in its link spelling and as a value.
      const field = spec.fields[name];
      const text = search.get(name);
      const recorded = recordedPage?.[name];
      if (
        values.some(
          (value) =>
            (field && text !== null && text === fieldCodec(field).encode(value)) ||
            (recorded !== undefined &&
              canonicalRouteInput(recorded) === canonicalRouteInput(value)),
        )
      )
        throw Error(`Saved Page value ${name} is retired. Open a new Place.`);
    }
    // The address holds link text; a recorded page holds values.
    return Object.fromEntries(
      [...fields, ["selected", focusField] as const].map(([name, field]) => {
        const text = search.get(name);
        if (text !== null) return [name, decodeField(field, text)];
        return [name, valueField(field, recordedPage?.[name] ?? field.initial)];
      }),
    );
  };
  const invalid = Symbol();
  const malformed = (search: URLSearchParams) =>
    targetFields.filter(([name, field]) => {
      const raw = search.get(name);
      return raw !== null && decodeField({ ...field, initial: invalid }, raw) === invalid;
    });

  /**
   * The page as the port holds it, fitted to the roster it actually read. A roster correction is
   * shown, never written: the row keeps what the person chose.
   */
  function project(roster?: Roster, candidate = read()): Fit<P> {
    const next = fitTarget(candidate);
    const fitted = next.pending ? next.requested : bound(next.requested, roster);
    return fitted === next.requested
      ? next
      : { ...next, admitted: freezeAdmitted(fitted), requested: fitted };
  }
  /** The page's field move (the person's or Pea's): a patch of the fields it names. */
  function move(patch: RouteFields) {
    address.patch(
      Object.fromEntries(
        Object.entries(patch).map(([name, value]) => {
          const field = name === "selected" ? focusField : spec.fields[name];
          if (!field) throw Error(`${spec.key} declares no field ${name}`);
          return [name, encodeField(field, value)];
        }),
      ),
    );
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
