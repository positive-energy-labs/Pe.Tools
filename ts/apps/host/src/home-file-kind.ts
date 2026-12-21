import { homeKind } from "@pe/host-contracts/node/kinds";
import type { HomeTier } from "@pe/host-core";
import { desktopHomeId } from "@pe/host-internal/home-files";
import { z } from "zod";

export const homeFileKind = homeKind({
  schema: z.unknown(),
  place: (_parts: readonly string[]) => "Home file",
  segments: (parts: readonly string[]) => parts,
});

export const homeIdOf = (tier: HomeTier, root: string) => desktopHomeId(tier, root);
