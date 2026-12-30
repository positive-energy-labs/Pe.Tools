import type { CapabilityRecent } from "@pe/host-contracts/agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const project = "11111111-1111-4111-8111-111111111111";
const model = "33333333-3333-4333-8333-333333333333";

export const recent = (title: string, path: string, year = 2026): CapabilityRecent => ({
  ...{ title, path, year, savedYear: year, rank: 1 },
  ...{ isCloud: false, region: null, projectGuid: null, modelGuid: null },
});
export const cloudRecent = (title: string): CapabilityRecent => ({
  ...recent(title, `cld://US/{${project}}p/{${model}}${title}.rvt`),
  ...{ isCloud: true, region: "US", projectGuid: project, modelGuid: model },
});

export function seedRecents(home: string, rows: readonly CapabilityRecent[]) {
  mkdirSync(join(home, "Revit"), { recursive: true });
  writeFileSync(join(home, "Revit", "recents.json"), JSON.stringify(rows));
}
