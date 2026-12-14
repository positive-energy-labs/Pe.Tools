/**
 * Authenticated loopback HTTP route handlers over the scoped `SpaceEngineSidecar`.
 *
 * Keeps raw engine world keys, local paths, and sidecar ports private to `Pe.Host`,
 * issuing opaque per-world leases and enforcing strict input bounds, revision checks,
 * and `409 stale` responses when a delta invalidates a steering field.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { SpaceEngineError, type SpaceEngineService } from "./space-engine.ts";

export const CHADDS_REPLAY_ARTIFACT_ID =
  "35cd3628b78dc143825f656e8aca6bfaa7874efc7f6b2671ddf8f92560930078";

const ARTIFACT_ID_RE = /^[a-f0-9]{64}$/;
const LEASE_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_LEASES = 16;

const finiteNum = z.number().finite();
const xyzSchema = z.tuple([finiteNum, finiteNum, finiteNum]);
const box6Schema = z
  .tuple([finiteNum, finiteNum, finiteNum, finiteNum, finiteNum, finiteNum])
  .refine(
    ([minX, minY, minZ, maxX, maxY, maxZ]) => minX < maxX && minY < maxY && minZ < maxZ,
    "Corridor bounds must have min < max on all axes",
  );

const leaseBaseSchema = z.object({
  lease: z.string().min(8).max(96),
  revision: z.number().int().min(1),
  requestSeq: z.number().int().min(0).default(0),
});

export const spaceEngineEnsureSchema = z.strictObject({
  artifactId: z.string().regex(ARTIFACT_ID_RE, "artifactId must be 64 lowercase hex characters"),
});

export const spaceEngineSolveSchema = leaseBaseSchema.extend({
  corridor: box6Schema,
  from: xyzSchema,
  to: xyzSchema,
  widthFt: finiteNum.positive().max(30),
  heightFt: finiteNum.positive().max(30),
  clearanceFt: finiteNum.min(0).max(10),
  maxOptions: z.number().int().min(1).max(6).optional(),
});

export const spaceEngineSteerSchema = leaseBaseSchema.extend({
  steerToken: z.string().min(1).max(256),
  waypoint: xyzSchema,
});

export const spaceEngineSweepSchema = leaseBaseSchema.extend({
  polyline: z.array(xyzSchema).min(2).max(4096),
  widthFt: finiteNum.positive().max(30),
  heightFt: finiteNum.positive().max(30),
  clearanceFt: finiteNum.min(0).max(10),
  maxWitnesses: z.number().int().min(1).max(100).optional(),
});

export const spaceEngineDeltaSchema = leaseBaseSchema.extend({
  event: z.enum(["remove-rv7"]),
});

interface LeaseEntry {
  readonly lease: string;
  readonly worldKey: string;
  readonly artifactId: string;
  revision: number;
  lastUsedAt: number;
}

export interface SpaceEngineHttpDeps {
  readonly spaceEngine: SpaceEngineService;
  readonly runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  readonly spaceScenesDirs: readonly string[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function resolveArtifactPath(dirs: readonly string[], artifactId: string): string | null {
  if (!ARTIFACT_ID_RE.test(artifactId)) return null;
  for (const dir of dirs) {
    const candidate = join(dir, `${artifactId}.bin`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function mapEngineError(error: unknown, fallbackRevision?: number): Response {
  if (error instanceof SpaceEngineError) {
    if (error.code === "stale" || error.status === 409) {
      return jsonResponse(
        {
          error: "stale",
          revision: fallbackRevision ?? 0,
          reason: error.message || "Steering field invalidated by world delta",
        },
        409,
      );
    }
    const status =
      error.code === "invalid-input"
        ? 400
        : error.status === 413
          ? 413
          : error.code === "unavailable" || error.code === "startup-failed"
            ? 503
            : error.status >= 400 && error.status < 600
              ? error.status
              : 502;
    return jsonResponse({ error: error.code, message: error.message }, status);
  }
  const message = error instanceof Error ? error.message : String(error);
  return jsonResponse({ error: "engine-error", message }, 502);
}

export function createSpaceEngineHttpHandlers(deps: SpaceEngineHttpDeps) {
  const leases = new Map<string, LeaseEntry>();

  const pruneLeases = async () => {
    const now = Date.now();
    for (const [id, entry] of leases.entries()) {
      if (now - entry.lastUsedAt > LEASE_TTL_MS) {
        leases.delete(id);
        await deps
          .runRouteEffect(deps.spaceEngine.deleteWorld(entry.worldKey).pipe(Effect.ignore))
          .catch(() => {});
      }
    }
    while (leases.size >= MAX_ACTIVE_LEASES) {
      const oldest = leases.values().next().value;
      if (!oldest) break;
      leases.delete(oldest.lease);
      await deps
        .runRouteEffect(deps.spaceEngine.deleteWorld(oldest.worldKey).pipe(Effect.ignore))
        .catch(() => {});
    }
  };

  const requireLease = (leaseId: string, expectedRevision: number): LeaseEntry | Response => {
    const entry = leases.get(leaseId);
    if (!entry) {
      return jsonResponse(
        { error: "stale", revision: 0, reason: "World lease expired or evicted; re-ensure world" },
        409,
      );
    }
    if (entry.revision !== expectedRevision) {
      return jsonResponse(
        {
          error: "stale",
          revision: entry.revision,
          reason: `World advanced to revision ${entry.revision} (request carried revision ${expectedRevision})`,
        },
        409,
      );
    }
    entry.lastUsedAt = Date.now();
    return entry;
  };

  return {
    "space-engine.health": async (): Promise<Response> => {
      const replayArtifactPresent =
        resolveArtifactPath(deps.spaceScenesDirs, CHADDS_REPLAY_ARTIFACT_ID) !== null;
      try {
        const health = await deps.runRouteEffect(deps.spaceEngine.health());
        return jsonResponse({
          ...health,
          replayArtifactId: CHADDS_REPLAY_ARTIFACT_ID,
          replayArtifactPresent,
          activeLeases: leases.size,
        });
      } catch (error) {
        return mapEngineError(error);
      }
    },

    "space-engine.world-ensure": async ({ body }: { body: unknown }): Promise<Response> => {
      const parsed = spaceEngineEnsureSchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse({ error: "invalid-input", message: parsed.error.message }, 400);
      }
      const { artifactId } = parsed.data;
      const artifactPath = resolveArtifactPath(deps.spaceScenesDirs, artifactId);
      if (!artifactPath) {
        return jsonResponse(
          { error: "not-found", message: `Scene artifact ${artifactId} is not present on disk` },
          404,
        );
      }
      await pruneLeases();
      const lease = randomUUID();
      const worldKey = `lease:${lease}`;
      const started = performance.now();
      try {
        const load = await deps.runRouteEffect(
          deps.spaceEngine.loadPsc1({
            worldKey,
            revision: 1,
            path: artifactPath,
            sha256: artifactId,
          }),
        );
        const entry: LeaseEntry = {
          lease,
          worldKey,
          artifactId,
          revision: load.revision,
          lastUsedAt: Date.now(),
        };
        leases.set(lease, entry);
        return jsonResponse({
          lease,
          artifactId,
          revision: load.revision,
          frame: {
            convention: "revit-internal-feet-z-up",
            identity: `psc1:${artifactId.slice(0, 16)}`,
          },
          coverage: {
            complete: load.coverageComplete,
            unloadedSources: load.coverageComplete ? 0 : 3,
            reason: load.coverageComplete ? null : "unloaded-links-in-region",
          },
          load: {
            elements: load.elements,
            triangles: load.triangles,
            indexedTriangles: load.indexedTriangles,
            loadMs: load.loadMs,
            bvhBuildMs: load.bvhBuildMs,
            residentBytes: load.residentBytes,
          },
          elapsedMs: Math.round((performance.now() - started) * 100) / 100,
          revitCalls: 0,
        });
      } catch (error) {
        return mapEngineError(error);
      }
    },

    "space-engine.route-solve": async ({ body }: { body: unknown }): Promise<Response> => {
      const parsed = spaceEngineSolveSchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse({ error: "invalid-input", message: parsed.error.message }, 400);
      }
      const input = parsed.data;
      const leaseOrErr = requireLease(input.lease, input.revision);
      if (leaseOrErr instanceof Response) return leaseOrErr;
      const started = performance.now();
      try {
        const raw = (await deps.runRouteEffect(
          deps.spaceEngine.solveRoute({
            worldKey: leaseOrErr.worldKey,
            corridor: input.corridor,
            from: input.from,
            to: input.to,
            widthFt: input.widthFt,
            heightFt: input.heightFt,
            clearanceFt: input.clearanceFt,
            maxOptions: input.maxOptions ?? 6,
          }),
        )) as Record<string, unknown>;
        return jsonResponse({
          ...raw,
          lease: leaseOrErr.lease,
          revision: leaseOrErr.revision,
          requestSeq: input.requestSeq,
          hostElapsedMs: Math.round((performance.now() - started) * 100) / 100,
          revitCalls: 0,
        });
      } catch (error) {
        return mapEngineError(error, leaseOrErr.revision);
      }
    },

    "space-engine.route-steer": async ({ body }: { body: unknown }): Promise<Response> => {
      const parsed = spaceEngineSteerSchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse({ error: "invalid-input", message: parsed.error.message }, 400);
      }
      const input = parsed.data;
      const leaseOrErr = requireLease(input.lease, input.revision);
      if (leaseOrErr instanceof Response) return leaseOrErr;
      const started = performance.now();
      try {
        const raw = (await deps.runRouteEffect(
          deps.spaceEngine.steerRoute({
            worldKey: leaseOrErr.worldKey,
            steerToken: input.steerToken,
            waypoint: input.waypoint,
          }),
        )) as Record<string, unknown>;
        return jsonResponse({
          ...raw,
          lease: leaseOrErr.lease,
          revision: leaseOrErr.revision,
          requestSeq: input.requestSeq,
          hostElapsedMs: Math.round((performance.now() - started) * 100) / 100,
          revitCalls: 0,
        });
      } catch (error) {
        return mapEngineError(error, leaseOrErr.revision);
      }
    },

    "space-engine.query-sweep": async ({ body }: { body: unknown }): Promise<Response> => {
      const parsed = spaceEngineSweepSchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse({ error: "invalid-input", message: parsed.error.message }, 400);
      }
      const input = parsed.data;
      const leaseOrErr = requireLease(input.lease, input.revision);
      if (leaseOrErr instanceof Response) return leaseOrErr;
      const started = performance.now();
      try {
        const raw = (await deps.runRouteEffect(
          deps.spaceEngine.sweep({
            worldKey: leaseOrErr.worldKey,
            polyline: input.polyline,
            widthFt: input.widthFt,
            heightFt: input.heightFt,
            clearanceFt: input.clearanceFt,
            maxWitnesses: input.maxWitnesses ?? 16,
          }),
        )) as Record<string, unknown>;
        return jsonResponse({
          ...raw,
          lease: leaseOrErr.lease,
          revision: leaseOrErr.revision,
          requestSeq: input.requestSeq,
          hostElapsedMs: Math.round((performance.now() - started) * 100) / 100,
          revitCalls: 0,
        });
      } catch (error) {
        return mapEngineError(error, leaseOrErr.revision);
      }
    },

    "space-engine.world-delta": async ({ body }: { body: unknown }): Promise<Response> => {
      const parsed = spaceEngineDeltaSchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse({ error: "invalid-input", message: parsed.error.message }, 400);
      }
      const input = parsed.data;
      const leaseOrErr = requireLease(input.lease, input.revision);
      if (leaseOrErr instanceof Response) return leaseOrErr;
      const nextRevision = leaseOrErr.revision + 1;
      const removedSubjects = input.event === "remove-rv7" ? [6953852] : [];
      const started = performance.now();
      try {
        const delta = await deps.runRouteEffect(
          deps.spaceEngine.applyDelta({
            worldKey: leaseOrErr.worldKey,
            newRevision: nextRevision,
            removedElementIds: removedSubjects,
          }),
        );
        leaseOrErr.revision = delta.revision;
        return jsonResponse({
          ...delta,
          lease: leaseOrErr.lease,
          requestSeq: input.requestSeq,
          removedSubjects,
          hostElapsedMs: Math.round((performance.now() - started) * 100) / 100,
          revitCalls: 0,
        });
      } catch (error) {
        return mapEngineError(error, leaseOrErr.revision);
      }
    },

    "space-engine.world-delete": async ({
      params,
    }: {
      params: Record<string, string>;
    }): Promise<Response> => {
      const lease = params.lease;
      if (!lease) return jsonResponse({ error: "invalid-input", message: "Missing lease" }, 400);
      const entry = leases.get(lease);
      leases.delete(lease);
      if (entry) {
        await deps
          .runRouteEffect(deps.spaceEngine.deleteWorld(entry.worldKey).pipe(Effect.ignore))
          .catch(() => {});
      }
      return new Response(null, { status: 204 });
    },
  };
}
