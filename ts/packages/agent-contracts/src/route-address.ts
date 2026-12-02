import { routeDirectory } from "./generated/route-directory.ts";
import { z } from "zod";
import { documentKeyCodec, encodeDocumentKeyForUrl } from "./document-key.ts";
import {
  jsonValue,
  placeFieldsSchema,
  type JsonValue,
  type Place,
  type PlaceFields,
} from "./places.ts";
import { INVALID, type Codec } from "./page-keys.ts";
import {
  codecOf,
  keysWhere,
  setKeys,
  type Fields,
  type Resolve,
  type RouteDeclaration,
  type RouteField,
} from "./route-field.ts";
import { routeAddresses } from "./routes/index.ts";
import { threadListFields } from "./routes/shared.ts";

/**
 * A route's address, deep: `routeAddress(route)` is the one door every caller reaches a route through,
 * its typed Page, URL and link, history rule, transition and Pea's lease, all derived from the
 * fields its address table row (`routes/table.generated.ts`) declares over the kernel in `route-field.ts`; nothing here declares a
 * key. A new capability grows as a member of `RouteAddress`, never as a loose helper beside it.
 */

/* ── Types ───────────────────────────────────────────────────────────────────── */

type Routes = typeof routeAddresses;
export type RouteKey = keyof Routes;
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
/** The fields the address bar holds. */
export type UrlPage<R extends RouteKey> = R extends RouteKey
  ? Closed<Pick<Fielded<R>, UrlKey<R> & keyof Fielded<R>>>
  : never;
/** The fields a link carries: URL keys, drafts excepted. */
export type LinkPage<R extends RouteKey> = R extends RouteKey
  ? Closed<Partial<Pick<Fielded<R>, ShareKey<R> & keyof Fielded<R>>>>
  : never;

export type RouteViewRoute = {
  [R in RouteKey]: Routes[R] extends { agent: object } ? R : never;
}[RouteKey];

/**
 * Root keys that describe the window and never belong to a Place: which Place it shows (`place`),
 * how it frames it, and the recorded point it views (`at`, `atInstance`, `compare`). Stepping
 * through history or turning the desk never saves a Place.
 */
export const windowKeys = [
  "place",
  "shell",
  "desk",
  "facing",
  "at",
  "atInstance",
  "compare",
] as const;

export function withoutWindowKeys(search: URLSearchParams): URLSearchParams {
  const query = new URLSearchParams(search);
  for (const key of windowKeys) query.delete(key);
  return query;
}

/** Root keys a link carries beside any route's fields; no route declares one. */
const carryKeys = ["thread", "target", "work", "fixture", "open"] as const;
export type Carry = Partial<Record<(typeof carryKeys)[number], string>>;
export function serializeRouteQuery(query: URLSearchParams): string {
  const rest = new URLSearchParams(query);
  rest.delete("target");
  const target = documentKeyCodec.safeParse(query.get("target")).data;
  return [rest.toString(), target ? `target=${encodeDocumentKeyForUrl(target)}` : ""]
    .filter(Boolean)
    .join("&");
}
type LinkedPage<R extends RouteKey> = R extends RouteKey
  ? LinkPage<R> & Omit<Carry, keyof FieldsOf<R>>
  : never;

type Moved<P> = { ok: true; page: P; patch: Partial<P> } | { ok: false; error: string };

/** Pea's lease of a mounted view: present on a route that declares `agent`. */
export interface RouteLease<R extends RouteKey> {
  /** What the person sees, and the rule Pea follows when it sets a key. */
  readonly policy: string;
  /** Search words Pea finds the view by, beside its title. */
  readonly finds?: readonly string[];
  /** Input words beside the keys that `resolve` turns into keys. */
  readonly words?: z.ZodObject<Record<string, z.ZodString>>;
  /** Turns the patch Pea wrote into one the lease can take, or refuses it by name. */
  readonly resolve?: Resolve;
  /** The keys Pea reads (`read` and `set`). */
  readonly keys: readonly string[];
  /** The keys Pea sets, each as its value (its field's schema), none extra. */
  readonly fields: z.ZodObject<Record<string, z.ZodType>>;
  /** The patch Pea sends: a nonempty subset of `fields`, each a value. */
  readonly patch: z.ZodType<Record<string, JsonValue>>;
  /** Page → the lease page: every agent key's value. */
  write(page: Partial<RoutePage<R>>): Record<string, JsonValue>;
}

export type RouteAddressProblem = { kind: "non-text"; field: string };

export interface RouteAddress<R extends RouteKey> {
  readonly route: R;
  /** The link target; the web file route of the same path owns it. */
  readonly path: Routes[R]["path"];
  readonly title: string;
  /** The typed Page schema of every declared field; a web page `.extend`s it with Page-only state. */
  readonly schema: R extends RouteKey
    ? z.ZodObject<{ [K in keyof FieldsOf<R> & string]: SchemaOf<FieldsOf<R>[K]> }>
    : never;
  /** Every field at its default: the bare Place. */
  readonly defaults: RoutePage<R>;
  /** The keys the address bar holds. */
  readonly keys: readonly UrlKey<R>[];
  /** Search (router-parsed or raw strings) → the URL page, typed, and the root carry. */
  read(search: Record<string, unknown>): {
    page: UrlPage<R>;
    carry: Carry;
    problems: readonly RouteAddressProblem[];
  };
  /** A Place's stored values → its typed page: each declared field its value, else its default. */
  pageOf(fields: Readonly<Record<string, unknown>>): RoutePage<R>;
  /**
   * Page → the address bar's search: each URL key the page names, a default as `undefined` so a
   * merge drops it. Draft keys (`share: false`) included; this is the address, not a link.
   */
  write(page: Partial<RoutePage<R>>): Record<string, string | undefined>;
  /**
   * The one link builder: a shareable path with the given keys and carry, defaults and drafts
   * dropped. A key that is not a URL key is a type error, and a thrown one for an untyped caller;
   * nothing is read from the current location, so no draft or window key leaks.
   */
  link(page?: LinkPage<R> | LinkedPage<R>, carry?: Carry, options?: { explicit?: boolean }): string;
  /**
   * The one transition rule, the same for a person and for Pea: `patch` (the keys the mover named)
   * over `current`. A named key that breaks the route's `conflict` rule is refused; a key it did
   * not name resets to its default (a mode alone fits its viewport). Field schemas judge one key
   * each and never this rule, so a page reaches it only through here (or `read`, which forgives).
   */
  transition<P extends Partial<RoutePage<R>>>(current: P, patch: Partial<P>): Moved<P>;
  /** A union of routes that mixes leasing and non-leasing ones may or may not hold a lease. */
  readonly agent: [R] extends [RouteViewRoute]
    ? RouteLease<R>
    : [Extract<R, RouteViewRoute>] extends [never]
      ? undefined
      : RouteLease<Extract<R, RouteViewRoute>> | undefined;
}

/* ── Field reads and writes ──────────────────────────────────────────────────── */

/** The router JSON-parses `selected=8081605` into a number and `target={..}` into an object. */
const textOf = (raw: unknown): string | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (Array.isArray(raw)) {
    const items = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).safeParse(raw);
    return items.success ? items.data.join(",") : undefined;
  }
  if (typeof raw !== "object") return undefined;
  try {
    return JSON.stringify(raw);
  } catch {
    return undefined;
  }
};

/** One field from raw search or lease text; malformed or refused falls to the default. */
const readField = (field: RouteField, raw: unknown, refuse: () => void = () => {}): unknown => {
  if (raw !== null && typeof raw === "object") {
    const typed = field.schema.safeParse(raw);
    if (typed.success) return typed.data;
  }
  const text = textOf(raw);
  if (text === undefined && raw != null) refuse();
  const decoded = text === undefined ? undefined : field.codec.decode(text);
  // `INVALID` reads as absent (the default); a decoded `null` is a value the schema judges.
  const parsed = field.schema.safeParse(decoded === INVALID ? undefined : decoded);
  return parsed.success ? parsed.data : field.schema.parse(undefined);
};

/** Undefined when the value is its default (or absent), so the address stays bare. */
const writeField = (field: RouteField, value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const initial = field.schema.parse(undefined);
  const encoded = field.codec.encode(value);
  return initial !== undefined && encoded === field.codec.encode(initial) ? undefined : encoded;
};

/* ── The address ─────────────────────────────────────────────────────────────── */

type Page = Record<string, unknown>;

function build(route: RouteKey) {
  const spec = routeAddresses[route] as RouteDeclaration;
  const fields: Fields = { ...threadListFields, ...spec.fields };
  const conflict = spec.conflict;
  const urlKeys = Object.keys(fields);
  const agentKeys = keysWhere(fields, (field) => !!field.agent);
  const initial = (key: string) => fields[key]!.schema.parse(undefined);
  const defaults = Object.fromEntries(Object.keys(fields).map((key) => [key, initial(key)]));

  /** `page` with each key that breaks the `conflict` rule reset to its default. */
  const settle = (page: Page): Page => {
    let settled = page;
    for (let found = conflict?.(settled); found; found = conflict?.(settled)) {
      if (settled[found.key] === initial(found.key))
        throw Error(`${route}: ${found.key}'s default breaks its own rule`);
      settled = { ...settled, [found.key]: initial(found.key) };
    }
    return settled;
  };

  const transition = (current: Page, patch: Page): Moved<Page> => {
    const settled: Page = { ...patch };
    for (;;) {
      const page = { ...current, ...settled };
      const found = conflict?.(page);
      if (!found) return { ok: true, page, patch: settled };
      if (found.key in patch || found.key in settled) return { ok: false, error: found.error };
      settled[found.key] = initial(found.key);
    }
  };

  const read = (search: Page) => {
    const problems: RouteAddressProblem[] = [];
    const page = settle(
      Object.fromEntries(
        urlKeys.map((key) => [
          key,
          readField(fields[key]!, search[key], () =>
            problems.push({ kind: "non-text", field: key }),
          ),
        ]),
      ),
    );
    const carry: Carry = {};
    for (const key of carryKeys) {
      const value =
        key === "target"
          ? documentKeyCodec.safeParse(search[key]).data
          : textOf(search[key])?.trim();
      if (value) carry[key] = value;
      else if (search[key] != null) problems.push({ kind: "non-text", field: key });
    }
    return { page, carry, problems };
  };

  const link = (page: Page = {}, carry: Carry = {}, { explicit = false } = {}) => {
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
      const written =
        explicit && value !== undefined ? field.codec.encode(value) : writeField(field, value);
      if (written !== undefined) params.set(key, written);
    }
    for (const key of carryKeys) if (carry[key]) params.set(key, carry[key]);
    const search = serializeRouteQuery(params);
    return `${spec.path}${search ? `?${search}` : ""}`;
  };

  return {
    route,
    path: spec.path,
    title: spec.title,
    schema: z.object(Object.fromEntries(Object.entries(fields).map(([key, f]) => [key, f.schema]))),
    defaults,
    keys: urlKeys,
    read,
    pageOf: (values: Readonly<Record<string, unknown>>) =>
      Object.fromEntries(
        Object.entries(fields).map(([key, field]) => {
          const parsed = field.schema.safeParse(values[key]);
          return [key, parsed.success ? parsed.data : field.schema.parse(undefined)];
        }),
      ),
    write: (page: Page) =>
      Object.fromEntries(
        urlKeys
          .filter((key) => key in page)
          .map((key) => [key, writeField(fields[key]!, page[key])]),
      ),
    link,
    transition,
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
    resolve:
      spec.resolve &&
      ((input: Record<string, unknown>, facts: Record<string, unknown>) => {
        const shared = Object.fromEntries(
          Object.entries(input).filter(([key]) => Object.hasOwn(threadListFields, key)),
        );
        const own = Object.fromEntries(
          Object.entries(input).filter(([key]) => !Object.hasOwn(threadListFields, key)),
        );
        const checked = Object.keys(shared).length ? named.safeParse(shared) : undefined;
        if (checked && !checked.success)
          return { ok: false as const, error: checked.error.message };
        const resolved =
          Object.keys(own).length || !checked
            ? spec.resolve!(own, facts)
            : { ok: true as const, patch: {} };
        return resolved.ok
          ? { ok: true as const, patch: { ...resolved.patch, ...checked?.data } }
          : resolved;
      }),
    keys: agentKeys,
    fields: sets,
    patch: named,
    write: (page: Page) =>
      Object.fromEntries(
        agentKeys.flatMap((key) => {
          const value = jsonValue.safeParse(page[key] ?? fields[key]!.schema.parse(undefined));
          return value.success ? [[key, value.data]] : [];
        }),
      ),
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

/**
 * One field as a Place holds it: the value's schema, the one codec that spells it in a link, its
 * default (a Place leaves a default absent), and who owns it. Every route kind has one table of
 * these: a builtin's from its address row, a registered Pod's from its live admission.
 */
export interface PlaceField {
  readonly schema: z.ZodType;
  readonly codec: Codec<unknown>;
  readonly initial: unknown;
  /** A draft: never stored, never linked. */
  readonly share?: false;
  /** The document the Place is on owns it: it resets when the Place moves (ruling 5). */
  readonly document?: true;
}
export type PlaceFieldTable = Readonly<Record<string, PlaceField>>;
/** A registered route as live admission projects it: its path and its field table. */
export interface RegisteredPlace {
  readonly address: string;
  readonly place: PlaceFieldTable;
}

/** A declared field as its table holds it; a field naming no codec has its type's (`codecOf`). */
export function placeField<T>(field: {
  schema: z.ZodType;
  codec?: Codec<T> | undefined;
  initial?: unknown;
  share?: boolean | undefined;
  document?: boolean | undefined;
}): PlaceField {
  return {
    schema: field.schema,
    // A declared codec takes its own field's values; the table holds it as any field's.
    codec: (field.codec as Codec<unknown> | undefined) ?? codecOf(field.schema),
    initial: field.initial === undefined ? field.schema.safeParse(undefined).data : field.initial,
    ...(field.share === false ? { share: false as const } : {}),
    ...(field.document ? { document: true as const } : {}),
  };
}

const builtinTables = new Map<RouteKey, PlaceFieldTable>();
/** The fields a Place of `route` holds: a builtin's declaration, else its live registration. */
export function placeFieldsOf(route: string, registered?: RegisteredPlace): PlaceFieldTable | null {
  const builtin = routeOf(route);
  if (!builtin) return registered?.place ?? null;
  if (placePolicy(builtin) === "none") return null;
  let table = builtinTables.get(builtin);
  if (!table) {
    const fields: Fields = { ...threadListFields, ...routeAddresses[builtin].fields };
    table = Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, placeField(f)]));
    builtinTables.set(builtin, table);
  }
  return table;
}

/** Root keys no Place stores as a field: the window's, the shell's, and its own columns. */
const notFields = new Set<string>([...windowKeys, ...carryKeys]);

/** `value` is `field`'s default, which a Place leaves absent. */
const isDefault = (field: PlaceField, value: unknown) =>
  field.initial !== undefined && field.codec.encode(value) === field.codec.encode(field.initial);

/** The document a link names (`target`), or null. */
export const linkDocument = (search: URLSearchParams) =>
  documentKeyCodec.safeParse(search.get("target")).data ?? null;

/**
 * Fields in their link spelling → their values, each by its declared codec: the one way link text
 * becomes a value. A `null` (a reset) stays `null`. `canonicalPlace` checks the values where they
 * are stored.
 */
export function placeValues(
  route: string,
  texts: Iterable<readonly [string, string | null]>,
  registered?: RegisteredPlace,
): { ok: true; fields: Record<string, JsonValue> } | { ok: false; error: string } {
  const table = placeFieldsOf(route, registered);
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
  registered?: RegisteredPlace,
): { ok: true; opener: PlaceShape } | { ok: false; error: string } {
  const named = [...search].filter(([name]) => !notFields.has(name));
  const read = placeValues(route, named, registered);
  if (!read.ok) return read;
  const work = search.get("work") || null;
  return { ok: true, opener: { document: linkDocument(search), work, fields: read.fields } };
}

/** A Place's search, as a link carries it: each field in its link spelling, its document and Work. */
export function placeSearch(
  { route, document, work, fields }: PlaceShape & Pick<Place, "route">,
  registered?: RegisteredPlace,
): URLSearchParams {
  const table = placeFieldsOf(route, registered);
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
export function placeLink(
  path: string,
  place: PlaceShape & Pick<Place, "route">,
  registered?: RegisteredPlace,
): string {
  const search = placeSearch(place, registered).toString();
  return `${path}${search ? `?${search}` : ""}`;
}

/** The field names the document a Place of `route` is on owns: they reset when it moves. */
export function documentFields(route: string, registered?: RegisteredPlace): readonly string[] {
  const table = placeFieldsOf(route, registered) ?? {};
  return Object.keys(table).filter((name) => table[name]!.document);
}

/**
 * A Place's fields, canonical for its route, or why they are not. Each value must be one its
 * field's schema takes; any other name is refused. A builtin with no web module also holds the
 * route's rule between fields (a module holds its own). A field at its default and a draft
 * (`share: false`) are not stored. A field the document owns needs a Place on a document.
 */
export function canonicalPlace(
  route: string,
  place: PlaceShape,
  registered?: RegisteredPlace,
  preserveDefaults?: ReadonlySet<string>,
): { ok: true; fields: PlaceFields } | { ok: false; error: string } {
  const table = placeFieldsOf(route, registered);
  if (!table) return { ok: false, error: `${route} is not a registered route` };
  let page: Page = {};
  for (const [name, value] of Object.entries(place.fields)) {
    const field = notFields.has(name) ? undefined : table[name];
    if (!field) return { ok: false, error: `a ${route} Place holds no field '${name}'` };
    if (field.share === false) continue;
    const parsed = field.schema.safeParse(value);
    if (!parsed.success)
      return { ok: false, error: `${route} '${name}' does not read: ${JSON.stringify(value)}` };
    page[name] = parsed.data;
  }
  const builtin = routeOf(route);
  if (builtin && !("module" in routeAddresses[builtin])) {
    const at = routeAddress(builtin);
    // The route's rule between fields, as a move from the bare Place: a named key that breaks
    // it is refused, so a stored Place is never one `read` would silently fit.
    const moved = at.transition(at.read({}).page, page);
    if (!moved.ok) return { ok: false, error: `${route} Place: ${moved.error}` };
    page = moved.patch;
  }
  const kept = Object.fromEntries(
    Object.entries(page).filter(
      ([name, value]) => preserveDefaults?.has(name) || !isDefault(table[name]!, value),
    ),
  );
  // A Place on no document holds nothing a document owns (`PlaceStore.tla`, the rows invariant).
  const owned = place.document === null && Object.keys(kept).find((name) => table[name]!.document);
  if (owned) return { ok: false, error: `a ${route} Place on no document holds no '${owned}'` };
  const checked = placeFieldsSchema.safeParse(kept);
  if (!checked.success) return { ok: false, error: checked.error.issues[0]!.message };
  return { ok: true, fields: checked.data };
}

export function placePolicy(route: string) {
  const key = routeOf(route);
  const declaration = key ? routeAddresses[key] : undefined;
  return declaration && "placePolicy" in declaration ? declaration.placePolicy : undefined;
}

/** Which Places an opener finds, as declared by the route. */
export function placeBinding(
  route: string,
  place: PlaceShape,
  registered?: RegisteredPlace,
): string {
  const policy = placePolicy(route);
  if (policy === "singleton") return route;
  const subject = typeof policy === "object" ? policy.subject : undefined;
  return JSON.stringify([
    route,
    place.document,
    place.work,
    subject
      ? (place.fields[subject] ?? placeFieldsOf(route, registered)?.[subject]?.initial ?? null)
      : null,
  ]);
}

/* ── The registry ────────────────────────────────────────────────────────────── */

// `Object.keys` types its keys as `string`; these are exactly the registry's.
export const routeKeys = Object.keys(routeAddresses) as [RouteKey, ...RouteKey[]];

/** The route a key names, or null: the check for a route that arrives as text. */
export const routeOf = (key: string): RouteKey | null =>
  routeKeys.find((route) => route === key) ?? null;

/** The route whose path `pathname` is, or null. */
export const routeAt = (pathname: string): RouteKey | null =>
  routeKeys.find((key) => routeAddresses[key].path === pathname) ?? null;

/** The routes that lease a mounted view to Pea. */
// `filter` cannot narrow by a declaration's `agent` member; `RouteViewRoute` is the same rule, typed.
export const routeViewRoutes = routeDirectory
  .map(({ directory }) => (directory.path.slice(1) || "home") as RouteKey)
  .filter((route) => route in routeAddresses && "agent" in routeAddresses[route]) as [
  RouteViewRoute,
  ...RouteViewRoute[],
];
