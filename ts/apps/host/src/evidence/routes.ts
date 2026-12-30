import { openBrowser } from "@pe/browser";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import { admitRequest, mountDoorRoute, RequestIdentity } from "@pe/host-core";
import { createCasStore, type CasStore } from "@pe/host-internal/cas";
import { peDbSchema, sharedPeDb, type PeDb } from "@pe/host-internal/sqlite";
import { desc, eq } from "drizzle-orm";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { z } from "zod";
import { desktopBlobsRoot, DesktopHostConfig, desktopPeDbPath } from "../desktop-config.ts";
import { refusalJson } from "../http-problems.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../local/revit-transport.ts";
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
const mimeOf = (p: string) => {
  const ext = extname(p).slice(1).toLowerCase();
  return ext === "jpg" || ext === "jpeg"
    ? "image/jpeg"
    : ["png", "webp", "gif"].includes(ext)
      ? `image/${ext}`
      : "application/octet-stream";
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
  bytes: Uint8Array;
  modelBounds?: ModelBounds | null;
  annotations?: EvidenceAnnotations | null;
};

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

export function createEvidenceStore(peDb: PeDb, cas: CasStore) {
  const get = (id: string) => {
    const row = peDb.db.select().from(evidence).where(eq(evidence.id, id)).limit(1).get();
    return row ? toRecord(row) : null;
  };
  return {
    async put({ bytes, modelBounds, annotations, ...rest }: PutInput) {
      const blob = await cas.putBytesAsync(bytes, { sync: true });
      const dims = rest.mimeType === "image/png" ? readPngDimensions(bytes) : null;
      const row: typeof evidence.$inferSelect = {
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        documentKey: null,
        revision: null,
        runId: null,
        ...rest,
        id: randomUUID(),
        sha256: blob.sha256,
        bytes: blob.sizeBytes,
        modelBoundsJson: modelBounds ? JSON.stringify(modelBoundsSchema.parse(modelBounds)) : null,
        annotationsJson: annotations ? JSON.stringify(annotations) : null,
        createdAt: new Date().toISOString(),
      };
      peDb.transaction("evidence.put", (tx) => tx.insert(evidence).values(row).run());
      return { ...toRecord(row), blobPath: blob.path, deduplicated: blob.existed };
    },
    get,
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

const [str, opt, int, bool] = [
  z.string().min(1),
  z.string().optional(),
  z.number().int(),
  z.boolean().optional(),
];
const variant = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  z.object({ kind: z.literal(kind), runId: opt, ...shape });
const lookTargetSchema = z.discriminatedUnion("kind", [
  variant("revit-view", {
    documentKey: str,
    viewName: opt,
    revision: opt,
    modelBounds: modelBoundsSchema.optional(),
    pngBase64: str.optional(),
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
  store: ReturnType<typeof createEvidenceStore>;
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
        const home = join(deps.scratchRoot, "look-browser", randomUUID());
        const browser = await openBrowser({
          mode: "headless",
          home,
          viewport: { width: t.width ?? 800, height: t.height ?? 600 },
        });
        try {
          const page = await browser.page({ url: t.url, create: true });
          await page.send("Page.enable");
          await page.send("Page.navigate", { url: t.url });
          await new Promise((r) => setTimeout(r, 150));
          const { data } = (await page.send("Page.captureScreenshot", {
            format: "png",
            ...(t.fullPage && { captureBeyondViewport: true }),
          })) as { data: string };
          return await keep(Buffer.from(data, "base64"), t.title ?? t.url);
        } finally {
          await browser.close().catch(() => undefined);
          await rm(home, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      if (t.kind === "image")
        return keep(await readFile(t.path), t.sourceLabel ?? basename(t.path), {
          mimeType: mimeOf(t.path),
        });
      if (t.kind === "pdf") {
        const r = await renderPdfPage(t);
        return keep(r.png, `${basename(t.path)}#page=${r.page}`, {
          width: r.width,
          height: r.height,
          annotations: r.annotations,
        });
      }
      if (t.kind === "revit-view") {
        const c: RevitShot = t.pngBase64
          ? { png: Buffer.from(t.pngBase64, "base64"), sourceLabel: t.viewName ?? t.documentKey }
          : deps.captureRevitView
            ? await deps.captureRevitView(t, signal)
            : (() => {
                throw new Error("Revit view capture unavailable.");
              })();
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
const ownerRefusal = Effect.flatMap(RequestIdentity, (id) =>
  Effect.map(Effect.result(admitRequest("owner-local", id, false)), (res) =>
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
  store?: ReturnType<typeof createEvidenceStore>;
  look?: ReturnType<typeof createEvidenceLook>;
  listWindows?: () => Promise<readonly SeatWindowCandidate[]>;
}) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const cfg = yield* Effect.serviceOption(DesktopHostConfig);
      const operator = Option.getOrUndefined(yield* Effect.serviceOption(RevitOperatorClient));
      const store =
        options?.store ??
        createEvidenceStore(
          sharedPeDb(desktopPeDbPath(Option.getOrThrow(cfg))),
          createCasStore(desktopBlobsRoot(Option.getOrThrow(cfg))),
        );
      const lookService =
        options?.look ??
        createEvidenceLook({
          store,
          scratchRoot: productScratchPath(Option.getOrThrow(cfg).rootPath),
          operator,
        });

      yield* mountDoorRoute(router, "read", "GET", "/evidence", () =>
        Effect.map(ownerRefusal, (refused) =>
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
          const refused = parsed.data.kind === "window" ? yield* ownerRefusal : null;
          return refused ?? (yield* tryJson(() => lookService.look(parsed.data)));
        }),
      );
      yield* mountDoorRoute(router, "read", "GET", "/evidence/:id", (req) =>
        Effect.gen(function* () {
          const found = store.readBytes((yield* HttpRouter.params).id ?? "");
          if (!found) return missing;
          const refused = found.record.access === "owner-local" ? yield* ownerRefusal : null;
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
    }),
  );
