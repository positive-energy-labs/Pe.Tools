import { z } from "zod";
import { documentKeyCodec } from "./document-key.ts";
import {
  jsonValue,
  placeFieldsSchema,
  type JsonValue,
  type Place,
  type PlaceFields,
} from "./places.ts";
import {
  keysWhere,
  setKeys,
  type Fields,
  type RouteDeclaration,
  type RouteField,
} from "./route-field.ts";
import { carryKeys, serializeRouteQuery, windowKeys, type Carry } from "./route-query.ts";
import { routeDeclarations, type RouteKey } from "./route-manifest.ts";
export type { RouteKey } from "./route-manifest.ts";
import { threadListFields } from "./routes/shared.ts";
export {
  placeQuery,
  routeCarry,
  serializeRouteQuery,
  windowHeldKeys,
  windowKeys,
  withoutWindowKeys,
  type Carry,
} from "./route-query.ts";

/**
 * A route's typed page, URL, link and Pea lease derive from its declared fields.
 */

/* ── Types ───────────────────────────────────────────────────────────────────── */

type Routes = typeof routeDeclarations;
type FieldsOf<R extends RouteKey> = Routes[R]["fields"] & typeof threadListFields;
type SchemaOf<F> = F extends { schema: infer S extends z.ZodType } ? S : never;
type KeysWhere<F, M> = { [K in keyof F]: F[K] extends M ? K : never }[keyof F] & string;

/*
 * Each page type distributes over a union of routes: a caller that knows the route only as
 * `RouteKey` gets the union of every route's page, narrowed by `in`, never the near-empty
 * intersection of their keys; so `RouteAddress<RouteKey>` is any route's address, still typed.
 */

/** A page with no keys is closed: a bare `{}` member would let a union of pages take any object. */
type Closed<T> = [keyof T] extends [never] ? Record<string, never> : T;
type Fielded<R extends RouteKey> = {
  [K in keyof FieldsOf<R>]: z.output<SchemaOf<FieldsOf<R>[K]>>;
};
type UrlKey<R extends RouteKey> = R extends RouteKey ? keyof FieldsOf<R> & string : never;
type ShareKey<R extends RouteKey> = Exclude<UrlKey<R>, KeysWhere<FieldsOf<R>, { share: false }>>;

/** Every declared field of a route, typed. */
export type RoutePage<R extends RouteKey> = R extends RouteKey ? Closed<Fielded<R>> : never;
/** The fields a link carries: URL keys, drafts excepted. */
type LinkPage<R extends RouteKey> = R extends RouteKey
  ? Closed<Partial<Pick<Fielded<R>, ShareKey<R> & keyof Fielded<R>>>>
  : never;

type AddressWithLease = {
  [R in RouteKey]: Routes[R] extends { agent: object } ? R : never;
}[RouteKey];
export type RouteViewRoute = {
  [R in AddressWithLease]: Routes[R] extends { manifest: object } ? R : never;
}[AddressWithLease];

type LinkedPage<R extends RouteKey> = R extends RouteKey
  ? LinkPage<R> & Omit<Carry, keyof FieldsOf<R>>
  : never;

/** Pea's lease of a mounted view: present on a route that declares `agent`. */
interface RouteLease {
  /** What the person sees, and the rule Pea follows when it sets a key. */
  readonly policy: string;
  /** The keys Pea reads (`read` and `set`). */
  readonly keys: readonly string[];
  /** The keys Pea sets, each as its value (its field's schema), none extra. */
  readonly fields: z.ZodObject<Record<string, z.ZodType>>;
  /** The patch Pea sends: a nonempty subset of `fields`, each a value. */
  readonly patch: z.ZodType<Record<string, JsonValue>>;
}

interface RouteAddress<R extends RouteKey> {
  /** The link target; the web file route of the same path owns it. */
  readonly path: Routes[R]["path"];
  readonly fields: Readonly<Fields>;
  readonly title: string;
  /** The typed Page schema of every declared field; a web page `.extend`s it with Page-only state. */
  readonly schema: R extends RouteKey
    ? z.ZodObject<{ [K in keyof FieldsOf<R> & string]: SchemaOf<FieldsOf<R>[K]> }>
    : never;
  /** A Place's stored values → its typed page: each declared field its value, else its default. */
  pageOf(fields: Readonly<Record<string, unknown>>): RoutePage<R>;
  /**
   * The one link builder: a shareable path with the given keys and carry, defaults and drafts
   * dropped. A key that is not a URL key is a type error, and a thrown one for an untyped caller;
   * nothing is read from the current location, so no draft or window key leaks.
   */
  link(page?: LinkPage<R> | LinkedPage<R>, carry?: Carry): string;
  /** A union of routes that mixes leasing and non-leasing ones may or may not hold a lease. */
  readonly agent: [R] extends [AddressWithLease]
    ? RouteLease
    : [Extract<R, AddressWithLease>] extends [never]
      ? undefined
      : RouteLease | undefined;
}

/* ── The address ─────────────────────────────────────────────────────────────── */

type Page = Record<string, unknown>;

function build(route: RouteKey) {
  const spec = routeDeclarations[route] as RouteDeclaration;
  // Shared fields supply their defaults. Derive the rest once for this address.
  const fields: Fields = Object.fromEntries(
    Object.entries<RouteField>({ ...threadListFields, ...spec.fields }).map(([name, field]) => [
      name,
      field.initial === undefined
        ? { ...field, initial: field.schema.safeParse(undefined).data }
        : field,
    ]),
  );
  const agentKeys = keysWhere(fields, (field) => !!field.agent);
  const link = (page: Page = {}, carry: Carry = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(page)) {
      const field = fields[key];
      if (!field && carryKeys.some((name) => name === key)) {
        if (value !== undefined && typeof value !== "string")
          throw Error(`${route} shell key '${key}' must be text`);
        if (value) params.set(key, value);
        continue;
      }
      if (!field) throw Error(`${route} links carry no '${key}'`);
      if (field.share === false) continue;
      if (value !== undefined && !isDefault(field, value))
        params.set(key, field.codec.encode(value));
    }
    for (const key of carryKeys) if (carry[key]) params.set(key, carry[key]);
    const search = serializeRouteQuery(params);
    return `${spec.path}${search ? `?${search}` : ""}`;
  };

  return {
    path: spec.path,
    fields,
    title: spec.title,
    schema: z.object(Object.fromEntries(Object.entries(fields).map(([key, f]) => [key, f.schema]))),
    pageOf: (values: Readonly<Record<string, unknown>>) =>
      Object.fromEntries(
        Object.entries(fields).map(([key, field]) => {
          const parsed = field.schema.safeParse(values[key]);
          return [key, parsed.success ? parsed.data : field.schema.parse(undefined)];
        }),
      ),
    link,
    agent: spec.agent && lease(fields, agentKeys, spec.agent),
  };
}

function lease(fields: Fields, agentKeys: string[], spec: NonNullable<RouteDeclaration["agent"]>) {
  const sets = z.strictObject(
    Object.fromEntries(setKeys(fields).map((key) => [key, fields[key]!.schema])),
  );
  const patch = sets
    .partial()
    .refine((value) => Object.keys(value).length > 0, "a patch names at least one key");
  // A patch names keys and their values; the field schemas check them and `canonicalPlace` stores them.
  const named = z
    .record(z.string(), jsonValue)
    .refine((value) => patch.safeParse(value).success, "a patch names settable keys and values")
    .refine((value) => Object.keys(value).length > 0, "a patch names at least one key");
  return {
    ...spec,
    keys: agentKeys,
    fields: sets,
    patch: named,
  };
}

const built = new Map<RouteKey, ReturnType<typeof build>>();

/**
 * The route's one deep address; the same object on every call. A route known only as `RouteKey`
 * gets any route's address: its pages are the union of every route's, narrowed by `in`.
 */
export function routeAddress<R extends RouteKey>(route: R): RouteAddress<R> {
  let found = built.get(route);
  if (!found) built.set(route, (found = build(route)));
  // `build` runs over untyped fields; the address table row is what types them.
  return found as unknown as RouteAddress<R>;
}

/* ── A Place's fields (the host's record, `places.ts`) ─────────────────────────── */

type PlaceShape = Pick<Place, "document" | "work" | "fields">;

/** Only a declared route that allows Places can own saved fields. */
export function placeFieldsOf(route: string) {
  const key = routeOf(route);
  return key && placePolicy(key) !== "none" ? routeAddress(key).fields : null;
}

/** Root keys no Place stores as a field: the window's, the shell's, and its own columns. */
const notFields = new Set<string>([...windowKeys, ...carryKeys]);

/** `value` is `field`'s default, which a Place leaves absent. */
const isDefault = (field: RouteField, value: unknown) =>
  field.initial !== undefined && field.codec.encode(value) === field.codec.encode(field.initial);

/** The document a link names (`target`), or null. */
export const linkDocument = (search: URLSearchParams) =>
  documentKeyCodec.safeParse(search.get("target")).data ?? null;

/**
 * Fields in their link spelling → their values, each by its declared codec: the one way link text
 * becomes a value. A `null` (a reset) stays `null`. `canonicalPlace` checks the values where they
 * are stored.
 */
function placeValues(
  route: string,
  texts: Iterable<readonly [string, string | null]>,
): { ok: true; fields: Record<string, JsonValue> } | { ok: false; error: string } {
  const table = placeFieldsOf(route);
  if (!table) return { ok: false, error: `${route} is not a registered route` };
  const fields: Record<string, JsonValue> = {};
  for (const [name, text] of texts) {
    const field = notFields.has(name) ? undefined : table[name];
    if (!field) return { ok: false, error: `a ${route} Place holds no field '${name}'` };
    const json = jsonValue.safeParse(text === null ? null : field.codec.decode(text));
    if (!json.success) return { ok: false, error: `${route} '${name}' does not read: ${text}` };
    fields[name] = json.data;
  }
  return { ok: true, fields };
}

/**
 * An opener read from a link (a paste, a bookmark, a Page's link, Pea's open): its document, its
 * Work and its fields as values. Nothing else in the search belongs to a Place.
 */
export function openerOf(
  route: string,
  search: URLSearchParams,
): { ok: true; opener: PlaceShape } | { ok: false; error: string } {
  const named = [...search].filter(([name]) => !notFields.has(name));
  const read = placeValues(route, named);
  if (!read.ok) return read;
  const work = search.get("work") || null;
  return { ok: true, opener: { document: linkDocument(search), work, fields: read.fields } };
}

/** A Place's search, as a link carries it: each field in its link spelling, its document and Work. */
export function placeSearch({
  route,
  document,
  work,
  fields,
}: PlaceShape & Pick<Place, "route">): URLSearchParams {
  const table = placeFieldsOf(route);
  const search = new URLSearchParams();
  // A stored row is canonical for its route; a withdrawn route's fields have no spelling left.
  for (const [name, value] of Object.entries(fields)) {
    const field = table?.[name];
    if (field) search.set(name, field.codec.encode(value));
  }
  if (work) search.set("work", work);
  if (document) search.set("target", document);
  return new URLSearchParams(serializeRouteQuery(search));
}

/** A link to send: the route's path and the Place's search (Ctrl+L, Pea's and Pages' links). */
export function placeLink(path: string, place: PlaceShape & Pick<Place, "route">): string {
  const search = placeSearch(place).toString();
  return `${path}${search ? `?${search}` : ""}`;
}

/** The field names the document a Place of `route` is on owns: they reset when it moves. */
export function documentFields(route: string): readonly string[] {
  const table = placeFieldsOf(route) ?? {};
  return Object.keys(table).filter((name) => table[name]!.document);
}

/**
 * `after` as one write that moved the route's subject from `before` stores it: each `onSubject`
 * field the write did not `name` takes its subject value (absent at its default). Unchanged when
 * the subject stayed.
 */
export function followSubject(
  route: string,
  before: PlaceFields,
  after: PlaceFields,
  named: object,
): PlaceFields {
  const table = Object.entries(placeFieldsOf(route) ?? {});
  // A value its schema refuses spells as nothing here; `canonicalPlace` refuses it after.
  const spell = (field: RouteField, value: unknown) => {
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
    if (isDefault(field, next[name])) delete next[name];
  }
  return next;
}

/**
 * A Place's fields, canonical for its route, or why they are not. Each value must be one its
 * field's schema takes. Any other name is refused. A field at its default and a draft
 * (`share: false`) are not stored. A field the document owns needs a Place on a document.
 */
export function canonicalPlace(
  route: string,
  place: PlaceShape,
  preserveDefaults?: ReadonlySet<string>,
): { ok: true; fields: PlaceFields } | { ok: false; error: string } {
  const table = placeFieldsOf(route);
  if (!table) return { ok: false, error: `${route} is not a registered route` };
  const kept: Page = {};
  for (const [name, value] of Object.entries(place.fields)) {
    const field = notFields.has(name) ? undefined : table[name];
    if (!field) return { ok: false, error: `a ${route} Place holds no field '${name}'` };
    if (field.share === false) continue;
    const parsed = field.schema.safeParse(value);
    if (!parsed.success)
      return { ok: false, error: `${route} '${name}' does not read: ${JSON.stringify(value)}` };
    if (preserveDefaults?.has(name) || !isDefault(field, parsed.data)) kept[name] = parsed.data;
  }
  // A Place on no document holds nothing a document owns (`PlaceStore.tla`, the rows invariant).
  const owned = place.document === null && Object.keys(kept).find((name) => table[name]!.document);
  if (owned) return { ok: false, error: `a ${route} Place on no document holds no '${owned}'` };
  const checked = placeFieldsSchema.safeParse(kept);
  if (!checked.success) return { ok: false, error: checked.error.issues[0]!.message };
  return { ok: true, fields: checked.data };
}

export function placePolicy(route: string) {
  const key = routeOf(route);
  const declaration = key ? routeDeclarations[key] : undefined;
  return declaration && "placePolicy" in declaration ? declaration.placePolicy : undefined;
}

/** Which Places an opener finds, as declared by the route. */
export function placeBinding(route: string, place: PlaceShape): string {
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

/* ── The registry ────────────────────────────────────────────────────────────── */

// `Object.keys` types its keys as `string`; these are exactly the registry's.
export const routeKeys = Object.keys(routeDeclarations) as [RouteKey, ...RouteKey[]];

/** The route a key names, or null: the check for a route that arrives as text. */
export const routeOf = (key: string): RouteKey | null =>
  routeKeys.find((route) => route === key) ?? null;

/** The route whose path `pathname` is, or null. */
export const routeAt = (pathname: string): RouteKey | null =>
  routeKeys.find((key) => routeDeclarations[key].path === pathname) ?? null;

/** The routes that lease a mounted view to Pea. */
export const routeViewRoutes = routeKeys.filter((key): key is RouteViewRoute => {
  const route = routeDeclarations[key];
  return "manifest" in route && "agent" in route;
});
