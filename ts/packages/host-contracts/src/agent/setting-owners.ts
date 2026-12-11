import { schemaOf, type Domain, type Placement, type SheetBinding } from "./slots/sheet.ts";
import { type SettingTier } from "./tiered-setting.ts";
import { pageKeySchema } from "./contribution.ts";
import { apertureGatewaySettingSchema } from "@pe/host-contracts/aperture";
export { settingLayer } from "./slots/sheet.ts";

export const NO_SHARED_ROOT =
  "No firm home, so the firm files (Settings/<owner>.json) are not read. Set your firm home in Settings";
export type SettingDeclaration = {
  name: string;
  label: string;
  default: unknown;
  domain: Domain;
  home: Extract<Placement, { at: "setting" }>;
};
export type SettingOwner = {
  readonly bindings: readonly SettingDeclaration[];
  /** Dedicated write door (e.g. `"PUT /pe/aperture"`): generic `settings.tiers.write` refuses writes. */
  readonly managedBy?: string;
  /** Plain-language refusal when generic Settings Undo cannot safely restore this owner's file bytes alone. */
  readonly undoRefusal?: string;
  at(path: readonly string[]): SettingDeclaration | null;
  accepts(path: readonly string[], value: unknown, tier: SettingTier): boolean;
};
export function defineSettingOwners(
  bindings: Readonly<Record<string, Pick<SheetBinding, "home" | "domain" | "label" | "default">>>,
) {
  const groups = new Map<string, SettingDeclaration[]>();
  for (const [name, { home, domain, label, default: fallback }] of Object.entries(bindings)) {
    if (home.at !== "setting") continue;
    const group = groups.get(home.owner) ?? [];
    group.push({ name, label: label ?? name, default: fallback, domain, home });
    groups.set(home.owner, group);
  }
  return Object.fromEntries(
    [...groups].map(([owner, bindings]) => [owner, { ...settingOwner(bindings), bindings }]),
  );
}

function settingOwner(declared: readonly SettingDeclaration[]): Omit<SettingOwner, "bindings"> {
  const at = (path: readonly string[]) =>
    declared.find(
      (b) => b.home.path.length === path.length && b.home.path.every((key, i) => key === path[i]),
    ) ?? null;
  return {
    at,
    accepts(path, value, tier) {
      const b = at(path);
      return (
        !!b &&
        b.home.tiers.includes(tier) &&
        (value === null || schemaOf(b.domain).safeParse(value).success)
      );
    },
  };
}

/** Platform settings have no sheet or product route. */
export const platformSettingOwners = {
  toolbar: {
    bindings: [],
    ...settingOwner([
      {
        name: "toolbar.ribbon",
        label: "Ribbon Page",
        default: null,
        domain: { kind: "text", shape: pageKeySchema },
        home: {
          at: "setting",
          owner: "toolbar",
          path: ["ribbon"],
          tiers: ["firm", "project", "user"],
        },
      },
    ]),
  },
  // The Aperture gateway URL: firm/user tiers stay readable via settings.tiers.read, while writes
  // go exclusively through PUT /pe/aperture so probing and T3 provisioning stay in sync (P22).
  // Exception to generic Settings Undo (P46 fallback): generic `home_write` Undo restores only
  // `Settings/aperture.json` bytes and leaves T3's managed `aperture-*` provider instances out of
  // sync. Generic Undo is refused here until the single-owner reconcile redesign (owed next run)
  // lands; boundary: every non-managed setting owner keeps normal generic Settings Undo.
  aperture: {
    bindings: [],
    managedBy: "PUT /pe/aperture",
    undoRefusal: "Change the Aperture gateway from its card in Settings › Host.",
    ...settingOwner([
      {
        name: "aperture.gateway",
        label: "Aperture gateway",
        default: null,
        domain: { kind: "value", shape: apertureGatewaySettingSchema },
        home: { at: "setting", owner: "aperture", path: ["gateway"], tiers: ["firm", "user"] },
      },
    ]),
  },
} satisfies Record<string, SettingOwner>;
