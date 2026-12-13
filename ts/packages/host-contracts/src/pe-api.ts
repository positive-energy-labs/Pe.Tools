import { z } from "zod";
import { hostDescriptorSchema } from "./host-descriptor.ts";
import { homesPatchSchema, homesStatusSchema } from "./homes-config.ts";
import { apertureSaveSchema, apertureStatusSchema } from "./aperture.ts";
import type { SessionObservation } from "./sdk-contract.ts";

/** An authored scratch Page. Publication needs no document target. */
export const pagePublicationSchema = z.strictObject({
  kind: z.literal("page"),
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9_.-]*$/i)
    .refine(
      (slug) =>
        !slug.includes("--") &&
        !slug.endsWith(".") &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug) &&
        !["pe.js", "pe.css", "revit.js", "revit.css", "kit"].includes(slug.toLowerCase()),
      "Invalid Page folder name",
    ),
  title: z.string().trim().min(1).max(200),
  html: z.string().min(1).max(2_000_000),
  width: z.number().int().min(240).max(1600).optional(),
});
export type PagePublication = z.infer<typeof pagePublicationSchema>;
export const pagePublicationResultSchema = z.strictObject({
  ok: z.literal(true),
  kind: z.literal("page"),
  key: z.string().startsWith("page:@pages/"),
  slug: z.string(),
  title: z.string(),
  openUrl: z.url(),
  capture: z.strictObject({
    mimeType: z.literal("image/png"),
    url: z.url(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    data: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
});
/**
 * The journal refusal codes of a Page publication refused before anything is written: at a phase
 * (`check`, `capture`), or at the save because the Page's file changed since it was read
 * (`changed`) or more than one place claims its name (`claimed`).
 */
export const pageRefusalCodes = {
  check: "page.check",
  capture: "page.capture",
  changed: "page.changed",
  claimed: "page.claimed",
} as const;
/** The Page refusal codes a frame may report; any other code is logged as `other`. */
export const pageSeenCodes = ["page.refused", "page.other-document", "page.use-page-door"] as const;
/**
 * A canonical Page key and nothing else: a scratch Page as publication mints it
 * (`page:@pages/<folder>`) or a Pod's (`page:@<pod>/pages/<page>`), in the characters such a key can
 * hold. A path, title or other free text never passes, so a report cannot carry one into the host
 * log. `@pe/host-contracts/agent`' `pageKeySchema` is the full rule (reserved names too); its tests hold
 * that every key it accepts has this shape.
 */
export const pageKeyShape =
  /^page:@(?:pages\/[A-Za-z0-9](?:[A-Za-z0-9._]|-(?!-)){0,99}|[a-z0-9]+(?:-[a-z0-9]+)*\/pages\/[a-z0-9]+(?:-[a-z0-9]+)*)$/;
/** What a Page frame tells the host log: it opened, its document loaded, or the Page refused. */
export const pageSeenSchema = z.strictObject({
  page: z.string().max(240).regex(pageKeyShape),
  surface: z.enum(["web", "pwa", "tray", "revit-strip", "revit-pane"]),
  stage: z.enum(["opened", "loaded", "refused"]),
  code: z.string().max(100).optional(),
});

export const peErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
const none = z.undefined();
export const threadPresenceSchema = z.strictObject({
  thread: z.string().min(1).nullable(),
  visible: z.boolean(),
  focused: z.boolean(),
});
export type ThreadPresence = z.infer<typeof threadPresenceSchema>;
export const bootstrapAlignmentSchema = z.strictObject({
  id: z.string().min(1).max(200),
  year: z.string().regex(/^20\d{2}$/),
  confirmedVersion: z.string().min(1),
});

/** A journal failure still names a running incarnation. Unverified and pending rows block by default. */
export const sessionMayBeLive = (row: SessionObservation) =>
  row.case !== "gone-receipt" &&
  row.case !== "stopped-receipt" &&
  (row.case !== "failed-receipt" || row.failure.source === "journal");

export function bootstrapBlockers(rows: readonly SessionObservation[]): string[] {
  return rows.flatMap((row) => {
    if (!sessionMayBeLive(row)) return [];
    if (row.case === "unrecognised") return ["Revit process state could not be verified"];
    const process =
      "process" in row
        ? row.process
        : row.case === "failed-receipt" && row.failure.source === "journal"
          ? row.failure.process
          : row.case === "controlled-pending" && row.attempt.attempt === "launched"
            ? row.attempt.process
            : null;
    return [
      `Revit ${row.year} ${"id" in row ? row.id : "started from its icon"}${process ? ` pid ${process.pid}` : " (starting)"}`,
    ];
  });
}
const object = z.record(z.string(), z.unknown());
const ok = z.object({ ok: z.boolean() }).passthrough();
type Principal = "read" | "caller" | "human" | "human-or-pea";
export type PeRoutePermission = Principal | "admin" | "grant" | "operation";
type Owner = "history" | "pe" | "pages" | "gateway" | "plugins";

export function route<const P extends string, B extends z.ZodType, O extends z.ZodType>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: P,
  body: B,
  output: O,
  principal: Principal,
  owner: Owner,
  permission: PeRoutePermission,
  format: "json" | "stream" | "asset" = "json",
  encoding: "json" | "text" = "json",
) {
  const params = z.object(
    Object.fromEntries(
      path
        .split("/")
        .filter((p) => p.startsWith(":"))
        .map((p) => [p.slice(1), z.string().min(1)]),
    ),
  );
  return {
    method,
    path,
    input: z.object({ params, query: z.record(z.string(), z.string()), body }),
    body,
    output,
    error: peErrorSchema,
    principal,
    permission,
    owner,
    format,
    encoding,
  };
}

/** What any table entry carries for typing a call. */
type PeRouteLike = { path: string; body: z.ZodType; output: z.ZodType };
type ParamNames<P extends string> = P extends `${string}:${infer N}/${infer Tail}`
  ? N | ParamNames<Tail>
  : P extends `${string}:${infer N}`
    ? N
    : never;
export type PeRouteInput<T extends Record<string, PeRouteLike>, K extends keyof T> = ([
  ParamNames<T[K]["path"]>,
] extends [never]
  ? { params?: never }
  : { params: Record<ParamNames<T[K]["path"]>, string> }) &
  (undefined extends z.input<T[K]["body"]>
    ? { body?: z.input<T[K]["body"]> }
    : { body: z.input<T[K]["body"]> }) & {
    query?: Record<string, string | number | boolean | undefined>;
  };
export type PeRouteOutput<T extends Record<string, PeRouteLike>, K extends keyof T> = z.output<
  T[K]["output"]
>;
export interface PeClient<T extends Record<string, PeRouteLike>> {
  call<K extends keyof T & string>(
    id: K,
    input: PeRouteInput<T, K>,
    init?: RequestInit,
  ): Promise<PeRouteOutput<T, K>>;
  /** An untyped caller (a Page script, an agent): the id and raw input are checked at runtime. */
  invoke(id: string, raw: unknown): Promise<unknown>;
  response<K extends keyof T & string>(
    id: K,
    input: PeRouteInput<T, K>,
    init?: RequestInit,
  ): Promise<Response>;
  url<K extends keyof T & string>(id: K, input: PeRouteInput<T, K>): string;
}
/**
 * The served API over one route table. Named, so a declaration names it instead of inlining the
 * whole table into every export.
 */
export interface PeApi<T extends Record<string, PeRouteLike>> {
  peRoutes: T;
  isPeRouteId(id: string): id is keyof T & string;
  peRouteUrl<K extends keyof T & string>(
    id: K,
    input: Omit<PeRouteInput<T, K>, "body">,
    base?: string,
  ): string;
  matchPeRoute(
    method: string,
    path: string,
    options?: { readonly decodeParams?: boolean },
  ): { id: keyof T & string; route: T[keyof T]; params: Record<string, string> } | undefined;
  servePeRoute(
    request: Request,
    handle: (request: Request) => Promise<Response>,
  ): Promise<Response>;
  createPeClient(
    base?: string,
    transport?: (url: string, init?: RequestInit) => Promise<Response>,
  ): PeClient<T>;
  peClientScript(): string;
}

export function definePeRouteApi<const T extends Record<string, ReturnType<typeof route>>>(
  peRoutes: T,
): PeApi<T> {
  type PeRouteId = keyof T & string;
  type PeInput<K extends PeRouteId> = PeRouteInput<typeof peRoutes, K>;
  type PeOutput<K extends PeRouteId> = PeRouteOutput<typeof peRoutes, K>;
  const isPeRouteId = (id: string): id is PeRouteId => Object.hasOwn(peRoutes, id);

  function peRouteUrl<K extends PeRouteId>(
    id: K,
    input: Omit<PeInput<K>, "body">,
    base = "",
  ): string {
    return createPeWire(peRoutes, base, globalThis.fetch).url(id, input);
  }

  function matchPeRoute(
    method: string,
    path: string,
    options?: { readonly decodeParams?: boolean },
  ) {
    const decodeParams = options?.decodeParams ?? true;
    for (const id in peRoutes) {
      const route = peRoutes[id];
      if (!route || route.method !== method) continue;
      const names: string[] = [];
      const pattern = route.path.replace(/:([\w]+)/g, (_, name: string) => {
        names.push(name);
        return "([^/]+)";
      });
      const match = new RegExp(`^${pattern}$`).exec(path);
      if (match)
        return {
          id: id as PeRouteId,
          route,
          params: Object.fromEntries(
            names.map((n, i) => [
              n,
              decodeParams ? decodeURIComponent(match[i + 1]!) : match[i + 1]!,
            ]),
          ),
        };
    }
    return undefined;
  }

  /** The transport boundary preserves domain refusal evidence in the one error envelope. */
  async function servePeRoute(
    request: Request,
    handle: (request: Request) => Promise<Response>,
  ): Promise<Response> {
    const url = new URL(request.url);
    let match;
    try {
      match = matchPeRoute(request.method, url.pathname);
    } catch {
      return peProblem(400, "route.input", "Invalid route parameter encoding");
    }
    if (!match)
      return peProblem(404, "route.not-found", `No route ${request.method} ${url.pathname}`);
    return serveDeclaredRoute(match.id, match.route, match.params, request, (req) => handle(req));
  }

  function createPeClient(
    base = "",
    transport: (url: string, init?: RequestInit) => Promise<Response> = globalThis.fetch,
  ) {
    const wire = createPeWire(peRoutes, base, transport);
    async function response<K extends PeRouteId>(
      id: K,
      input: PeInput<K>,
      init?: RequestInit,
    ): Promise<Response> {
      peRoutes[id].body.parse(input.body);
      return wire.response(id, input, init);
    }
    async function call<K extends PeRouteId>(
      id: K,
      input: PeInput<K>,
      init?: RequestInit,
    ): Promise<PeOutput<K>> {
      peRoutes[id].body.parse(input.body);
      const parsed = peRoutes[id].output.safeParse(await wire.call(id, input, init));
      if (!parsed.success) throw Error(`Invalid response for ${id}`, { cause: parsed.error });
      return parsed.data as PeOutput<K>;
    }

    return {
      call,
      invoke: async (id: string, raw: unknown) => {
        if (!isPeRouteId(id)) throw Error(`Unknown declared route ${id}`);
        const input = peRoutes[id].input.parse({
          params: {},
          query: {},
          ...(raw && typeof raw === "object" ? raw : {}),
        });
        const result = await wire.response(id, input);
        if (
          result.ok &&
          !result.headers.get("content-type")?.includes("application/json") &&
          result.status !== 204
        )
          return result;
        return peRoutes[id].output.parse(await wire.read(id, result));
      },
      response,
      url: <K extends PeRouteId>(id: K, input: PeInput<K>) => peRouteUrl(id, input, base),
    };
  }

  const peClientScript = () =>
    `(${createPeWire.toString()})(${JSON.stringify(Object.fromEntries(Object.entries(peRoutes).map(([id, r]) => [id, { method: r.method, path: r.path, encoding: r.encoding }])))}, "", pe.fetch)`;
  return {
    peRoutes,
    isPeRouteId,
    peRouteUrl,
    matchPeRoute,
    servePeRoute,
    createPeClient,
    peClientScript,
  };
}

/** Serialized into Pages and used by the typed client. Keep this function closure-free. */
function createPeWire(
  routes: Record<string, { method: string; path: string; encoding: string }>,
  base: string,
  transport: (url: string, init?: RequestInit) => Promise<Response>,
) {
  type Input = {
    params?: Record<string, string>;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
  };
  function declared(id: string) {
    if (!Object.hasOwn(routes, id)) throw Error(`Unknown declared route ${id}`);
    return routes[id]!;
  }
  function url(id: string, input: Input) {
    const path = declared(id).path.replace(/:([\w]+)/g, (_, name: string) => {
      const value = input.params?.[name];
      if (!value) throw Error(`Missing route parameter ${name}`);
      return encodeURIComponent(value);
    });
    const query = new URLSearchParams(
      Object.entries(input.query ?? {}).flatMap(([k, v]) =>
        v === undefined ? [] : [[k, String(v)]],
      ),
    );
    return `${base}${path}${query.size ? `?${query.toString()}` : ""}`;
  }
  async function response(id: string, input: Input, init?: RequestInit) {
    const route = declared(id);
    const headers = new Headers(init?.headers);
    if (route.method !== "GET")
      headers.set("content-type", route.encoding === "text" ? "text/markdown" : "application/json");
    return transport(url(id, input), {
      ...init,
      method: route.method,
      headers,
      ...(input.body === undefined
        ? {}
        : {
            body: route.encoding === "text" ? (input.body as string) : JSON.stringify(input.body),
          }),
    });
  }
  async function call(id: string, input: Input, init?: RequestInit): Promise<unknown> {
    const result = await response(id, input, init);
    return read(id, result);
  }
  async function read(id: string, result: Response): Promise<unknown> {
    const text = result.status === 204 ? "" : await result.text();
    let value;
    try {
      value = text ? JSON.parse(text) : undefined;
    } catch {
      throw Object.assign(Error(`Invalid JSON response for ${id} (${result.status})`), {
        status: result.status,
      });
    }
    if (!result.ok) {
      const problem = value?.error;
      throw Object.assign(
        Error(
          typeof problem?.message === "string"
            ? problem.message
            : `Route ${id} failed (${result.status})`,
        ),
        {
          status: result.status,
          problem: value,
          failure: problem?.details?.failure,
        },
      );
    }
    return value;
  }
  return { url, response, call, read };
}

export type DeclaredPeRoute = {
  readonly method: string;
  readonly path: string;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  readonly format: "json" | "stream" | "asset";
  readonly encoding: "json" | "text";
};

export type ParsedPeInput = {
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly body: unknown;
};

export function peProblem(
  status: number,
  code: string,
  message: string,
  details?: unknown,
): Response {
  return Response.json(
    { error: { code, message, ...(details === undefined ? {} : { details }) } },
    { status },
  );
}

/** Validate, dispatch, check output, and normalize errors once for an already-matched route. */
export async function serveDeclaredRoute(
  id: string,
  route: DeclaredPeRoute,
  rawParams: Readonly<Record<string, string | undefined>>,
  request: Request,
  handle: (
    request: Request,
    params: Record<string, string>,
    input: ParsedPeInput,
  ) => Promise<Response>,
): Promise<Response> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawParams)) {
    if (v !== undefined) params[k] = v;
  }
  const url = new URL(request.url);
  let body: unknown;
  if (request.method !== "GET" && request.method !== "DELETE") {
    const text = await request.clone().text();
    if (text || route.encoding === "text") {
      try {
        body = route.encoding === "text" ? text : JSON.parse(text);
      } catch {
        return peProblem(400, "route.input", "Expected a JSON body");
      }
    }
  }
  const parsed = route.input.safeParse({
    params,
    query: Object.fromEntries(url.searchParams),
    body,
  });
  if (!parsed.success)
    return peProblem(
      400,
      "route.input",
      parsed.error.issues[0]?.message ?? "Invalid route input",
      parsed.error.issues,
    );
  try {
    const response = await handle(request, params, parsed.data as ParsedPeInput);
    if (!response.ok) return normalizePeError(response);
    if (
      response.status !== 204 &&
      route.format === "json" &&
      response.headers.get("content-type")?.includes("application/json")
    ) {
      const result = route.output.safeParse(await response.clone().json());
      if (!result.success)
        return peProblem(500, "route.output", `Invalid response for ${id}`, result.error.issues);
    }
    return response;
  } catch (error) {
    return peProblem(500, "route.failed", error instanceof Error ? error.message : String(error));
  }
}

export async function normalizePeError(response: Response): Promise<Response> {
  if (response.ok) return response;
  const text = await response.text();
  let details: unknown;
  try {
    details = JSON.parse(text);
  } catch {
    details = text;
  }
  if (peErrorSchema.safeParse(details).success)
    return new Response(text, { status: response.status, headers: response.headers });
  const old = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  const refusal =
    old.refusal && typeof old.refusal === "object" ? (old.refusal as Record<string, unknown>) : {};
  const code =
    [old.code, refusal.code, old.kind].find((v) => typeof v === "string") ?? "route.refused";
  const message =
    [old.message, old.error, old.reason, refusal.message, refusal.reason, refusal.detail].find(
      (v) => typeof v === "string",
    ) ??
    (text || response.statusText);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify({ error: { code, message, details } }), {
    status: response.status,
    headers,
  });
}

/** One error decoder for clients that retain a richer domain error type. */
export async function readPeError(response: Response) {
  const text = await response.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw Error(`Invalid host error (${response.status}): ${text}`);
  }
  const parsed = peErrorSchema.safeParse(value);
  if (!parsed.success) throw Error(`Invalid host error (${response.status}): ${text}`);
  return parsed.data.error;
}
