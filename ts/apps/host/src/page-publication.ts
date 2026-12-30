import { pageAddress, pageKeyOf, type Caller } from "@pe/host-contracts/agent";
import { pagePublicationSchema } from "@pe/host-contracts/pe-api";
import type { PictureCaptures } from "./captures-route.ts";
import {
  captureScratchPageHtml,
  PageCaptureUnavailableError,
  type PageCaptureArtifact,
} from "./page-capture.ts";

import { stateTree } from "@pe/host-contracts/node/service-identity";
import { defineCommand, Refused, type RequestIdentityValue } from "@pe/host-core";
import { productIO } from "@pe/host-internal/product-command";
import { Effect, type Context } from "effect";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { contentHomes } from "./content-roots.ts";
import { redactDiagnosticText } from "@pe/host-contracts/agent/diagnostic-redaction";
import { applyHome, withHomesServices, type HomesServices } from "./home-apply.ts";

import type { DesktopHostConfigValue } from "./desktop-config.ts";
import { validatePageHtml } from "./page-artifacts.ts";
import {
  pageOpenUrl,
  scratchPageDescriptors,
  scratchPageDirectory,
  type PagesRoots,
} from "./page-libraries.ts";

export const pageRefusalCodes = {
  check: "page.check",
  capture: "page.capture",
  changed: "page.changed",
  claimed: "page.claimed",
} as const;
export const pageSeenCodes = ["page.refused"] as const;

type PageDiagnostic = {
  stage: "published" | "opened" | "loaded" | "refused";
  page: string;
  surface?: "web" | "pwa" | "tray" | "revit-strip" | "revit-pane";
  code?: (typeof pageSeenCodes)[number] | "other";
};

export function logPage({ stage, page, surface, code }: PageDiagnostic) {
  return Effect.logInfo(
    "Pea " +
      JSON.stringify({
        event: "page",
        stage,
        page: redactDiagnosticText(page).slice(0, 300),
        surface,
        code,
      }),
  );
}

export const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (value) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!,
  );

export function withPageKey(html: string, page: string) {
  const icon = /<link\b[^>]*\brel=["'][^"']*\bicon\b/i.test(html)
    ? ""
    : '<link rel="icon" href="data:,">';
  const meta = `<meta name="pe-page" content="${escapeHtml(page)}">${icon}`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  if (!head) return `${meta}${html}`;
  const end = head.index + head[0].length;
  return `${html.slice(0, end)}${meta}${html.slice(end)}`;
}

async function ordinaryPath(path: string) {
  for (let current = resolve(path); ; current = dirname(current)) {
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info?.isSymbolicLink()) throw Error(`Page publication refuses a symlink: ${current}`);
    if (dirname(current) === current) return;
  }
}

async function refusedIn<A>(phase: "check" | "capture", run: () => Promise<A>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refused || error instanceof PageCaptureUnavailableError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Refused({
      next: { kind: "again" },
      problem: pageRefusalCodes[phase],
      status: 422,
      message,
    });
  }
}

export type PagesSource = PagesRoots | (() => PagesRoots);

async function pageHomeRoot(source: PagesSource, slug: string): Promise<string> {
  const roots = typeof source === "function" ? source() : source;
  const found = await scratchPageDirectory(slug, roots);
  if (found) return dirname(found.dir);
  const named = (await scratchPageDescriptors(roots)).filter(
    (page) => page.slug.toLowerCase() === slug.toLowerCase(),
  );
  const message =
    named.find((page) => page.reason)?.reason ??
    `Page '${slug}' has no unique folder or valid key; none is published until the name is unique.`;
  throw new Refused({
    next: { kind: "again" },
    problem: named.length > 1 ? pageRefusalCodes.claimed : pageRefusalCodes.check,
    status: 409,
    message,
  });
}

export type ScratchPageCapturer = (input: {
  readonly slug: string;
  readonly html: string;
  readonly origin: string;
  readonly library: (path: string) => string | null;
}) => Promise<PageCaptureArtifact>;

export async function preparePagePublication(
  source: PagesSource,
  raw: unknown,
  origin: string,
  library: (path: string) => string | null,
  capture?: ScratchPageCapturer,
) {
  const input = pagePublicationSchema.parse(raw);
  await refusedIn("check", async () => {
    validatePageHtml(input.html);
    library("/pages/pe.js");
    const root = await pageHomeRoot(source, input.slug);
    await ordinaryPath(join(root, input.slug, "index.html"));
    const names = await readdir(root).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    if (
      names.some((name) => name !== input.slug && name.toLowerCase() === input.slug.toLowerCase())
    )
      throw Error("Page folder differs only by case from an existing Page");
  });
  let artifact: PageCaptureArtifact | undefined;
  let captureError: string | undefined;
  if (capture) {
    try {
      artifact = await refusedIn("capture", () =>
        capture({ slug: input.slug, html: input.html, origin, library }),
      );
    } catch (error) {
      if (error instanceof PageCaptureUnavailableError) {
        captureError = error.message;
      } else {
        throw error;
      }
    }
  }
  return { input, origin, artifact, captureError };
}

async function pageVersion(source: PagesSource, slug: string): Promise<string | null> {
  const index = join(await pageHomeRoot(source, slug), slug, "index.html");
  await ordinaryPath(index);
  const bytes = await readFile(index).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

async function commitPagePublication(
  source: PagesSource,
  prepared: Awaited<ReturnType<typeof preparePagePublication>>,
  expectedVersion: string | null,
  caller: Caller,
  admissionId: string,
  options?: {
    readonly config?: Pick<DesktopHostConfigValue, "stateTree">;
    readonly homesServices?: Context.Context<HomesServices>;
  },
) {
  const { input, origin, artifact, captureError } = prepared;
  const key = pageKeyOf(input.slug);
  const openUrl = key && pageOpenUrl(key);
  if (!key || !openUrl) throw Error(`Invalid Page slug '${input.slug}'`);
  const pages = await pageHomeRoot(source, input.slug);
  const index = join(pages, input.slug, "index.html");
  await ordinaryPath(index);
  const homeRoot = dirname(pages);
  const matched = options?.homesServices
    ? contentHomes().find((home) => resolve(home.root) === resolve(homeRoot))
    : undefined;
  const tier = matched?.tier ?? "user";
  const tree = options?.config ? options.config.stateTree() : stateTree(homeRoot);
  const identity: RequestIdentityValue = { requestId: admissionId, caller, readOnly: false };
  const outcome = await withHomesServices(options?.homesServices, tree, homeRoot, (services) =>
    applyHome(
      services,
      { tier, root: homeRoot, path: index },
      input.html,
      expectedVersion,
      identity,
      admissionId,
    ),
  );
  if (!outcome.ok) {
    if (outcome.refused.problem === "home.conflict")
      throw new Refused({
        next: { kind: "again" },
        problem: pageRefusalCodes.changed,
        status: 409,
        message: "Page changed after submission; read it and submit a new command",
      });
    throw outcome.refused;
  }
  return {
    ok: true as const,
    kind: "page" as const,
    key,
    slug: input.slug,
    title: input.title,
    openUrl: new URL(openUrl, origin).href,
    openPath: `/pe${pageAddress(input.slug, null)}`,
    ...(artifact
      ? {
          capturePath: artifact.capturePath,
          captureUrl: artifact.captureUrl,
          width: artifact.width,
          height: artifact.height,
        }
      : {}),
    ...(captureError ? { captureError } : {}),
  };
}

export const pagePublicationExecutor = (
  root: PagesSource,
  origin: string | (() => string),
  library: (path: string) => string | null,
  options?: {
    readonly config?: Pick<DesktopHostConfigValue, "stateTree">;
    readonly homesServices?: Context.Context<HomesServices>;
    readonly captures?: PictureCaptures;
    readonly capturePage?: ScratchPageCapturer;
  },
) => {
  const capturer: ScratchPageCapturer | undefined =
    options?.capturePage ??
    (options?.captures
      ? (args) =>
          captureScratchPageHtml({
            ...args,
            withPageKey,
            captures: options.captures!,
          })
      : undefined);
  return defineCommand(
    { key: "page.publish", input: pagePublicationSchema },
    {
      bind: (input, ctx) =>
        Effect.gen(function* () {
          const page = pageKeyOf(input.slug);
          if (!page)
            return yield* new Refused({
              next: { kind: "again" },
              problem: pageRefusalCodes.check,
              status: 422,
              message: `Invalid Page slug '${input.slug}'`,
            });
          const { version, home, publication } = yield* productIO(pageRefusalCodes.check, () =>
            refusedIn("check", async () => ({
              version: await pageVersion(root, input.slug),
              home: await pageHomeRoot(root, input.slug),
              publication: await preparePagePublication(
                root,
                input,
                typeof origin === "string" ? origin : origin(),
                library,
                capturer,
              ),
            })),
          );
          return {
            prepared: {
              version,
              publication,
              caller: ctx.by.caller,
              admissionId: ctx.admissionId,
            },
            claims: [],
            consumes: [
              {
                kind: "file" as const,
                probe: { path: join(home, input.slug, "index.html") },
                expected: version,
              },
            ],
            footprint: [{ kind: "publication" as const, page }],
          };
        }),
      run: (frozen) =>
        productIO("page.publish", () =>
          commitPagePublication(
            root,
            frozen.publication,
            frozen.version,
            frozen.caller,
            frozen.admissionId,
            options,
          ),
        ).pipe(
          Effect.tap((page) => logPage({ stage: "published", page: page.key })),
          Effect.map((result) => ({ result })),
        ),
    },
  );
};
