import { dirname, resolve } from "node:path";
import { Effect } from "effect";
import {
  SETTING_TIERS,
  pageKeySchema,
  parseContributionKey,
  type SettingTier,
} from "@pe/host-contracts/agent";
import { productPathNames } from "@pe/host-contracts/contracts";
import type { HostSessionScope, TsOnlyRequest } from "@pe/host-contracts/operation-types";
import type { RevitFleet } from "@pe/host-core";
import { LocalOpError } from "@pe/host-internal/local-error";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { contentHomes, contentRootsReady } from "./content-roots.ts";
import { listPackages, productPodsRoots, requirePackageEnabled } from "./pod-index.ts";
import {
  pageDescriptors,
  productPagesRoots,
  scratchPageDescriptors,
  scopedPageUrl,
  type PageDescriptor,
} from "./page-libraries.ts";
import { resolveSessionInRoster } from "./session-inventory.ts";

class RibbonRefusal extends Error {}

export async function resolveRibbonPage(
  tier: SettingTier,
  value: unknown,
  pointer?: string | null,
  scratch = () => scratchPageDescriptors(productPagesRoots(pointer)),
) {
  const key = typeof value === "string" ? value : null;
  const ref = key === null ? null : parseContributionKey(key);
  if (key === null || ref?.kind !== "page")
    throw new RibbonRefusal("Choose a canonical Page key for the ribbon.");
  await contentRootsReady(pointer);
  let page: PageDescriptor | undefined;
  let home: SettingTier | undefined;
  if (ref.packageId === "pages") {
    const pages = await scratch();
    page = pages.find((candidate) => candidate.key === key);
    if (page) {
      const directory = dirname(page.directory);
      home = contentHomes(pointer).find(
        ({ root }) => resolve(root, productPathNames.pagesDirectoryName) === directory,
      )?.tier;
    }
  } else {
    const podsRoots = productPodsRoots(pointer);
    const { packages } = await listPackages({
      podsRoots,
      packageId: ref.packageId,
    });
    const matches = packages.filter((pod) => pod.id === ref.packageId);
    const pod = matches.length === 1 ? matches[0] : undefined;
    if (pod) {
      home = contentHomes(pointer).find(
        ({ root }) => resolve(root, productPathNames.podsDirectoryName) === dirname(pod.directory),
      )?.tier;
      await requirePackageEnabled(pod.id, podsRoots, home === "project" ? [pod.id] : []);
      page = (await pageDescriptors([pod], [])).find((candidate) => candidate.key === key);
    }
  }
  if (!page || !home)
    throw new RibbonRefusal(`Ribbon Page '${key}' is missing, ambiguous or unavailable.`);
  if (SETTING_TIERS.indexOf(home) < SETTING_TIERS.indexOf(tier))
    throw new RibbonRefusal(`The ${tier} ribbon cannot use a Page from the ${home} home.`);
  return page;
}

async function readRibbonTier(
  tier: SettingTier,
  pointer?: string | null,
  scratch?: () => Promise<PageDescriptor[]>,
) {
  const file = readTier(tier, "toolbar", pointer);
  const read = { ...file, homeId: tier === "project" ? projectSettingsHomeId(pointer) : null };
  const { json } = read;
  const key = json && typeof json === "object" && "ribbon" in json ? (json.ribbon ?? null) : null;
  if (read.error)
    return { ...read, key, page: null, refusal: "The toolbar setting could not be read." };
  if (key === null) return { ...read, key, page: null, refusal: null };
  try {
    return {
      ...read,
      key,
      page: await resolveRibbonPage(tier, key, pointer, scratch),
      refusal: null,
    };
  } catch (error) {
    return {
      ...read,
      key,
      page: null,
      refusal: error instanceof RibbonRefusal ? error.message : "The toolbar Page is unavailable.",
    };
  }
}

export const readRibbon = Effect.fn("Toolbar.readRibbon")(function* (
  { picker }: TsOnlyRequest<"toolbar.ribbon.read">,
  scope: HostSessionScope,
  fleet: Pick<RevitFleet["Service"], "roster">,
) {
  const target = scope.documentKey
    ? (yield* resolveSessionInRoster(yield* fleet.roster, scope).pipe(
        Effect.mapError(
          () =>
            new LocalOpError(
              "toolbar.ribbon.read",
              "The requested document opening is unavailable.",
              409,
            ),
        ),
      )).document
    : undefined;
  const project = target && target.isFamilyDocument !== true ? target : undefined;
  const pointer = project?.projectHome ?? null;
  return yield* Effect.tryPromise({
    try: async () => {
      await contentRootsReady(pointer);
      let pages: Promise<PageDescriptor[]> | undefined;
      const scratch = () => (pages ??= scratchPageDescriptors(productPagesRoots(pointer)));
      const reads = await Promise.all(
        SETTING_TIERS.map((tier) => readRibbonTier(tier, pointer, scratch)),
      );
      const projectSettingsHomeId = reads.find((read) => read.tier === "project")?.homeId ?? null;
      const binding = project?.projectBinding;
      const projectHome = !project
        ? "no-project"
        : binding?.state === "rebind" || binding?.state === "moved-or-copy"
          ? binding.state
          : projectSettingsHomeId
            ? "ready"
            : "needs-folder";
      const projectFolder = binding?.path ?? null;
      const tiers = reads.map(({ tier, key, page, refusal, sha256 }) => ({
        tier,
        key: pageKeySchema.safeParse(key).data ?? null,
        href: page?.openUrl ? scopedPageUrl(page.openUrl, target?.act.key ?? undefined) : null,
        refusal,
        sha256,
      }));
      if (!picker) return { projectHome, projectFolder, projectSettingsHomeId, tiers };
      const eligible: string[] = [];
      for (const key of new Set(picker.keys)) {
        try {
          await resolveRibbonPage(picker.tier, key, pointer, scratch);
          eligible.push(key);
        } catch {}
      }
      return { projectHome, projectFolder, projectSettingsHomeId, tiers, eligible };
    },
    catch: () => new LocalOpError("toolbar.ribbon.read", "Toolbar settings are unavailable.", 503),
  });
});
