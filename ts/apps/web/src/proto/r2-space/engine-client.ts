// The web client binds the declared routes to the checkout’s authenticated hostFetch.
import { peClient } from "#/host/pe-client";
import { readPeError } from "@pe/host-contracts/pe-api";
import { z } from "zod";

export const artifactId = "35cd3628b78dc143825f656e8aca6bfaa7874efc7f6b2671ddf8f92560930078";
export const corridor = [446.5, 678.6, 12.3, 451.5, 684.1, 16.8];
export const profile = { widthFt: 0.32, heightFt: 0.28, clearanceFt: 0.12 };
export const xyz = z.tuple([z.number(), z.number(), z.number()]);
export type Point = z.infer<typeof xyz>;
export const from: Point = [447, 681.6, 13.8];
export const to: Point = [451, 681.6, 13.8];
export const clear: Point = [447.3, 681.12, 13.8];
export const clash: Point = [449, 681.6, 13.8];
const hit = z.object({
  elementId: z.union([z.number(), z.string()]),
  uniqueId: z.string().nullable(),
  linkInstanceUniqueId: z.string().nullable(),
  category: z.string(),
  relation: z.string(),
  distanceFt: z.number(),
  closestPoint: xyz,
});
export type Witness = z.infer<typeof hit>;
const segments = z.array(
  z.object({
    status: z.string(),
    witnesses: z.array(hit),
    totalWitnesses: z.number(),
    reason: z.string().nullable(),
    exactVerified: z.boolean(),
    coverageComplete: z.boolean(),
  }),
);
export type Segments = z.infer<typeof segments>;
const option = z.object({
  polyline: z.array(xyz).min(2),
  lengthFt: z.number(),
  exactVerified: z.boolean(),
  certified: z.boolean(),
  segments,
});
export type Option = z.infer<typeof option>;
const receipt = z.object({
  requestSeq: z.number(),
  revision: z.number(),
  revitCalls: z.literal(0),
});
const query = receipt.extend({ elapsedMs: z.number(), status: z.string() });
const solve = query.extend({ steerToken: z.string().nullable(), options: z.array(option) });
const steer = query.extend({ option: option.nullable() });
const sweep = query.extend({ segments });
const delta = receipt.extend({
  invalidatedRoutes: z.number(),
  removedSubjects: z.array(z.number()),
});
const ensure = z.object({
  lease: z.string(),
  revision: z.number(),
  artifactId: z.literal(artifactId),
  revitCalls: z.literal(0),
  frame: z.object({
    identity: z.literal("psc1:" + artifactId.slice(0, 16)),
    convention: z.literal("revit-internal-feet-z-up"),
  }),
  coverage: z.object({ complete: z.literal(false), unloadedSources: z.literal(3) }),
  load: z.object({
    triangles: z.number(),
    elements: z.number(),
    loadMs: z.number(),
    bvhBuildMs: z.number(),
    residentBytes: z.number(),
  }),
});
const health = z.object({
  ok: z.literal(true),
  residentBytes: z.number(),
  maxBytes: z.number(),
  replayArtifactPresent: z.boolean(),
});
export class Stale extends Error {
  constructor(readonly revision: number) {
    super("409 stale");
  }
}
type Query =
  | "space-engine.route-solve"
  | "space-engine.route-steer"
  | "space-engine.query-sweep"
  | "space-engine.world-delta";
async function request<T>(
  path: Query | "space-engine.world-ensure" | "space-engine.health",
  schema: z.ZodType<T>,
  body: Record<string, unknown> = {},
) {
  const response =
    path === "space-engine.health"
      ? await peClient.response(path, {}, { signal: AbortSignal.timeout(5000) })
      : await peClient.response(path, { body }, { signal: AbortSignal.timeout(20000) });
  if (response.status === 409) {
    const conflict = z
      .object({ revision: z.number(), error: z.literal("stale") })
      .parse((await readPeError(response)).details);
    throw new Stale(conflict.revision);
  }
  if (!response.ok) throw Error(path + " · HTTP " + response.status);
  if (!response.headers.get("content-type")?.includes("json")) throw Error("Host unavailable");
  return schema.parse(await response.json());
}
export const readHealth = () => request("space-engine.health", health);
export interface World {
  load: z.infer<typeof ensure>["load"] | null;
  revision: number;
  solve: () => Promise<{ options: Option[]; elapsedMs: number; steerToken: string | null }>;
  steer: (token: string, via: Point) => Promise<{ option: Option | null; elapsedMs: number }>;
  sweep: (
    points: Point[],
    inspection?: boolean,
  ) => Promise<{ status: string; segments: Segments; elapsedMs: number }>;
  remove: () => Promise<number>;
  close: () => void;
}
export async function openWorld(): Promise<World> {
  const { lease, revision, load } = await request("space-engine.world-ensure", ensure, {
    artifactId,
  });
  let seq = 0,
    closed = false;
  async function call<T extends z.infer<typeof receipt>>(
    path: Query,
    schema: z.ZodType<T>,
    payload: object,
  ) {
    if (closed) throw Error("World closed");
    const requestSeq = ++seq,
      revision = world.revision;
    const result = await request(path, schema, { lease, revision, requestSeq, ...payload });
    if (
      closed ||
      world.revision !== revision ||
      result.requestSeq !== requestSeq ||
      result.revision !== revision + (path === "space-engine.world-delta" ? 1 : 0)
    )
      throw Error("Superseded reply");
    return result;
  }
  const world: World = {
    load,
    revision,
    solve: () =>
      call("space-engine.route-solve", solve, { corridor, from, to, ...profile, maxOptions: 6 }),
    steer: (steerToken, waypoint) =>
      call("space-engine.route-steer", steer, { steerToken, waypoint }),
    sweep: (polyline, inspection) =>
      call("space-engine.query-sweep", sweep, {
        polyline,
        ...profile,
        ...(inspection ? { clearanceFt: 0.5, maxWitnesses: 1 } : { maxWitnesses: 16 }),
      }),
    async remove() {
      const result = await call("space-engine.world-delta", delta, { event: "remove-rv7" });
      world.revision = result.revision;
      return result.invalidatedRoutes;
    },
    close() {
      if (closed) return;
      closed = true;
      window.removeEventListener("pagehide", world.close);
      void peClient
        .response("space-engine.world-delete", { params: { lease } }, { keepalive: true })
        .catch(() => {
          /* The host expires abandoned leases. */
        });
    },
  };
  window.addEventListener("pagehide", world.close);
  return world;
}
