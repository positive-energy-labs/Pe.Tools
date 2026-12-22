import { z } from "zod";
import { documentKeyCodec } from "./document-key.ts";
import { jsonValue, type JsonValue, type Place } from "./places.ts";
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
  carryKeys,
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

interface RouteLease {
  readonly policy: string;
  readonly keys: readonly string[];
  readonly fields: z.ZodObject<Record<string, z.ZodType>>;
  readonly patch: z.ZodType<Record<string, JsonValue>>;
}

interface RouteAddress<R extends RouteKey> {
  readonly path: Routes[R]["path"];
  readonly fields: Readonly<Fields>;
  readonly title: string;
  readonly schema: R extends RouteKey
    ? z.ZodObject<{ [K in keyof FieldsOf<R> & string]: SchemaOf<FieldsOf<R>[K]> }>
    : never;
  pageOf(fields: Readonly<Record<string, unknown>>): RoutePage<R>;
  link(page?: LinkPage<R> | LinkedPage<R>, carry?: Carry): string;
  readonly agent: [R] extends [AddressWithLease]
    ? RouteLease
    : [Extract<R, AddressWithLease>] extends [never]
      ? undefined
      : RouteLease | undefined;
}

type Page = Record<string, unknown>;

function build(route: RouteKey) {
  const spec = routeDeclarations[route] as RouteDeclaration;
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
      if (value !== undefined && !isRouteDefault(field, value))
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

export function routeAddress<R extends RouteKey>(route: R): RouteAddress<R> {
  let found = built.get(route);
  if (!found) built.set(route, (found = build(route)));
  return found as unknown as RouteAddress<R>;
}

type PlaceShape = Pick<Place, "document" | "work" | "fields">;

export function placeFieldsOf(route: string) {
  const key = routeOf(route);
  return key && placePolicy(key) !== "none" ? routeAddress(key).fields : null;
}

const notFields = new Set<string>([...windowKeys, ...carryKeys]);
export const isPlaceRootKey = (name: string) => notFields.has(name);

export const isRouteDefault = (field: RouteField, value: unknown) =>
  field.initial !== undefined && field.codec.encode(value) === field.codec.encode(field.initial);

export const linkDocument = (search: URLSearchParams) =>
  documentKeyCodec.safeParse(search.get("target")).data ?? null;

function placeValues(
  route: string,
  texts: Iterable<readonly [string, string | null]>,
): { ok: true; fields: Record<string, JsonValue> } | { ok: false; error: string } {
  const table = placeFieldsOf(route);
  if (!table) return { ok: false, error: `${route} is not a registered route` };
  const fields: Record<string, JsonValue> = {};
  for (const [name, text] of texts) {
    const field = isPlaceRootKey(name) ? undefined : table[name];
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
): { ok: true; opener: PlaceShape } | { ok: false; error: string } {
  const named = [...search].filter(([name]) => !isPlaceRootKey(name));
  const read = placeValues(route, named);
  if (!read.ok) return read;
  const work = search.get("work") || null;
  return { ok: true, opener: { document: linkDocument(search), work, fields: read.fields } };
}

export function placeSearch({
  route,
  document,
  work,
  fields,
}: PlaceShape & Pick<Place, "route">): URLSearchParams {
  const table = placeFieldsOf(route);
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    const field = table?.[name];
    if (field) search.set(name, field.codec.encode(value));
  }
  if (work) search.set("work", work);
  if (document) search.set("target", document);
  return new URLSearchParams(serializeRouteQuery(search));
}

export function placeLink(path: string, place: PlaceShape & Pick<Place, "route">): string {
  const search = placeSearch(place).toString();
  return `${path}${search ? `?${search}` : ""}`;
}

export function placePolicy(route: string) {
  const key = routeOf(route);
  const declaration = key ? routeDeclarations[key] : undefined;
  return declaration && "placePolicy" in declaration ? declaration.placePolicy : undefined;
}

export const routeKeys = Object.keys(routeDeclarations) as [RouteKey, ...RouteKey[]];

export const routeOf = (key: string): RouteKey | null =>
  routeKeys.find((route) => route === key) ?? null;

export const routeViewRoutes = routeKeys.filter((key): key is RouteViewRoute => {
  const route = routeDeclarations[key];
  return "manifest" in route && "agent" in route;
});
