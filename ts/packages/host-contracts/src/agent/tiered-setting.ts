import { z } from "zod";
import { handle } from "./command-handle.ts";

export const writeSettingTier = handle("settings.tiers.write");

export const SETTING_TIERS = ["user", "project", "firm"] as const;
export type SettingTier = (typeof SETTING_TIERS)[number];

export const settingWrittenSchema = z.strictObject({
  by: z.string().min(1),
  at: z.string().min(1),
});

const settingTierSchema = z.strictObject({
  tier: z.enum(SETTING_TIERS),
  home: z.string().nullable(),
  name: z.string().nullable(),
  notFound: z.string().optional(),
  path: z.string().nullable(),
  sha256: z.string().nullable(),
  json: z.unknown().optional(),
  error: z.string().optional(),
});
export type SettingTierRead = z.infer<typeof settingTierSchema>;
export const settingTiersSchema = z.array(settingTierSchema);

const at = (json: unknown, path: readonly string[]) =>
  path.reduce<unknown>(
    (value, key) =>
      value !== null && typeof value === "object"
        ? (value as Record<string, unknown>)[key]
        : undefined,
    json,
  );

interface ServedSetting<T = unknown> {
  readonly value: T | null;
  readonly tier: SettingTier | "default";
  readonly home: string | null;
  readonly ref?: string;
  readonly note?: string;
}

export function serveSetting<T>(
  tiers: readonly SettingTierRead[] | null | undefined,
  declared: readonly SettingTier[],
  path: readonly string[],
  schema: z.ZodType<T>,
  fallback?: T,
): ServedSetting<T> {
  const hits: { read: SettingTierRead; value: T }[] = [];
  const missing: string[] = [];
  for (const tier of SETTING_TIERS) {
    if (!declared.includes(tier)) continue;
    const read = tiers?.find((candidate) => candidate.tier === tier);
    if (!read || read.home === null) {
      missing.push(`${tier} home not found`);
      continue;
    }
    const parsed = schema.safeParse(at(read.json, path));
    if (parsed.success && parsed.data != null) hits.push({ read, value: parsed.data });
  }
  const [served, ...under] = hits;
  if (!served)
    return {
      value: fallback ?? null,
      tier: "default",
      home: null,
      ...(missing.length ? { ref: missing.join(", ") } : {}),
    };
  const stamp = settingWrittenSchema.safeParse(
    (served.read.json as { written?: unknown } | null)?.written,
  );
  return {
    value: served.value,
    tier: served.read.tier,
    home: served.read.home,
    ref: [served.read.name, ...(stamp.success ? [stamp.data.by, stamp.data.at] : [])]
      .filter(Boolean)
      .join(" · "),
    ...(under.length
      ? {
          note: `overrides ${under.map((hit) => `${hit.read.tier} ${JSON.stringify(hit.value)}`).join(", ")}`,
        }
      : {}),
  };
}
