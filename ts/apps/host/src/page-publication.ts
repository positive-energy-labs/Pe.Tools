import { z } from "zod";
import { pageKeyOf, pageOpenUrl, type Caller } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { RequestIdentityValue } from "@pe/host-core";
import { command, CommandRejected, io, StepFailure } from "@pe/host-internal/product";
import { type Context, Effect } from "effect";
import { contentHomes } from "./content-roots.ts";
import { engineDiagnostics } from "./diagnostics/diagnostic.ts";
import { applyHome, withHomesServices, type HomesServices } from "./home-apply.ts";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pagePublicationSchema, pageRefusalCodes } from "@pe/host-contracts/pe-api";
import { validatePageHtml } from "./page-artifacts.ts";
import { scratchPageDirectory, scratchPageDescriptors, type PagesRoots } from "./page-libraries.ts";
import type { DesktopHostConfigValue } from "./desktop-config.ts";

export const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (value) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!,
  );

/** Serving uses the host-minted identity. */
export function withPageKey(html: string, page: string, load?: string, surface?: string) {
  const icon = /<link\b[^>]*\brel=["'][^"']*\bicon\b/i.test(html)
    ? ""
    : '<link rel="icon" href="data:,">';
  // The load token is this document's alone (ADR 0062 rules 3 and 7); pe.js sends it to its own Page's paths.
  const loadMeta = load ? `<meta name="pe-page-load" content="${escapeHtml(load)}">` : "";
  const view = surface ? `<meta name="pe-native-view" data-surface="${escapeHtml(surface)}">` : "";
  const meta = `<meta name="pe-page" content="${escapeHtml(page)}">${loadMeta}${view}${icon}`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  if (!head) return `${meta}${html}`;
  const end = head.index + head[0].length;
  return `${html.slice(0, end)}${meta}${html.slice(end)}`;
}

/** Publication cannot follow a redirected ancestor, including its configured Pages root. */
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

/**
 * A refusal before any file changed names the phase that refused it, so the journal row (and the
 * chat's Page card read from it) can say where publication stopped.
 */
async function refusedIn<A>(phase: "check", run: () => Promise<A>) {
  try {
    return await run();
  } catch (error) {
    // A refusal that already names its own reason (a claimed name) keeps it.
    if (error instanceof CommandRejected) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new CommandRejected(
      { kind: "domain", code: pageRefusalCodes[phase], message },
      error instanceof StepFailure ? error.status : 422,
    );
  }
}

/** One Pages folder, or the Pages folder of every home in list order; a thunk reads the homes at publish time. */
export type PagesSource = PagesRoots | (() => PagesRoots);

/**
 * The Pages folder that holds a slug, in whichever home has it; a new slug starts in the first
 * (user) home. A slug two homes hold is refused with both paths: publishing would make a third
 * claim, and no listing admits a twin (ADR 0037 rule 4).
 */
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
  if (named.length > 1)
    throw new CommandRejected({ kind: "domain", code: pageRefusalCodes.claimed, message }, 409);
  throw new StepFailure(message, 409, "refused");
}

/** Keep the exact authored HTML and existing .state; validation precedes atomic replacement. */
export async function preparePagePublication(
  source: PagesSource,
  raw: unknown,
  origin: string,
  library: (path: string) => string | null,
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
  return { input, origin };
}

/** The frozen version is checked at the actual file effect, after admission. */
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
  requestId: string,
  options?: {
    readonly config?: Pick<DesktopHostConfigValue, "stateTree">;
    readonly homesServices?: Context.Context<HomesServices>;
  },
) {
  const { input, origin } = prepared;
  const key = pageKeyOf(input.slug);
  const openUrl = key && pageOpenUrl(key);
  if (!key || !openUrl) throw Error(`Invalid Page slug '${input.slug}'`);
  const pages = await pageHomeRoot(source, input.slug);
  const index = join(pages, input.slug, "index.html");
  await ordinaryPath(index);
  // Route through HomesService.apply (ADR 0037 / ADR 0072): CAS on frozen version, durable prior
  // bytes in BlobStore, and a `home_write` row with undoable `seq`.
  const homeRoot = dirname(pages);
  const matched = options?.homesServices
    ? contentHomes().find((home) => resolve(home.root) === resolve(homeRoot))
    : undefined;
  const tier = matched?.tier ?? "user";
  const tree = options?.config ? options.config.stateTree() : stateTree(homeRoot);
  const identity: RequestIdentityValue = { requestId, caller, readOnly: false };
  const outcome = await withHomesServices(options?.homesServices, tree, homeRoot, (services) =>
    applyHome(
      services,
      { tier, root: homeRoot, path: index },
      input.html,
      expectedVersion,
      identity,
    ),
  );
  if (!outcome.ok) {
    if (outcome.refused.problem === "home.conflict")
      throw new CommandRejected(
        {
          kind: "domain",
          code: pageRefusalCodes.changed,
          message: "Page changed after submission; read it and submit a new command",
        },
        409,
      );
    throw new CommandRejected(
      { kind: "domain", code: outcome.refused.problem, message: outcome.refused.message },
      outcome.refused.status,
    );
  }
  return {
    ok: true as const,
    kind: "page" as const,
    key,
    slug: input.slug,
    title: input.title,
    openUrl: new URL(openUrl, origin).href,
  };
}

const preparedPublication = z.strictObject({
  version: z.string().nullable(),
  publication: z.strictObject({
    input: pagePublicationSchema,
    origin: z.string(),
  }),
});

/** The HTTP door and recovery resolve one stable publication implementation. */
export const pagePublicationExecutor = (
  root: PagesSource,
  origin: string | (() => string),
  library: (path: string) => string | null,
  options?: {
    readonly config?: Pick<DesktopHostConfigValue, "stateTree">;
    readonly homesServices?: Context.Context<HomesServices>;
  },
) =>
  command(
    {
      says: "Publish a Page",
      needs: "nothing",
      effect: "command",
      dirties: [],
      input: pagePublicationSchema,
    },
    preparedPublication,
    {
      async bind(context) {
        const input = context.admission.input;
        const page = pageKeyOf(input.slug);
        if (!page) throw Error(`Invalid Page slug '${input.slug}'`);
        const { version, home } = await refusedIn("check", async () => ({
          version: await pageVersion(root, input.slug),
          home: await pageHomeRoot(root, input.slug),
        }));
        return {
          effects: [{ kind: "publication", page }],
          consumes: [
            {
              kind: "file",
              probe: { path: join(home, input.slug, "index.html") },
              expected: version,
            },
          ],
          prepare: async () => ({
            version,
            publication: await preparePagePublication(
              root,
              input,
              typeof origin === "string" ? origin : origin(),
              library,
            ),
          }),
        };
      },
      run(context, execution) {
        const frozen = execution.prepared;
        return execution.step(
          "publication",
          "page.publish",
          { slug: frozen.publication.input.slug },
          () =>
            io(() =>
              commitPagePublication(
                root,
                frozen.publication,
                frozen.version,
                context.caller,
                context.admission.id,
                options,
              ),
            ).pipe(
              // One line per Page moment (published here; opened, loaded, refused from its frame).
              Effect.tap((page) =>
                engineDiagnostics.event("page", {
                  stage: "published",
                  page: page.key,
                }),
              ),
            ),
        );
      },
    },
  );
