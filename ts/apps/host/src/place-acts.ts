import {
  canonicalRouteInput,
  isPlaceRootKey,
  isRouteDefault,
  placeFieldsOf,
  placeFieldsSchema,
  placePolicy,
  THREAD_TABS_MAX,
  type DocumentKey,
  type DocumentLineageEvent,
  type JsonValue,
  type Place,
  type PlaceAct,
  type ShellActRefusal,
  type ShellActResult,
} from "@pe/host-contracts/agent";

type PlaceFields = Place["fields"];
type PlaceShape = Pick<Place, "document" | "work" | "fields">;
type Saved = Omit<Extract<ShellActResult, { kind: "place-saved" }>, "bases">;
type Closed = Omit<Extract<ShellActResult, { kind: "place-closed" }>, "bases">;
type Applied = (Saved | Closed) & { places: readonly Place[] };

export const sameFields = (a: PlaceFields, b: PlaceFields) =>
  canonicalRouteInput(a) === canonicalRouteInput(b);

function documentFields(route: string): readonly string[] {
  const table = placeFieldsOf(route) ?? {};
  return Object.keys(table).filter((name) => table[name]!.document);
}

function followSubject(
  route: string,
  before: PlaceFields,
  after: PlaceFields,
  named: object,
): PlaceFields {
  const table = Object.entries(placeFieldsOf(route) ?? {});
  const spell = (field: NonNullable<ReturnType<typeof placeFieldsOf>>[string], value: unknown) => {
    const parsed = field.schema.safeParse(value);
    return parsed.success ? field.codec.encode(parsed.data) : undefined;
  };
  const moved = table.some(
    ([name, field]) => field.subject && spell(field, before[name]) !== spell(field, after[name]),
  );
  if (!moved) return after;
  const next = { ...after };
  for (const [name, field] of table) {
    if (!field.onSubject || Object.hasOwn(named, name)) continue;
    next[name] = field.onSubject(field.schema.parse(after[name]));
    if (isRouteDefault(field, next[name])) delete next[name];
  }
  return next;
}

export function canonicalPlace(
  route: string,
  place: PlaceShape,
  preserveDefaults?: ReadonlySet<string>,
): { ok: true; fields: PlaceFields } | { ok: false; error: string } {
  const table = placeFieldsOf(route);
  if (!table) return { ok: false, error: `${route} is not a registered route` };
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(place.fields)) {
    const field = isPlaceRootKey(name) ? undefined : table[name];
    if (!field) return { ok: false, error: `a ${route} Place holds no field '${name}'` };
    if (field.share === false) continue;
    const parsed = field.schema.safeParse(value);
    if (!parsed.success)
      return { ok: false, error: `${route} '${name}' does not read: ${JSON.stringify(value)}` };
    if (preserveDefaults?.has(name) || !isRouteDefault(field, parsed.data))
      kept[name] = parsed.data;
  }
  const owned = place.document === null && Object.keys(kept).find((name) => table[name]!.document);
  if (owned) return { ok: false, error: `a ${route} Place on no document holds no '${owned}'` };
  const checked = placeFieldsSchema.safeParse(kept);
  if (!checked.success) return { ok: false, error: checked.error.issues[0]!.message };
  return { ok: true, fields: checked.data };
}

function placeBinding(route: string, place: PlaceShape): string {
  const policy = placePolicy(route);
  if (policy === "singleton") return route;
  const subject = typeof policy === "object" ? policy.subject : undefined;
  return JSON.stringify([
    route,
    place.document,
    place.work,
    subject ? (place.fields[subject] ?? placeFieldsOf(route)?.[subject]?.initial ?? null) : null,
  ]);
}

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
  now = () => new Date().toISOString(),
): Applied | ShellActRefusal {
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
    const checked = canonicalPlace(route, place, preserveDefaults);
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
    const opener = { document, work, fields: destination.fields ?? {} };
    const binding = placeBinding(route, opener);
    const found = places.findLast(
      (row) => row.route === route && placeBinding(route, row) === binding,
    );
    if (found?.document === document && found.work === work && !Object.keys(opener.fields).length)
      return unchanged(found);
    const retained =
      found?.document === document
        ? found.fields
        : Object.fromEntries(
            Object.entries(found?.fields ?? {}).filter(
              ([field]) => !documentFields(route).includes(field),
            ),
          );
    const merged = { ...retained, ...opener.fields };
    const followed = followSubject(route, found?.fields ?? {}, merged, opener.fields);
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
    const owned = new Set(documentFields(current.route));
    const kept = Object.fromEntries(
      Object.entries(current.fields).filter(([name]) => !owned.has(name)),
    );
    const fields = followSubject(current.route, current.fields, kept, {});
    return saved({ ...current, document: act.document, fields, at: act.at });
  }

  const expected = act.on === null ? null : renamedSince(act.on, journal, act.basis);
  if (current.document !== expected) return refuse("moved");
  const fields: Record<string, JsonValue> = { ...current.fields };
  for (const [name, value] of Object.entries(act.patch))
    if (value === null) delete fields[name];
    else fields[name] = value;
  const followed = followSubject(current.route, current.fields, fields, act.patch);
  const checked = canonical(current.route, { ...current, fields: followed });
  if (checked.kind === "refused") return checked;
  if (sameFields(checked.fields, current.fields)) return unchanged(current);
  return saved({ ...current, fields: checked.fields, at: act.at });
}
