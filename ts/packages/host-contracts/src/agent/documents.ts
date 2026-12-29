import type { CapabilityRecent } from "./capability.ts";
import { z } from "zod";

const composerDocumentSourceSchema = z.enum(["open", "recent", "cloud"]);
const cloudDocumentsStatusSchema = z.enum(["disabled", "needs-revit", "loading", "ready", "error"]);

const composerDocumentSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  source: composerDocumentSourceSchema,
  cloud: z.boolean(),
  year: z.number().int().nullable(),
  path: z.string(),
  selector: z.string().min(1),
  reference: z.string().min(1),
  isActive: z.boolean().optional(),
  isFamily: z.boolean().optional(),
  session: z.string().optional(),
});

export type ComposerDocument = z.infer<typeof composerDocumentSchema>;

export const composerDocumentsResponseSchema = z.strictObject({
  documents: z.array(composerDocumentSchema),
  cloudStatus: cloudDocumentsStatusSchema,
});

export const isCloudSource = (source: string) => /^(cld:\/\/|cloud:)/i.test(source);

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseCloudSource(source: string): {
  readonly cloudProjectGuid: string;
  readonly cloudModelGuid: string;
  readonly cloudRegion?: string;
} | null {
  const cld = /^cld:\/\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(source);
  if (cld) {
    const region = cld[1]?.trim();
    const guidOf = (segment: string | undefined) =>
      segment?.match(/^\{([^}]+)\}/)?.[1]?.trim() ?? segment?.trim();
    const projectGuid = guidOf(cld[2]);
    const modelGuid = guidOf(cld[3]);
    if (
      region &&
      projectGuid &&
      modelGuid &&
      GUID_PATTERN.test(projectGuid) &&
      GUID_PATTERN.test(modelGuid)
    ) {
      return { cloudProjectGuid: projectGuid, cloudModelGuid: modelGuid, cloudRegion: region };
    }
    return null;
  }
  const colon = /^cloud:([^:]+):([^:]+)(?::([^:]+))?$/i.exec(source);
  if (colon) {
    if (colon[3] && GUID_PATTERN.test(colon[2]!) && GUID_PATTERN.test(colon[3])) {
      return { cloudRegion: colon[1]!, cloudProjectGuid: colon[2]!, cloudModelGuid: colon[3] };
    }
    if (!colon[3] && GUID_PATTERN.test(colon[1]!) && GUID_PATTERN.test(colon[2]!)) {
      return { cloudProjectGuid: colon[1]!, cloudModelGuid: colon[2]! };
    }
  }
  return null;
}

export function cloudIdentity(value: {
  path?: string | null;
  projectGuid?: string | null;
  modelGuid?: string | null;
}): string | null {
  const target = value.path ? parseCloudSource(value.path) : null;
  const project = value.projectGuid || target?.cloudProjectGuid;
  const model = value.modelGuid || target?.cloudModelGuid;
  return project && model ? `${project.toLowerCase()}/${model.toLowerCase()}` : null;
}

const recentSelectorOf = (recent: CapabilityRecent): string =>
  !recent.isCloud
    ? recent.path
    : recent.region && recent.projectGuid && recent.modelGuid
      ? `cld://${recent.region}/{${recent.projectGuid}}p/{${recent.modelGuid}}${encodeURIComponent(recent.title)}.rvt`
      : isCloudSource(recent.path)
        ? recent.path
        : `recent:${recent.title}`;

export const modelPathKey = (value: string) =>
  value.replace(/\//g, "\\").replace(/[{}]/g, "").toLowerCase();

export function recentModels(
  recents: readonly CapabilityRecent[],
  seenPaths: Set<string>,
  seenCloudIds: Set<string>,
) {
  return recents
    .toSorted((a, b) => a.rank - b.rank || b.year - a.year)
    .flatMap((recent) => {
      if (/\.rte$/i.test(recent.path)) return [];
      const path = modelPathKey(recent.path);
      const cloud = recent.isCloud ? cloudIdentity(recent) : null;
      if (seenPaths.has(path) || (cloud && seenCloudIds.has(cloud))) return [];
      seenPaths.add(path);
      if (cloud) seenCloudIds.add(cloud);
      return [
        {
          id: `recent:${cloud ?? path}`,
          title: recent.title,
          path: recent.path,
          selector: recentSelectorOf(recent),
          cloud: recent.isCloud,
          year: recent.savedYear ?? recent.year,
        },
      ];
    });
}
