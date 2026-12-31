import {
  captureReceiptSchema,
  documentKeySchema,
  type CaptureReceipt,
} from "@pe/host-contracts/agent";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import {
  admitRequest,
  mountDoorRoute,
  RequestIdentity,
  RevitRead,
  sha256Hex,
  type AdmissionDoorKind,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { createCasStore, type CasStore } from "@pe/host-internal/cas";
import { peDbSchema, sharedPeDb, type PeDb } from "@pe/host-internal/sqlite";
import { desc, eq } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { desktopBlobsRoot, DesktopHostConfig, desktopPeDbPath } from "../desktop-config.ts";
import { refusalJson } from "../http-problems.ts";
import { DesktopBlobStore } from "../local/blob-store.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../local/revit-transport.ts";
import { capturePageUrl } from "./page-look.ts";
import { renderPdfPage } from "./pdf-look.ts";
import {
  assertAcceptableWindowCapture,
  captureDesktopWindow,
  listSeatWindows,
  WindowCaptureRejectedError,
  type SeatWindowCandidate,
} from "./window-look.ts";

const { evidence } = peDbSchema;
const PNG_SIG = Buffer.from("89504e470d0a1a0a", "hex");
const PDF_SIG = Buffer.from("%PDF-", "ascii");
const CAPTURE_ASSET = /^([0-9a-f]{64})\.png$/;

const sniffImageMime = (bytes: Uint8Array): string | null => {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIG)) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString("ascii") === "RIFF" &&
    b.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return null;
};

const modelBoundsSchema = z.object({
  minX: z.number(),
  minY: z.number(),
  maxX: z.number(),
  maxY: z.number(),
  units: z.literal("ft"),
});
type ModelBounds = z.infer<typeof modelBoundsSchema>;
type EvidenceAnnotations = Awaited<ReturnType<typeof renderPdfPage>>["annotations"];
type PutInput = Omit<
  typeof evidence.$inferInsert,
  "id" | "sha256" | "bytes" | "createdAt" | "modelBoundsJson" | "annotationsJson"
> & {
  id?: string;
  createdAt?: string;
  bytes: Uint8Array;
  modelBounds?: ModelBounds | null;
  annotations?: unknown;
};
type CaptureFacts = Pick<
  CaptureReceipt,
  "origin" | "document" | "view" | "focus" | "registration" | "marks" | "window"
>;

export const readPngDimensions = (bytes: Uint8Array) => {
  if (bytes.byteLength < 24) return null;
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, 24);
  return b.subarray(0, 8).equals(PNG_SIG)
    ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    : null;
};

const toRecord = ({ modelBoundsJson, annotationsJson, ...rest }: typeof evidence.$inferSelect) => ({
  ...rest,
  modelBounds: modelBoundsJson ? modelBoundsSchema.parse(JSON.parse(modelBoundsJson)) : null,
  annotations: annotationsJson ? (JSON.parse(annotationsJson) as EvidenceAnnotations) : null,
  url: `/evidence/${rest.id}`,
});

export function createEvidenceStore(peDb: PeDb, cas: CasStore, now: () => number = Date.now) {
  const get = (id: string) => {
    const row = peDb.db.select().from(evidence).where(eq(evidence.id, id)).limit(1).get();
    return row ? toRecord(row) : null;
  };
  const insertRow = (
    blob: { sha256: string; sizeBytes: number; path: string; existed: boolean },
    bytes: Uint8Array,
    { modelBounds, annotations, id, createdAt, ...rest }: Omit<PutInput, "bytes">,
  ) => {
    const dims = rest.mimeType === "image/png" ? readPngDimensions(bytes) : null;
    const row: typeof evidence.$inferSelect = {
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      documentKey: null,
      revision: null,
      runId: null,
      ...rest,
      id: id ?? randomUUID(),
      sha256: blob.sha256,
      bytes: blob.sizeBytes,
      modelBoundsJson: modelBounds ? JSON.stringify(modelBoundsSchema.parse(modelBounds)) : null,
      annotationsJson: annotations ? JSON.stringify(annotations) : null,
      createdAt: createdAt ?? new Date(now()).toISOString(),
    };
    peDb.transaction("evidence.put", (tx) => tx.insert(evidence).values(row).run());
    return { ...toRecord(row), blobPath: blob.path, deduplicated: blob.existed };
  };
  const put = async ({ bytes, ...rest }: PutInput) =>
    insertRow(await cas.putBytesAsync(bytes, { sync: true }), bytes, rest);
  const adoptWithPath = async (bytes: Uint8Array) => {
    const b = await cas.putBytesAsync(bytes, { sync: true });
    return { sha: b.sha256, path: b.path, url: `/captures/${b.sha256}.png`, byteSize: b.sizeBytes };
  };
  return {
    put,
    async keep(bytes: Buffer, facts: CaptureFacts, signal?: AbortSignal): Promise<CaptureReceipt> {
      signal?.throwIfAborted();
      const sha = sha256Hex(bytes);
      if (facts.registration && facts.registration.imageSha256 !== sha)
        throw Error(
          `the exported PNG hashes to ${sha}, not the registration's ${facts.registration.imageSha256}; the file changed after Revit registered it`,
        );
      const blob = await cas.putBytesAsync(bytes, { sync: true });
      signal?.throwIfAborted();
      const receipt = captureReceiptSchema.parse({
        ...facts,
        id: randomUUID(),
        sha,
        at: new Date(now()).toISOString(),
        byteSize: bytes.length,
        url: `/captures/${sha}.png`,
      });
      insertRow(blob, bytes, {
        id: receipt.id,
        createdAt: receipt.at,
        kind: facts.registration || facts.document.key ? "model" : "pixels",
        access: "shared",
        mimeType: "image/png",
        documentKey: facts.document.key ?? null,
        sourceLabel: facts.view.name ?? facts.origin,
        annotations: { captureReceipt: receipt },
      });
      return receipt;
    },
    adopt: async (bytes: Uint8Array) => (await adoptWithPath(bytes)).sha,
    adoptWithPath,
    listCaptures: async (): Promise<CaptureReceipt[]> =>
      peDb.db
        .select({ annotationsJson: evidence.annotationsJson })
        .from(evidence)
        .orderBy(desc(evidence.createdAt))
        .all()
        .flatMap(({ annotationsJson }) => {
          try {
            const p = annotationsJson
              ? captureReceiptSchema.safeParse(
                  (JSON.parse(annotationsJson) as { captureReceipt?: unknown }).captureReceipt,
                )
              : null;
            return p?.success ? [p.data] : [];
          } catch {
            return [];
          }
        }),
    blob: async (sha: string) => {
      try {
        return cas.getBytes(sha);
      } catch {
        return null;
      }
    },
    get,
    enrich: (
      id: string,
      patch: {
        modelBounds?: ModelBounds | null;
        revision?: string | null;
        runId?: string | null;
        sourceLabel?: string;
      },
    ) => {
      const existing = peDb.db.select().from(evidence).where(eq(evidence.id, id)).limit(1).get();
      if (!existing) return null;
      const modelBoundsJson =
        patch.modelBounds !== undefined
          ? patch.modelBounds
            ? JSON.stringify(modelBoundsSchema.parse(patch.modelBounds))
            : null
          : existing.modelBoundsJson;
      const revision = patch.revision !== undefined ? patch.revision : existing.revision;
      const runId = patch.runId !== undefined ? patch.runId : existing.runId;
      const sourceLabel = patch.sourceLabel ?? existing.sourceLabel;
      peDb.transaction("evidence.enrich", (tx) =>
        tx
          .update(evidence)
          .set({ modelBoundsJson, revision, runId, sourceLabel })
          .where(eq(evidence.id, id))
          .run(),
      );
      return toRecord({ ...existing, modelBoundsJson, revision, runId, sourceLabel });
    },
    list: (opts?: { includeOwnerLocal?: boolean; limit?: number }) =>
      (opts?.includeOwnerLocal
        ? peDb.db.select().from(evidence)
        : peDb.db.select().from(evidence).where(eq(evidence.access, "shared"))
      )
        .orderBy(desc(evidence.createdAt))
        .limit(opts?.limit ?? 50)
        .all()
        .map(toRecord),
    readBytes: (id: string) => {
      const record = get(id);
      const bytes = record ? cas.getBytes(record.sha256) : null;
      return record && bytes ? { record, bytes } : null;
    },
  };
}

export type EvidenceStoreValue = ReturnType<typeof createEvidenceStore>;
export class EvidenceStore extends Context.Service<EvidenceStore, EvidenceStoreValue>()(
  "pe/EvidenceStore",
) {
  static readonly layer = (peDbPath: string) =>
    Layer.effect(
      EvidenceStore,
      Effect.all([Clock.Clock, DesktopBlobStore]).pipe(
        Effect.map(([clock, blobs]) =>
          createEvidenceStore(sharedPeDb(peDbPath), blobs.cas, () =>
            clock.currentTimeMillisUnsafe(),
          ),
        ),
      ),
    );
}

const [str, opt, int, bool] = [
  z.string().min(1),
  z.string().optional(),
  z.number().int(),
  z.boolean().optional(),
];
const variant = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  z.strictObject({ kind: z.literal(kind), runId: opt, ...shape });
const lookTargetSchema = z.discriminatedUnion("kind", [
  variant("revit-view", {
    documentKey: str,
    viewName: opt,
    viewId: int.positive().optional(),
    sessionId: opt,
    width: int.positive().optional(),
    revision: opt,
    modelBounds: modelBoundsSchema.optional(),
  }),
  variant("page", {
    url: str,
    width: int.optional(),
    height: int.optional(),
    fullPage: bool,
    title: opt,
  }),
  variant("image", { path: str, sourceLabel: opt }),
  variant("pdf", { path: str, page: int.positive().optional(), dpi: int.optional() }),
  variant("window", {
    pid: int.positive().optional(),
    hwndHex: z
      .string()
      .regex(/^0x[0-9a-fA-F]+$/)
      .optional(),
    processName: str.optional(),
    title: str.optional(),
    preferWgc: bool,
  }),
]);
export type LookTarget = z.infer<typeof lookTargetSchema>;

type RevitShot = {
  png: Buffer;
  sourceLabel: string;
  modelBounds?: ModelBounds | null;
  revision?: string | null;
};
type WindowShot = {
  png: Buffer;
  sourceLabel: string;
  isDesktopLocked?: boolean;
  inputDesktopName?: string;
};

export function createEvidenceLook(deps: {
  store: EvidenceStoreValue;
  scratchRoot: string;
  operator?: RevitOperatorService;
  captureRevitView?: (
    t: Extract<LookTarget, { kind: "revit-view" }>,
    s?: AbortSignal,
  ) => Promise<RevitShot>;
  captureWindow?: (
    t: Extract<LookTarget, { kind: "window" }>,
    s?: AbortSignal,
  ) => Promise<WindowShot>;
}) {
  return {
    async look(raw: LookTarget, signal?: AbortSignal) {
      const t = lookTargetSchema.parse(raw);
      const keep = (bytes: Uint8Array, sourceLabel: string, extra?: Partial<PutInput>) =>
        deps.store.put({
          bytes,
          kind: "pixels",
          access: "shared",
          mimeType: "image/png",
          sourceLabel,
          runId: t.runId ?? null,
          ...extra,
        });
      if (t.kind === "page") {
        const shot = await capturePageUrl({ ...t, scratchRoot: deps.scratchRoot });
        return keep(shot.bytes, t.title ?? t.url);
      }
      if (t.kind === "image") {
        const bytes = await readFile(t.path);
        const mimeType = sniffImageMime(bytes);
        if (!mimeType)
          throw new WindowCaptureRejectedError(
            "evidence.invalid-image",
            "Image look refused: file is not a valid PNG, JPEG, WebP, or GIF image.",
          );
        return keep(bytes, t.sourceLabel ?? basename(t.path), { mimeType });
      }
      if (t.kind === "pdf") {
        const head = await readFile(t.path);
        if (head.length < 5 || !head.subarray(0, 5).equals(PDF_SIG))
          throw new WindowCaptureRejectedError(
            "evidence.invalid-pdf",
            "PDF look refused: file does not start with a %PDF- header.",
          );
        const r = await renderPdfPage(t);
        return keep(r.png, `${basename(t.path)}#page=${r.page}`, {
          width: r.width,
          height: r.height,
          annotations: r.annotations,
        });
      }
      if (t.kind === "revit-view") {
        if (!deps.captureRevitView) throw new Error("Revit view capture unavailable.");
        const c = await deps.captureRevitView(t, signal);
        return keep(c.png, c.sourceLabel, {
          kind: "model",
          modelBounds: c.modelBounds ?? t.modelBounds ?? null,
          documentKey: t.documentKey,
          revision: c.revision ?? t.revision ?? null,
        });
      }
      const c = deps.captureWindow
        ? await deps.captureWindow(t, signal)
        : await captureDesktopWindow(deps.operator, t, signal);
      const stats = assertAcceptableWindowCapture(c.png, c);
      return keep(c.png, c.sourceLabel, {
        access: "owner-local",
        width: stats.width,
        height: stats.height,
      });
    },
  };
}

const ID_REFUSALS = new Set(["grant.context-cannot-hold", "context.missing", "human.only"]);
const missing = Response.jsonUnsafe({ error: "Evidence not found" }, { status: 404 });
const tierRefusal = (tier: AdmissionDoorKind) =>
  Effect.flatMap(RequestIdentity, (id) =>
    Effect.map(Effect.result(admitRequest(tier, id, false)), (res) =>
      res._tag === "Success"
        ? null
        : Response.jsonUnsafe(
            ...refusalJson(
              ID_REFUSALS.has(res.failure.problem) ? "identity" : "permission",
              res.failure,
            ),
          ),
    ),
  );
const isLocalAgent = (caller: RequestIdentityValue["caller"]) =>
  caller.kind === "pea" ||
  (caller.kind === "external-mcp" &&
    !caller.context.startsWith("t3:mcp:") &&
    !caller.context.startsWith("t3:client:") &&
    caller.device === sha256Hex(`pe:local-mcp:${caller.label}`));
const lookTierOf = (
  kind: LookTarget["kind"],
  caller: RequestIdentityValue["caller"],
): AdmissionDoorKind =>
  kind === "window"
    ? "owner-local"
    : kind === "image" || kind === "pdf"
      ? isLocalAgent(caller)
        ? "writer"
        : "owner-local"
      : kind === "page"
        ? "writer"
        : "read";
const tryJson = <A>(fn: () => Promise<A>) =>
  Effect.tryPromise({
    try: fn,
    catch: (e) =>
      e instanceof WindowCaptureRejectedError
        ? Response.jsonUnsafe({ problem: e.problem, message: e.message }, { status: 422 })
        : Response.jsonUnsafe(
            { error: e instanceof Error ? e.message : String(e) },
            { status: 500 },
          ),
  }).pipe(Effect.match({ onFailure: (r) => r, onSuccess: (v) => Response.jsonUnsafe(v) }));

export const evidenceRoutes = (options?: {
  store?: EvidenceStoreValue;
  look?: ReturnType<typeof createEvidenceLook>;
  captureRevitView?: (
    t: Extract<LookTarget, { kind: "revit-view" }>,
    s?: AbortSignal,
  ) => Promise<RevitShot>;
  revit?: boolean;
  listWindows?: () => Promise<readonly SeatWindowCandidate[]>;
}) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const provided = yield* Effect.serviceOption(EvidenceStore);
      const cfg = yield* Effect.serviceOption(DesktopHostConfig);
      const operator = Option.getOrUndefined(yield* Effect.serviceOption(RevitOperatorClient));
      const revitRead =
        options?.revit === false
          ? undefined
          : Option.getOrUndefined(yield* Effect.serviceOption(RevitRead));
      const store =
        options?.store ??
        (Option.isSome(provided)
          ? provided.value
          : createEvidenceStore(
              sharedPeDb(desktopPeDbPath(Option.getOrThrow(cfg))),
              createCasStore(desktopBlobsRoot(Option.getOrThrow(cfg))),
            ));
      const lookService =
        options?.look ??
        createEvidenceLook({
          store,
          scratchRoot: Option.isSome(cfg) ? productScratchPath(cfg.value.rootPath) : "",
          operator,
          captureRevitView: options?.captureRevitView,
        });

      const lookRevitView = (t: Extract<LookTarget, { kind: "revit-view" }>) =>
        Effect.gen(function* () {
          if (!revitRead)
            return Response.jsonUnsafe(
              { error: "Revit view capture unavailable." },
              { status: 503 },
            );
          const docKey = documentKeySchema.safeParse(t.documentKey);
          if (!docKey.success)
            return Response.jsonUnsafe({ error: "Invalid documentKey." }, { status: 400 });
          const viewTarget =
            t.viewId !== undefined || t.viewName !== undefined
              ? {
                  ...(t.viewId !== undefined ? { id: t.viewId } : {}),
                  ...(t.viewName !== undefined ? { name: t.viewName } : {}),
                }
              : undefined;
          const answer = yield* Effect.result(
            revitRead
              .native("revit.context.view-image", {
                via: null,
                target: {
                  kind: "document",
                  key: docKey.data,
                  ...(t.sessionId ? { session: t.sessionId } : {}),
                },
                request: {
                  ...(viewTarget ? { target: viewTarget } : {}),
                  ...(t.width !== undefined ? { pixelSize: t.width } : {}),
                },
              })
              .pipe(Effect.provide(FeedDepsNoopLayer)),
          );
          if (answer._tag === "Failure")
            return Response.jsonUnsafe(...refusalJson("call", answer.failure));
          const { body, version } = answer.success;
          if (body.refused || !body.capture)
            return Response.jsonUnsafe(
              {
                problem: "evidence.view-refused",
                message: body.warning ?? "Revit refused to export the requested view.",
                notDrawn: body.notDrawn,
              },
              { status: 422 },
            );
          const modelBounds = body.modelRect
            ? {
                minX: body.modelRect.minX,
                minY: body.modelRect.minY,
                maxX: body.modelRect.maxX,
                maxY: body.modelRect.maxY,
                units: "ft" as const,
              }
            : (t.modelBounds ?? null);
          const sourceLabel =
            body.view.label ??
            t.viewName ??
            (t.viewId !== undefined ? `view:${t.viewId}` : t.documentKey);
          const record = store.enrich(body.capture.id, {
            modelBounds,
            revision: t.revision ?? version,
            runId: t.runId ?? null,
            sourceLabel,
          });
          if (!record)
            return Response.jsonUnsafe(
              { error: "Captured view image missing from evidence store." },
              { status: 502 },
            );
          return Response.jsonUnsafe(record);
        });

      yield* mountDoorRoute(router, "read", "GET", "/evidence", () =>
        Effect.map(tierRefusal("owner-local"), (refused) =>
          Response.jsonUnsafe({ evidence: store.list({ includeOwnerLocal: refused === null }) }),
        ),
      );
      yield* mountDoorRoute(router, "owner-local", "GET", "/evidence/windows", () =>
        tryJson(async () => ({
          windows: await (options?.listWindows ? options.listWindows() : listSeatWindows(operator)),
        })),
      );
      yield* mountDoorRoute(router, "read", "POST", "/evidence/look", (req) =>
        Effect.gen(function* () {
          const parsed = lookTargetSchema.safeParse(
            yield* req.json.pipe(Effect.catch(() => Effect.succeed(null))),
          );
          if (!parsed.success)
            return Response.jsonUnsafe({ error: parsed.error.message }, { status: 400 });
          const refused = yield* tierRefusal(
            lookTierOf(parsed.data.kind, (yield* RequestIdentity).caller),
          );
          if (refused) return refused;
          if (parsed.data.kind === "revit-view" && !options?.look && !options?.captureRevitView)
            return yield* lookRevitView(parsed.data);
          return yield* tryJson(() => lookService.look(parsed.data));
        }),
      );
      yield* mountDoorRoute(router, "read", "GET", "/evidence/:id", (req) =>
        Effect.gen(function* () {
          const found = store.readBytes((yield* HttpRouter.params).id ?? "");
          if (!found) return missing;
          const refused =
            found.record.access === "owner-local" ? yield* tierRefusal("owner-local") : null;
          if (refused) return refused;
          if (new URL(req.url, "http://host").searchParams.get("meta") === "1")
            return Response.jsonUnsafe(found.record);
          return Response.uint8Array(found.bytes, {
            contentType: found.record.mimeType,
            headers: {
              etag: `"${found.record.sha256}"`,
              "cache-control":
                found.record.access === "owner-local"
                  ? "private, no-store"
                  : "private, max-age=31536000, immutable",
            },
          });
        }),
      );
      yield* mountDoorRoute(router, "public", "GET", "/captures", () =>
        tryJson(async () => ({ captures: await store.listCaptures() })),
      );
      yield* mountDoorRoute(router, "public", "GET", "/captures/:asset", () =>
        Effect.gen(function* () {
          const sha = CAPTURE_ASSET.exec((yield* HttpRouter.params).asset ?? "")?.[1];
          if (!sha) return Response.empty({ status: 400 });
          const bytes = yield* Effect.promise(() => store.blob(sha));
          return bytes
            ? Response.uint8Array(bytes, {
                contentType: "image/png",
                headers: { "cache-control": "public, max-age=31536000, immutable" },
              })
            : Response.empty({ status: 404 });
        }),
      );
    }),
  );
