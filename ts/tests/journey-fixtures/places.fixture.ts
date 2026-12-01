import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const withdrawn = "ca100000-0000-4000-8000-000000000001";
export const unknownField = "ca100000-0000-4000-8000-000000000002";
export const priorPlacesIncarnation = 1;

export async function seedPlaces(home: string) {
  const state = join(home, ".local-state", "state");
  await mkdir(state, { recursive: true });
  await writeFile(join(state, "shell-incarnation.json"), JSON.stringify(priorPlacesIncarnation));
  const base = { document: null, work: null, at: "2026-12-01T00:00:00Z" };
  await writeFile(
    join(state, "places.json"),
    JSON.stringify({
      format: 2,
      places: [
        { ...base, id: withdrawn, route: "withdrawn-tool", fields: {} },
        { ...base, id: unknownField, route: "settings", fields: { removedSetting: true } },
      ],
      delivered: {},
      seen: {},
      selected: null,
      lineage: {},
      lineageThrough: {},
      saveAs: [],
    }),
  );
}
