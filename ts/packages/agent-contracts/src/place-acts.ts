import type { DocumentKey, DocumentLineageEvent } from "./document-key.ts";
import { canonicalRouteJson } from "./route-graph.ts";
import { THREAD_TABS_MAX, type JsonValue, type Place, type PlaceFields } from "./places.ts";
import {
  canonicalPlace,
  documentFields,
  placeBinding,
  type RegisteredPlace,
} from "./route-address.ts";
import type { PlaceAct, PlaceCommit, ShellActRefusal } from "./shell-state.ts";

/** The live registrations: each route's key, path and field table. */
export type AdmittedRoutes = () => readonly (RegisteredPlace & { key: string })[];

type Saved = Omit<Extract<PlaceCommit, { kind: "place-saved" }>, "bases">;
type Closed = Omit<Extract<PlaceCommit, { kind: "place-closed" }>, "bases">;
type Applied = (Saved | Closed) & { places: readonly Place[] };

/** One spelling of a value, whatever order its keys were written in. */
const spelled = (value: JsonValue) => {
  try {
    return canonicalRouteJson(value);
  } catch {
    // A lone surrogate has no canonical form; its plain JSON still tells it apart.
    return JSON.stringify(value);
  }
};
/** Two stored values are the same JSON, whatever order their keys were written in. */
export const samePlaceValue = (a: JsonValue | undefined, b: JsonValue | undefined) =>
  a !== undefined && b !== undefined && spelled(a) === spelled(b);
/** Two field records hold the same values under the same names. */
const sameFields = (a: PlaceFields, b: PlaceFields) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([name, value]) => samePlaceValue(value, b[name]));

/** Newest-created Place on the binding holding every field named by an opener. */
export function matchingPlace(
  places: readonly Place[],
  route: string,
  opener: Pick<Place, "document" | "work" | "fields">,
) {
  const binding = placeBinding(route, opener);
  return places.findLast(
    (row) =>
      row.route === route &&
      placeBinding(route, row) === binding &&
      Object.entries(opener.fields).every(([name, value]) =>
        samePlaceValue(row.fields[name], value),
      ),
  );
}

/** A saved row must already be canonical under the current declaration. */
export function matchesPlaceDeclaration(place: Place, registered?: RegisteredPlace) {
  const checked = canonicalPlace(place.route, place, registered);
  return checked.ok && sameFields(place.fields, checked.fields);
}

const refuse = (reason: Exclude<ShellActRefusal["reason"], "invalid-place-link">) =>
  ({ kind: "refused", reason }) as const satisfies ShellActRefusal;

/** Why `key` is no destination: the published roster holds it never, or more than once. */
function admit(roster: readonly string[], key: string): ShellActRefusal | undefined {
  const count = roster.filter((open) => open === key).length;
  return count === 1 ? undefined : refuse(count ? "ambiguous" : "closed");
}

/** Document `on` as the Save Ases after the first `seen` journal entries renamed it. */
function renamedSince(on: DocumentKey, journal: readonly DocumentLineageEvent[], seen: number) {
  return journal.slice(seen).reduce((key, move) => (move.fromKey === key ? move.toKey : key), on);
}

/**
 * One Place act over the Places (`PlaceStore.tla`, HostApplies). Every act names a Place by id and
 * carries no row: the host applies it to the row as it stands, and its fields are stored as the
 * route declares them (`canonicalPlace`).
 */
export function applyPlaceIntent(
  places: readonly Place[],
  act: PlaceAct,
  journal: readonly DocumentLineageEvent[] = [],
  /** The published roster's document keys, one per open. */
  roster: readonly string[] = [],
  admittedRoutes?: AdmittedRoutes,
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
  const canonical = (route: string, place: Pick<Place, "document" | "work" | "fields">) => {
    const checked = canonicalPlace(route, place, registered(route));
    return checked.ok
      ? ({ kind: "canonical", fields: checked.fields } as const)
      : ({ kind: "refused", reason: "invalid-place-link", error: checked.error } as const);
  };

  if (act.kind === "open-place") {
    // An opener names only a document the roster holds: no other key is ever stored.
    const closed = act.document ? admit(roster, act.document) : undefined;
    if (closed) return closed;
    // The newest Place on this binding that holds every field the opener names, or a new one
    // seeded with them: an opener never changes a Place that stands (PlaceStore.tla, HostApplies,
    // whose one abstract value stands for the fields a link names).
    const checked = canonical(act.route, { ...act, fields: act.fields ?? {} });
    if (checked.kind === "refused") return checked;
    const found = matchingPlace(places, act.route, { ...act, fields: checked.fields });
    if (found) return unchanged(found);
    const { id, route, document, work } = act;
    return added({ id, route, document, work, fields: checked.fields, at: act.at });
  }

  const index = places.findIndex(({ id }) => id === act.id);
  const current = places[index];
  if (act.kind === "close-place") {
    if (!current) return { kind: "place-closed", next: null, places };
    const rest = places.filter(({ id }) => id !== current.id);
    return {
      kind: "place-closed",
      next: rest[Math.min(index, rest.length - 1)] ?? null,
      places: rest,
    };
  }
  if (!current) return refuse("missing");
  if (act.kind === "duplicate-place") return added({ ...current, id: act.copy, at: act.at });

  if (act.kind === "retarget-place") {
    const closed = admit(roster, act.document);
    if (closed) return closed;
    // Already there: the move this act asks for is the row's, whoever made it.
    if (current.document === act.document) return unchanged(current);
    // The fields its old document owned reset: nothing is remembered per document (ruling 5).
    const owned = new Set(documentFields(current.route, registered(current.route)));
    const fields = Object.fromEntries(
      Object.entries(current.fields).filter(([name]) => !owned.has(name)),
    );
    return saved({ ...current, document: act.document, fields, at: act.at });
  }

  // A field patch: saved while the row is on the document the person saw, as the Save Ases they
  // had not seen renamed it. A Place that moved since keeps its row: the patch's values belong to
  // the old document, so it is refused and never re-applied.
  const expected = act.on === null ? null : renamedSince(act.on, journal, act.basis);
  if (current.document !== expected) return refuse("moved");
  const fields: Record<string, JsonValue> = { ...current.fields };
  for (const [name, value] of Object.entries(act.patch))
    if (value === null) delete fields[name];
    else fields[name] = value;
  const checked = canonical(current.route, { ...current, fields });
  if (checked.kind === "refused") return checked;
  if (sameFields(checked.fields, current.fields)) return unchanged(current);
  return saved({ ...current, fields: checked.fields, at: act.at });
}
