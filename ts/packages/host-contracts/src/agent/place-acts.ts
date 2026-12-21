import type { DocumentKey, DocumentLineageEvent } from "./document-key.ts";
import { THREAD_TABS_MAX, type JsonValue, type Place, type PlaceFields } from "./places.ts";
import {
  canonicalPlace,
  documentFields,
  followSubject,
  placeBinding,
  placePolicy,
  type RegisteredPlace,
} from "./route-address.ts";
import { canonicalRouteJson } from "./route-graph.ts";
import type { PlaceAct, PlaceCommit, ShellActRefusal } from "./shell-state.ts";

export type AdmittedRoutes = () => readonly (RegisteredPlace & { key: string })[];

type Saved = Omit<Extract<PlaceCommit, { kind: "place-saved" }>, "bases">;
type Closed = Omit<Extract<PlaceCommit, { kind: "place-closed" }>, "bases">;
type Applied = (Saved | Closed) & { places: readonly Place[] };

const spelled = (value: JsonValue) => {
  try {
    return canonicalRouteJson(value);
  } catch {
    return JSON.stringify(value);
  }
};
const samePlaceValue = (a: JsonValue | undefined, b: JsonValue | undefined) =>
  a !== undefined && b !== undefined && spelled(a) === spelled(b);
export const sameFields = (a: PlaceFields, b: PlaceFields) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([name, value]) => samePlaceValue(value, b[name]));

const refuse = (reason: Exclude<ShellActRefusal["reason"], "invalid-place-link">) =>
  ({ kind: "refused", reason }) as const satisfies ShellActRefusal;

function admit(roster: readonly string[], key: string): ShellActRefusal | undefined {
  const count = roster.filter((open) => open === key).length;
  return count === 1 ? undefined : refuse(count ? "ambiguous" : "closed");
}

function renamedSince(on: DocumentKey, journal: readonly DocumentLineageEvent[], seen: number) {
  return journal.slice(seen).reduce((key, move) => (move.fromKey === key ? move.toKey : key), on);
}

export function applyPlaceIntent(
  places: readonly Place[],
  act: PlaceAct,
  journal: readonly DocumentLineageEvent[] = [],
  roster: readonly string[] = [],
  admittedRoutes?: AdmittedRoutes,
  now = () => new Date().toISOString(),
): Applied | ShellActRefusal {
  const registered = (route: string) => admittedRoutes?.().find(({ key }) => key === route);
  const unchanged = (place: Place): Applied => ({ kind: "place-saved", place, places });
  const saved = (place: Place, rows = places.map((row) => (row.id === place.id ? place : row))) =>
    ({ kind: "place-saved", place, places: rows }) satisfies Applied;
  const added = (place: Place): Applied | ShellActRefusal => {
    if (places.some(({ id }) => id === place.id)) return refuse("stale-basis");
    if (places.length >= THREAD_TABS_MAX) return refuse("place-limit");
    return saved(place, [...places, place]);
  };
  const canonical = (
    route: string,
    place: Pick<Place, "document" | "work" | "fields">,
    preserveDefaults?: ReadonlySet<string>,
  ) => {
    const checked = canonicalPlace(route, place, registered(route), preserveDefaults);
    return checked.ok
      ? ({ kind: "canonical", fields: checked.fields } as const)
      : ({ kind: "refused", reason: "invalid-place-link", error: checked.error } as const);
  };

  if (act.kind === "open-place") {
    const { requestId: id, destination } = act;
    if ("copyOf" in destination) {
      const original = places.find((row) => row.id === destination.copyOf);
      if (!original) return refuse("missing");
      if (placePolicy(original.route) === "singleton") return refuse("singleton");
      return added({ ...original, id, at: now() });
    }
    const closed = destination.document ? admit(roster, destination.document) : undefined;
    if (closed) return closed;
    const { route, document, work } = destination;
    const declaration = registered(route);
    const opener = { document, work, fields: destination.fields ?? {} };
    const binding = placeBinding(route, opener, declaration);
    const found = places.findLast(
      (row) => row.route === route && placeBinding(route, row, declaration) === binding,
    );
    if (found?.document === document && found.work === work && !Object.keys(opener.fields).length)
      return unchanged(found);
    const retained =
      found?.document === document
        ? found.fields
        : Object.fromEntries(
            Object.entries(found?.fields ?? {}).filter(
              ([field]) => !documentFields(route, declaration).includes(field),
            ),
          );
    const merged = { ...retained, ...opener.fields };
    const followed = followSubject(route, found?.fields ?? {}, merged, opener.fields, declaration);
    const checked = canonical(
      route,
      { ...opener, fields: followed },
      new Set(Object.keys(retained).filter((name) => !Object.hasOwn(opener.fields, name))),
    );
    if (checked.kind === "refused") return checked;
    if (!found) return added({ id, route, document, work, fields: checked.fields, at: now() });
    if (
      found.document === document &&
      found.work === work &&
      sameFields(found.fields, checked.fields)
    )
      return unchanged(found);
    return saved({ ...found, document, work, fields: checked.fields, at: now() });
  }

  const index = places.findIndex(({ id }) => id === act.id);
  const current = places[index];
  if (act.kind === "close-place") {
    return {
      kind: "place-closed",
      places: current ? places.filter(({ id }) => id !== current.id) : places,
    };
  }
  if (!current) return refuse("missing");

  if (act.kind === "retarget-place") {
    const closed = admit(roster, act.document);
    if (closed) return closed;
    if (current.document === act.document) return unchanged(current);
    const owned = new Set(documentFields(current.route, registered(current.route)));
    const kept = Object.fromEntries(
      Object.entries(current.fields).filter(([name]) => !owned.has(name)),
    );
    const fields = followSubject(
      current.route,
      current.fields,
      kept,
      {},
      registered(current.route),
    );
    return saved({ ...current, document: act.document, fields, at: act.at });
  }

  const expected = act.on === null ? null : renamedSince(act.on, journal, act.basis);
  if (current.document !== expected) return refuse("moved");
  const fields: Record<string, JsonValue> = { ...current.fields };
  for (const [name, value] of Object.entries(act.patch))
    if (value === null) delete fields[name];
    else fields[name] = value;
  const followed = followSubject(
    current.route,
    current.fields,
    fields,
    act.patch,
    registered(current.route),
  );
  const checked = canonical(current.route, { ...current, fields: followed });
  if (checked.kind === "refused") return checked;
  if (sameFields(checked.fields, current.fields)) return unchanged(current);
  return saved({ ...current, fields: checked.fields, at: act.at });
}
