import { dirname, resolve } from "node:path";
import { Effect } from "effect";
import {
  SETTING_TIERS,
  documentKeySchema,
  pageKeySchema,
  parseContributionKey,
  type SettingTier,
} from "@pe/agent-contracts";
import { productPathNames } from "@pe/host-contracts/contracts";
import type { HostSessionScope, TsOnlyRequest } from "@pe/host-contracts/operation-types";
import { rosterRow, type RevitBridge } from "@pe/host-internal/bridge";
import { LocalOpError } from "@pe/host-internal/local-error";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { contentHomes, contentRootsReady } from "./content-roots.ts";
import { listPackages, productPodsRoots } from "./packages.ts";
import { requirePackageEnabled } from "./package-lifecycle.ts";
import {
  pageDescriptors,
  productPagesRoots,
  scratchPageDescriptors,
  scopedPageUrl,
  type PageDescriptor,
} from "./page-libraries.ts";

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
  if (!page || !home)
    throw new RibbonRefusal(`Ribbon Page '${key}' is missing, ambiguous or unavailable.`);
  if (SETTING_TIERS.indexOf(home) < SETTING_TIERS.indexOf(tier))
    throw new RibbonRefusal(`The ${tier} ribbon cannot use a Page from the ${home} home.`);
  return page;
}

/** Read one tier. A withdrawn choice stays on disk and is returned with its refusal. */
export async function readRibbonTier(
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
  scope: HostSessionScope | undefined,
  bridge: Pick<RevitBridge["Service"], "list">,
) {
  const key = documentKeySchema.safeParse(scope?.documentKey).data;
  const target = key
    ? rosterRow(
        (yield* bridge.list).filter(
          ({ sessionId }) => !scope?.bridgeSessionId || sessionId === scope.bridgeSessionId,
        ),
        key,
        scope?.documentFence,
      )
    : undefined;
  if (scope?.documentKey && !target)
    return yield* Effect.fail(
      new LocalOpError(
        "toolbar.ribbon.read",
        "The requested document opening is unavailable.",
        409,
      ),
    );
  const project = target?.document.isFamilyDocument === false ? target.document : undefined;
  const pointer = project?.projectHome;
  return yield* Effect.tryPromise({
    try: async () => {
      await contentRootsReady(pointer);
      let pages: Promise<PageDescriptor[]> | undefined;
      const scratch = () => (pages ??= scratchPageDescriptors(productPagesRoots(pointer)));
      const reads = await Promise.all(
        SETTING_TIERS.map((tier) => readRibbonTier(tier, pointer, scratch)),
      );
      const projectSettingsHomeId = reads.find((read) => read.tier === "project")?.homeId ?? null;
      const projectHome = !project
        ? "no-project"
        : projectSettingsHomeId
          ? "ready"
          : "needs-folder";
      const tiers = reads.map(({ tier, key, page, refusal, sha256 }) => ({
        tier,
        key: pageKeySchema.safeParse(key).data ?? null,
        href: page?.openUrl
          ? scopedPageUrl(page.openUrl, {
              documentKey: target?.document.key ?? undefined,
              bridgeSessionId: target?.sessionId,
            })
          : null,
        refusal,
        sha256,
      }));
      if (!picker) return { projectHome, projectSettingsHomeId, tiers };
      const eligible: string[] = [];
      for (const key of new Set(picker.keys)) {
        try {
          await resolveRibbonPage(picker.tier, key, pointer, scratch);
          eligible.push(key);
        } catch {
          // Withdrawn and narrower Pages are absent from this tier's selection list.
        }
      }
      return { projectHome, projectSettingsHomeId, tiers, eligible };
    },
    catch: () => new LocalOpError("toolbar.ribbon.read", "Toolbar settings are unavailable.", 503),
  });
});
