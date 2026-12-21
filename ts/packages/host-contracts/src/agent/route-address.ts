import { z } from "zod";
import { documentKeyCodec } from "./document-key.ts";
import { INVALID, type Codec } from "./page-keys.ts";
import {
  jsonValue,
  placeFieldsSchema,
  type JsonValue,
  type Place,
  type PlaceFields,
} from "./places.ts";
import {
  codecOf,
  keysWhere,
  setKeys,
  type Fields,
  type Resolve,
  type RouteDeclaration,
  type RouteField,
} from "./route-field.ts";
import { carryKeys, serializeRouteQuery, windowKeys, type Carry } from "./route-query.ts";
import { routeDeclarations, type RouteKey } from "./route-manifest.ts";
export type { RouteKey } from "./route-manifest.ts";
import { threadListFields } from "./routes/shared.ts";
export {
  placeQuery,
  serializeRouteQuery,
  windowHeldKeys,
  windowKeys,
  withoutWindowKeys,
  type Carry,
} from "./route-query.ts";

type Routes = typeof routeDeclarations;
type FieldsOf<R extends RouteKey> = Routes[R]["fields"] & typeof threadListFields;
type SchemaOf<F> = F extends { schema: infer S extends z.ZodType } ? S : never;
type KeysWhere<F, M> = { [K in keyof F]: F[K] extends M ? K : never }[keyof F] & string;

type Closed<T> = [keyof T] extends [never] ? Record<string, never> : T;
type Fielded<R extends RouteKey> = {
  [K in keyof FieldsOf<R>]: z.output<SchemaOf<FieldsOf<R>[K]>>;
};
type UrlKey<R extends RouteKey> = R extends RouteKey ? keyof FieldsOf<R> & string : never;
type ShareKey<R extends RouteKey> = Exclude<UrlKey<R>, KeysWhere<FieldsOf<R>, { share: false }>>;

export type RoutePage<R extends RouteKey> = R extends RouteKey ? Closed<Fielded<R>> : never;
export type UrlPage<R extends RouteKey> = R extends RouteKey
  ? Closed<Pick<Fielded<R>, UrlKey<R> & keyof Fielded<R>>>
  : never;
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

type Moved<P> = { ok: true; page: P; patch: Partial<P> } | { ok: false; error: string };

interface RouteLease {
  readonly policy: string;
  readonly finds?: readonly string[];
  readonly words?: z.ZodObject<Record<string, z.ZodString>>;
  readonly resolve?: Resolve;
  readonly keys: readonly string[];
  readonly fields: z.ZodObject<Record<string, z.ZodType>>;
  readonly patch: z.ZodType<Record<string, JsonValue>>;
}

interface RouteAddress<R extends RouteKey> {
  readonly path: Routes[R]["path"];
  readonly title: string;
  readonly schema: R extends RouteKey
    ? z.ZodObject<{ [K in keyof FieldsOf<R> & string]: SchemaOf<FieldsOf<R>[K]> }>
    : never;
  read(search: Record<string, unknown>): {
    page: UrlPage<R>;
    carry: Carry;
  };
  pageOf(fields: Readonly<Record<string, unknown>>): RoutePage<R>;
  link(page?: LinkPage<R> | LinkedPage<R>, carry?: Carry): string;
  transition<P extends Partial<RoutePage<R>>>(current: P, patch: Partial<P>): Moved<P>;
  readonly agent: [R] extends [AddressWithLease]
    ? RouteLease
    : [Extract<R, AddressWithLease>] extends [never]
      ? undefined
      : RouteLease | undefined;
}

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

const readField = (field: RouteField, raw: unknown): unknown => {
  if (raw !== null && typeof raw === "object") {
    const typed = field.schema.safeParse(raw);
    if (typed.success) return typed.data;
  }
  const text = textOf(raw);
  const decoded = text === undefined ? undefined : field.codec.decode(text);
  const parsed = field.schema.safeParse(decoded === INVALID ? undefined : decoded);
  return parsed.success ? parsed.data : field.schema.parse(undefined);
};

const writeField = (field: RouteField, value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const initial = field.schema.parse(undefined);
  const encoded = field.codec.encode(value);
  return initial !== undefined && encoded === field.codec.encode(initial) ? undefined : encoded;
};

type Page = Record<string, unknown>;

function build(route: RouteKey) {
  const spec = routeDeclarations[route] as RouteDeclaration;
  const fields: Fields = { ...threadListFields, ...spec.fields };
  const conflict = spec.conflict;
  const urlKeys = Object.keys(fields);
  const agentKeys = keysWhere(fields, (field) => !!field.agent);
  const initial = (key: string) => fields[key]!.schema.parse(undefined);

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
    const page = settle(
      Object.fromEntries(urlKeys.map((key) => [key, readField(fields[key]!, search[key])])),
    );
    const carry: Carry = {};
    for (const key of carryKeys) {
      const value =
        key === "target"
          ? documentKeyCodec.safeParse(search[key]).data
          : textOf(search[key])?.trim();
      if (value) carry[key] = value;
    }
    return { page, carry };
  };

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
      const written = writeField(field, value);
      if (written !== undefined) params.set(key, written);
    }
    for (const key of carryKeys) if (carry[key]) params.set(key, carry[key]);
    const search = serializeRouteQuery(params);
    return `${spec.path}${search ? `?${search}` : ""}`;
  };

  return {
    path: spec.path,
    title: spec.title,
    schema: z.object(Object.fromEntries(Object.entries(fields).map(([key, f]) => [key, f.schema]))),
    read,
    pageOf: (values: Readonly<Record<string, unknown>>) =>
      Object.fromEntries(
        Object.entries(fields).map(([key, field]) => {
          const parsed = field.schema.safeParse(values[key]);
          return [key, parsed.success ? parsed.data : field.schema.parse(undefined)];
        }),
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
  };
}

const built = new Map<RouteKey, ReturnType<typeof build>>();

export function routeAddress<R extends RouteKey>(route: R): RouteAddress<R> {
  let found = built.get(route);
  if (!found) built.set(route, (found = build(route)));
  return found as unknown as RouteAddress<R>;
}

type PlaceShape = Pick<Place, "document" | "work" | "fields">;

interface PlaceField {
  readonly schema: z.ZodType;
  readonly codec: Codec<unknown>;
  readonly initial: unknown;
  readonly share?: false;
  readonly document?: true;
  readonly subject?: true;
  readonly onSubject?: (value: unknown) => JsonValue;
}
export type PlaceFieldTable = Readonly<Record<string, PlaceField>>;
export interface RegisteredPlace {
  readonly address: string;
  readonly place: PlaceFieldTable;
}

function placeField<T>(field: {
  schema: z.ZodType;
  codec?: Codec<T> | undefined;
  initial?: unknown;
  share?: boolean | undefined;
  document?: boolean | undefined;
  subject?: boolean | undefined;
  onSubject?: ((value: unknown) => JsonValue) | undefined;
}): PlaceField {
  return {
    schema: field.schema,
    codec: (field.codec as Codec<unknown> | undefined) ?? codecOf(field.schema),
    initial: field.initial === undefined ? field.schema.safeParse(undefined).data : field.initial,
    ...(field.share === false ? { share: false as const } : {}),
    ...(field.document ? { document: true as const } : {}),
    ...(field.subject ? { subject: true as const } : {}),
    ...(field.onSubject ? { onSubject: field.onSubject } : {}),
  };
}

const builtinTables = new Map<RouteKey, PlaceFieldTable>();
export function placeFieldsOf(route: string, registered?: RegisteredPlace): PlaceFieldTable | null {
  const builtin = routeOf(route);
  if (!builtin) return registered?.place ?? null;
  if (placePolicy(builtin) === "none") return null;
  let table = builtinTables.get(builtin);
  if (!table) {
    const fields: Fields = { ...threadListFields, ...routeDeclarations[builtin].fields };
    table = Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, placeField(f)]));
    builtinTables.set(builtin, table);
  }
  return table;
}

const notFields = new Set<string>([...windowKeys, ...carryKeys]);

const isDefault = (field: PlaceField, value: unknown) =>
  field.initial !== undefined && field.codec.encode(value) === field.codec.encode(field.initial);

export const linkDocument = (search: URLSearchParams) =>
  documentKeyCodec.safeParse(search.get("target")).data ?? null;

function placeValues(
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

export function placeSearch(
  { route, document, work, fields }: PlaceShape & Pick<Place, "route">,
  registered?: RegisteredPlace,
): URLSearchParams {
  const table = placeFieldsOf(route, registered);
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    const field = table?.[name];
    if (field) search.set(name, field.codec.encode(value));
  }
  if (work) search.set("work", work);
  if (document) search.set("target", document);
  return new URLSearchParams(serializeRouteQuery(search));
}

export function placeLink(
  path: string,
  place: PlaceShape & Pick<Place, "route">,
  registered?: RegisteredPlace,
): string {
  const search = placeSearch(place, registered).toString();
  return `${path}${search ? `?${search}` : ""}`;
}

export function documentFields(route: string, registered?: RegisteredPlace): readonly string[] {
  const table = placeFieldsOf(route, registered) ?? {};
  return Object.keys(table).filter((name) => table[name]!.document);
}

export function followSubject(
  route: string,
  before: PlaceFields,
  after: PlaceFields,
  named: object,
  registered?: RegisteredPlace,
): PlaceFields {
  const table = Object.entries(placeFieldsOf(route, registered) ?? {});
  const spell = (field: PlaceField, value: unknown) => {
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
  if (builtin && !("module" in routeDeclarations[builtin])) {
    const at = routeAddress(builtin);
    const moved = at.transition(at.read({}).page, page);
    if (!moved.ok) return { ok: false, error: `${route} Place: ${moved.error}` };
    page = moved.patch;
  }
  const kept = Object.fromEntries(
    Object.entries(page).filter(
      ([name, value]) => preserveDefaults?.has(name) || !isDefault(table[name]!, value),
    ),
  );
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

export const routeKeys = Object.keys(routeDeclarations) as [RouteKey, ...RouteKey[]];

export const routeOf = (key: string): RouteKey | null =>
  routeKeys.find((route) => route === key) ?? null;

export const routeAt = (pathname: string): RouteKey | null =>
  routeKeys.find((key) => routeDeclarations[key].path === pathname) ?? null;

export const routeViewRoutes = routeKeys.filter((key): key is RouteViewRoute => {
  const route = routeDeclarations[key];
  return "manifest" in route && "agent" in route;
});
