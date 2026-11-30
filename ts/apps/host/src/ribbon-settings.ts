import { dirname, resolve } from "node:path";
import {
  SETTING_TIERS,
  pageKeySchema,
  parseContributionKey,
  type SettingTier,
} from "@pe/agent-contracts";
import { productPathNames } from "@pe/host-contracts/contracts";
import { readTier } from "@pe/host-internal/settings-files";
import { contentHomes, contentRootsReady } from "./content-roots.ts";
import { listPackages, productPodsRoots } from "./packages.ts";
import { requirePackageEnabled } from "./package-lifecycle.ts";
import {
  pageDescriptors,
  productPagesRoots,
  scratchPageDescriptors,
  type PageDescriptor,
} from "./page-libraries.ts";

export async function resolveRibbonPage(
  tier: SettingTier,
  value: unknown,
  pointer?: string | null,
) {
  const parsed = pageKeySchema.safeParse(value);
  if (!parsed.success) throw Error("Choose a canonical Page key for the ribbon.");
  const key = parsed.data;
  const ref = parseContributionKey(key)!;
  await contentRootsReady(pointer);
  let page: PageDescriptor | undefined;
  let home: SettingTier | undefined;
  if (ref.packageId === "pages") {
    const pages = await scratchPageDescriptors(productPagesRoots(pointer));
    page = pages.find((candidate) => candidate.key === key);
    if (page) {
      const directory = dirname(page.directory);
      home = contentHomes(pointer).find(
        ({ root }) => resolve(root, productPathNames.pagesDirectoryName) === directory,
      )?.tier;
    }
  } else {
    const podsRoots = productPodsRoots(pointer);
    const { packages, unknownHomes } = await listPackages({
      podsRoots,
      packageId: ref.packageId,
    });
    const matches = packages.filter((pod) => pod.id === ref.packageId);
    const pod = matches.length === 1 ? matches[0] : undefined;
    if (!unknownHomes?.length && pod && !pod.discoveryFailure) {
      home = contentHomes(pointer).find(
        ({ root }) => resolve(root, productPathNames.podsDirectoryName) === dirname(pod.directory),
      )?.tier;
      await requirePackageEnabled(pod.id, podsRoots, home === "project" ? [pod.id] : []);
      page = (await pageDescriptors([pod], [])).find((candidate) => candidate.key === key);
    }
  }
  if (!page || !home) throw Error(`Ribbon Page '${key}' is missing, ambiguous or unavailable.`);
  if (SETTING_TIERS.indexOf(home) < SETTING_TIERS.indexOf(tier))
    throw Error(`The ${tier} ribbon cannot use a Page from the ${home} home.`);
  return page;
}

/** Read one tier. A withdrawn choice stays on disk and is returned with its refusal. */
export async function readRibbonTier(tier: SettingTier, pointer?: string | null) {
  const read = readTier(tier, "toolbar", pointer);
  const key = (read.json as { ribbon?: unknown } | undefined)?.ribbon ?? null;
  if (read.error) return { ...read, key, page: null, refusal: read.error };
  if (key === null) return { ...read, key, page: null, refusal: null };
  try {
    return { ...read, key, page: await resolveRibbonPage(tier, key, pointer), refusal: null };
  } catch (error) {
    return {
      ...read,
      key,
      page: null,
      refusal: error instanceof Error ? error.message : String(error),
    };
  }
}
