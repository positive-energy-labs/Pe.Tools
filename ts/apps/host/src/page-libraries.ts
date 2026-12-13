import {
  contributionKey,
  contributionSourcePath,
  defaultCapabilityIcon,
  packageMemberPathSchema,
  pageNeedsSchema,
  pageSlugOf,
  parseContributionKey,
  type Capability,
  type CapabilityIcon,
} from "@pe/host-contracts/agent";
import type { PageNeeds } from "./pod-index.ts";
/** The Page projection, with no HTTP: one descriptor per Page the host serves. */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { parse, type DefaultTreeAdapterMap } from "parse5";

import { productPathNames } from "@pe/host-contracts/contracts";
import { imageMediaType, isPackageMember, type AdmittedPackage } from "./pod-index.ts";

import { contentHomes, ContentHomeUnavailable, contentRootsReady } from "./content-roots.ts";
import { sha256Hex as sha } from "./page-artifacts.ts";

/** One Page the host serves, as anything that lists, ranks or opens Pages reads it. */
export type PageDescriptor = {
  /** `page:@pages/<folder>` or `page:@<id>/pages/<page>`; null for an unsafe or case-colliding scratch folder. */
  key: string | null;
  /** Why `key` is null; null when the Page has a key. */
  reason: string | null;
  slug: string;
  /** The host's own URL for the Page, never derived from a folder by a consumer; null when it has no key. */
  openUrl: string | null;
  title: string;
  icon: CapabilityIcon;
  /** What the Page needs to open, from `<meta name="pe-needs">` (ADR 0062). */
  needs: PageNeeds;
  /** The contributing package's manifest id; null for a scratch Page. */
  pod: string | null;
  /** The admitted entry: the package member's bytes and hash, or the scratch file's. */
  entry: { path: string; sha256: string; bytes: Uint8Array };
  /** The scratch file's mtime; null for a packaged Page (its hash is its freshness). */
  modifiedAt: string | null;
  /** The local folder; host-internal, never a key. */
  directory: string;
};

/** Links that leave the RPC scope carry enough selection to read the same content homes. */
export function scopedPageUrl(path: string, documentKey: string | undefined): string {
  if (!documentKey) return path;
  const url = new URL(path, "http://127.0.0.1");
  url.searchParams.set("target", documentKey);
  return url.pathname + url.search + url.hash;
}

const titleOf = (html: string, slug: string) =>
  /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || slug;
/** The first `<meta name="pe-needs">` in the parsed document; comments are not elements. */
function declaredNeed(node: DefaultTreeAdapterMap["node"]): string | undefined {
  if (
    "tagName" in node &&
    node.tagName === "meta" &&
    node.attrs.some(({ name, value }) => name === "name" && value.toLowerCase() === "pe-needs")
  )
    return node.attrs.find(({ name }) => name === "content")?.value ?? "";
  if ("childNodes" in node) {
    for (const child of node.childNodes) {
      const declared = declaredNeed(child);
      if (declared !== undefined) return declared;
    }
  }
}

/**
 * A Page's declared need. None declared is `none` (owner ruling 2026-11-29). A value outside the four
 * reads as `document`: a misspelt need asks for a document rather than opening a model Page on none.
 */
const needsOf = (html: string): PageNeeds => {
  const declared = declaredNeed(parse(html));
  return declared === undefined
    ? "none"
    : (pageNeedsSchema.safeParse(declared.trim().toLowerCase()).data ?? "document");
};

function* iconLinks(node: DefaultTreeAdapterMap["node"]): Generator<string> {
  if ("tagName" in node && node.tagName === "link") {
    const rel = node.attrs.find(({ name }) => name === "rel")?.value;
    const href = node.attrs.find(({ name }) => name === "href")?.value.trim();
    if (
      href &&
      rel
        ?.toLowerCase()
        .split(/[\t\n\f\r ]+/)
        .includes("icon")
    )
      yield href;
  }
  if ("childNodes" in node) for (const child of node.childNodes) yield* iconLinks(child);
}

async function pageIcon(
  html: string,
  openUrl: string | null,
  owns: (path: string) => boolean | Promise<boolean>,
): Promise<CapabilityIcon> {
  if (openUrl) {
    const base = new URL(openUrl, "http://page.invalid");
    for (const href of iconLinks(parse(html))) {
      if (/^(?:\/\/|[a-z][a-z\d+.-]*:)|[\\\u0000-\u0020\u007f]/i.test(href)) continue;
      const url = new URL(href, base);
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) continue;
      const path = url.pathname.slice(base.pathname.length);
      // The Page file door reads only these literal URL segments.
      if (
        path.split("/").every((segment) => /^[a-z0-9_-][a-z0-9_.-]*$/i.test(segment)) &&
        imageMediaType(path) &&
        packageMemberPathSchema.safeParse(path).success &&
        isPackageMember(path) &&
        (await owns(path))
      )
        return { image: url.pathname + url.search };
    }
  }
  return defaultCapabilityIcon("page");
}

async function scratchOwnsAsset(directory: string, path: string): Promise<boolean> {
  try {
    const actual = await realpath(join(directory, path));
    const within = relative(await realpath(directory), actual);
    return !within.startsWith("..") && !isAbsolute(within) && (await stat(actual)).isFile();
  } catch {
    return false;
  }
}

export function pageCapabilityRows(descriptors: readonly PageDescriptor[]): Capability[] {
  return descriptors.flatMap((page): Capability[] => {
    const { key } = page;
    if (!key || !page.openUrl) return [];
    const ref = parseContributionKey(key);
    if (!ref) return [];
    return [
      {
        key,
        kind: "page",
        icon: page.icon,
        title: page.title,
        description: "Page shared state.",
        needs: "nothing",
        effect: "query",
        mutates: false,
        principal: ["human", "pea", "page", "external-mcp"],
        input: {},
        source: page.pod ? "pod.json" : "pages",
        rank: 1,
        package: {
          id: ref.packageId,
          path: contributionSourcePath(ref),
          sha256: page.entry.sha256,
        },
        projection: { pane: "page", pageNeeds: page.needs },
      },
    ];
  });
}

/** Scratch folder names that differ only by case, each group sorted: none of them is a Page. */
export function pageFolderCollisions(names: readonly string[]): string[][] {
  const folded = Map.groupBy(names, (name) => name.toLowerCase());
  return [...folded.values()].filter((group) => group.length > 1).map((group) => group.toSorted());
}

/** The ordinary folders under the Pages root; a dot-folder is private. */
async function scratchPageFolders(pagesRoot: string) {
  const entries = await readdir(pagesRoot, { withFileTypes: true }).catch((error) => {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  });
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
}

/** The scratch Page key (the folder as named), or why the folder has none. */
function scratchPageKey(
  slug: string,
  collisions: readonly string[][] = [],
): { key: string; reason: null } | { key: null; reason: string } {
  const twins = collisions.find((group) => group.includes(slug));
  if (twins)
    return {
      key: null,
      reason: `Page folders ${twins.map((name) => `'${name}'`).join(" and ")} differ only by case: none is a Page until all but one are renamed.`,
    };
  const parsed = parseContributionKey(`page:@pages/${slug}`);
  return parsed
    ? { key: contributionKey(parsed), reason: null }
    : {
        key: null,
        reason: `'${slug}' is not a Page folder name (letters, digits, '.', '_', single '-'): it has no key or doors until its folder is renamed.`,
      };
}

/** One Pages folder, or the product's Pages in every home, in list order (user, project, firm). */
export type PagesRoots = string | readonly string[];
export const productPagesRoots = (pointer?: string | null) =>
  contentHomes(pointer).map((home) => join(home.root, productPathNames.pagesDirectoryName));

/**
 * Every scratch folder holding an `index.html`, in every home, with its key or why it has none.
 * A Page slug is unique across homes (homes freeze shape 7: Page state is keyed by slug alone), so
 * the same folder in two homes refuses both. Nothing shadows.
 */
async function scratchPages(pagesRoots: PagesRoots) {
  const found: {
    directory: string;
    folder: string;
    modified: Date;
    named: ReturnType<typeof scratchPageKey>;
  }[] = [];
  for (const pagesRoot of [pagesRoots].flat()) {
    const folders = await scratchPageFolders(pagesRoot);
    const collisions = pageFolderCollisions(folders);
    for (const folder of folders) {
      const directory = join(pagesRoot, folder);
      const facts = await stat(join(directory, "index.html")).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (facts?.isFile())
        found.push({
          directory,
          folder,
          modified: facts.mtime,
          named: scratchPageKey(folder, collisions),
        });
    }
  }
  const bySlug = Map.groupBy(found, (page) => page.folder.toLowerCase());
  return found.map((page) => {
    const homes = new Set(
      bySlug.get(page.folder.toLowerCase())!.map((twin) => dirname(twin.directory)),
    );
    if (homes.size < 2) return page;
    const twins = bySlug.get(page.folder.toLowerCase())!.map((twin) => twin.directory);
    return {
      ...page,
      named: {
        key: null,
        reason: `Page '${page.folder}' is claimed by ${twins.join(" and ")}: none is a Page until the name is unique.`,
      },
    };
  });
}

/**
 * The folder a scratch slug names, in whichever home holds it; else the user home's (the first
 * root), unwritten yet: a new Page starts in the user home. A slug with no key names no folder.
 */
export async function scratchPageDirectory(slug: string, pagesRoots?: PagesRoots) {
  if (pagesRoots === undefined) {
    await contentRootsReady();
    if (!contentHomes().some((home) => home.tier === "user")) throw new ContentHomeUnavailable();
    pagesRoots = productPagesRoots();
  }
  const roots = [pagesRoots].flat();
  const named = (await scratchPages(roots)).filter(
    (page) => page.folder.toLowerCase() === slug.toLowerCase(),
  );
  if (named.length) {
    // A scratch Page is its folder as named: the exact name, never another spelling or a twin.
    const page = named.find((one) => one.folder === slug);
    return page?.named.key ? { dir: page.directory, key: page.named.key, exists: true } : null;
  }
  const { key } = scratchPageKey(slug);
  return key && roots[0] ? { dir: join(roots[0], slug), key, exists: false } : null;
}

/** Scratch Pages: every folder under a Pages root holding an `index.html`, newest first. */
export async function scratchPageDescriptors(pagesRoots?: PagesRoots): Promise<PageDescriptor[]> {
  if (pagesRoots === undefined) {
    await contentRootsReady();
    pagesRoots = productPagesRoots();
  }
  const pages: PageDescriptor[] = [];
  for (const { directory, folder, modified, named } of await scratchPages(pagesRoots)) {
    const bytes = await readFile(join(directory, "index.html")).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (bytes === null) continue;
    const html = bytes.toString("utf8");
    const openUrl = named.key ? pageOpenUrl(named.key) : null;
    pages.push({
      ...named,
      slug: folder,
      openUrl,
      title: titleOf(html, folder),
      icon: await pageIcon(html, openUrl, (path) => scratchOwnsAsset(directory, path)),
      needs: needsOf(html),
      pod: null,
      entry: { path: "index.html", sha256: sha(bytes), bytes },
      modifiedAt: modified.toISOString(),
      directory,
    });
  }
  return pages.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
}

/** The one Page projection: scratch Pages newest first, then the given packages' Pages by key. */
export const pageDescriptors = async (
  packages: readonly AdmittedPackage[],
  pagesRoots?: PagesRoots,
) => [...(await scratchPageDescriptors(pagesRoots)), ...(await packagePageDescriptors(packages))];

/**
 * Packaged Pages, pure over one admitted snapshot (`listPackages()`): no read of its own, so every
 * consumer of that snapshot sees the same keys, URLs and hashes. Ordered by key.
 */
export async function packagePageDescriptors(
  packages: readonly AdmittedPackage[],
): Promise<PageDescriptor[]> {
  const pages = packages
    .filter((pod) => !pod.diagnostics.some((d) => d.severity === "error"))
    .flatMap((pod) =>
      pod.contributions
        .filter((row) => row.kind === "page")
        .flatMap((row) => {
          const member = pod.members.find((one) => one.path === row.memberPath);
          if (!member) return [];
          const slug = pageSlugOf(row.key);
          if (!slug) throw Error(`Invalid Page key '${row.key}'`);
          const openUrl = pageOpenUrl(row.key);
          const html = Buffer.from(member.bytes).toString("utf8");
          return [
            {
              key: row.key,
              reason: null,
              slug,
              openUrl,
              title: titleOf(html, slug),
              icon: pageIcon(html, openUrl, (path) =>
                pod.members.some((asset) => asset.path === `${row.path}/${path}`),
              ),
              needs: needsOf(html),
              pod: pod.id,
              entry: { path: member.path, sha256: member.sha256, bytes: member.bytes },
              modifiedAt: null,
              directory: join(pod.directory, row.path),
            },
          ];
        }),
    )
    .sort((a, b) => a.key.localeCompare(b.key));
  return Promise.all(pages.map(async (page) => ({ ...page, icon: await page.icon })));
}

export function pageOpenUrl(key: string): string | null {
  const slug = pageSlugOf(key);
  return slug === null ? null : `/pages/${slug}/`;
}
