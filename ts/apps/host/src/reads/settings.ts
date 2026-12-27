import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { domainData, stateCells } from "@pe/host-contracts/agent/slots";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { HomeRead } from "@pe/host-core";
import { settingOwner, settingOwnerNames } from "@pe/product-catalog/contracts";
import * as contracts from "@pe/host-contracts/agent/reads/settings";
import { settingsSheet } from "@pe/product-catalog/settings-sheet";
import { projectSettingsHomeId, projectSettingTiers } from "@pe/host-internal/settings-files";
export const readMachineSettings = Effect.fn("Settings.tiers")(function* (
  document: DocumentKey | null = null,
  pointer: string | null = null,
) {
  const homes = yield* HomeRead;
  return Object.fromEntries(
    yield* Effect.forEach(
      settingOwnerNames().filter((owner) => settingOwner(owner)!.bindings.length > 0),
      (owner) =>
        Effect.gen(function* () {
          const tiers = yield* homes.tiers(owner, document);
          return [owner, projectSettingTiers(owner, tiers, pointer)] as const;
        }),
    ),
  );
});

export const settingsReads = (
  projectPointer: (document: DocumentKey) => Effect.Effect<string | null>,
) => [
  defineRead(
    contracts.machine,
    Effect.fn("Settings.machine")(function* ({ document }) {
      const pointer = document ? yield* projectPointer(document) : null;
      const settings = yield* readMachineSettings(document ?? null, pointer);
      const id = projectSettingsHomeId(pointer);
      const sheet = settingsSheet();
      return {
        settings,
        projectHome: id && `project:${id}`,
        cells: [...stateCells(sheet, { rows: [], work: null, read: { settings } })],
        declared: Object.fromEntries(
          Object.entries(sheet.bindings).map(
            ([name, { home, domain, label, default: fallback }]) => [
              name,
              { home, domain: domainData(domain), per: "route" as const, label, default: fallback },
            ],
          ),
        ),
      };
    }),
  ),
];
