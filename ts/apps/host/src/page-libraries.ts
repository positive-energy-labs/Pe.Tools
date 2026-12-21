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
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { parse, type DefaultTreeAdapterMap } from "parse5";

import { productPathNames } from "@pe/host-contracts/contracts";
import { imageMediaType, isPackageMember, type AdmittedPackage } from "./pod-index.ts";

import { contentHomes, ContentHomeUnavailable, contentRootsReady } from "./content-roots.ts";
import { sha256Hex as sha } from "./page-artifacts.ts";

export type PageDescriptor = {
  key: string | null;
  reason: string | null;
  slug: string;
  openUrl: string | null;
  title: string;
  icon: CapabilityIcon;
  needs: PageNeeds;
  pod: string | null;
  entry: { path: string; sha256: string; bytes: Uint8Array };
  modifiedAt: string | null;
  directory: string;
};

export function scopedPageUrl(path: string, documentKey: string | undefined): string {
  if (!documentKey) return path;
  const url = new URL(path, "http://127.0.0.1");
  url.searchParams.set("target", documentKey);
  return url.pathname + url.search + url.hash;
}

const titleOf = (html: string, slug: string) =>
  /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || slug;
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

export function pageFolderCollisions(names: readonly string[]): string[][] {
  const folded = Map.groupBy(names, (name) => name.toLowerCase());
  return [...folded.values()].filter((group) => group.length > 1).map((group) => group.toSorted());
}

async function scratchPageFolders(pagesRoot: string) {
  const entries = await readdir(pagesRoot, { withFileTypes: true }).catch((error) => {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  });
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
}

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

export type PagesRoots = string | readonly string[];
export const productPagesRoots = (pointer?: string | null) =>
  contentHomes(pointer).map((home) => join(home.root, productPathNames.pagesDirectoryName));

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
    const page = named.find((one) => one.folder === slug);
    return page?.named.key ? { dir: page.directory, key: page.named.key, exists: true } : null;
  }
  const { key } = scratchPageKey(slug);
  return key && roots[0] ? { dir: join(roots[0], slug), key, exists: false } : null;
}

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

export const pageDescriptors = async (
  packages: readonly AdmittedPackage[],
  pagesRoots?: PagesRoots,
) => [...(await scratchPageDescriptors(pagesRoots)), ...(await packagePageDescriptors(packages))];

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
