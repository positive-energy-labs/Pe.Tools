import type { House } from "@pe/loads-contract/house";

import { wholeArea, windExposedArea } from "./surface-areas.ts";

export interface HouseProblem {
  readonly code:
    | "duplicate-id"
    | "unknown-reference"
    | "opening-host-not-a-wall-or-roof"
    | "openings-larger-than-surface"
    | "zone-without-rooms"
    | "system-without-zones"
    | "no-exposed-wall"
    | "no-floor-over-crawlspace-or-basement"
    | "no-wind-data-for-shielding-class"
    | "low-duct-leakage-not-tested";
  readonly id: string;
  readonly reference?: string;
}

const HOSTS_WINDOWS = new Set(["exterior-wall", "below-grade-wall", "partition-wall"]);
const LEAKAGE_NEEDING_A_TEST = new Set(["notably-sealed", "extremely-sealed"]);
const HOSTS_SKYLIGHTS = new Set(["roof-ceiling", "partition-ceiling"]);

export function checkHouse(house: House): HouseProblem[] {
  const problems: HouseProblem[] = [];
  const index = (rows: readonly { readonly id: string }[]) => {
    const ids = new Set<string>();
    for (const { id } of rows) {
      if (ids.has(id)) problems.push({ code: "duplicate-id", id });
      ids.add(id);
    }
    return ids;
  };
  const systems = index(house.systems);
  const zones = index(house.zones);
  const rooms = index(house.rooms);
  const buffers = index(house.bufferSpaces);
  index(house.surfaces);
  index(house.openings);
  index(house.ventilation);

  const refer = (id: string, reference: string, known: ReadonlySet<string>) => {
    if (!known.has(reference)) problems.push({ code: "unknown-reference", id, reference });
  };
  for (const zone of house.zones) {
    refer(zone.id, zone.systemId, systems);
    if (!house.rooms.some((room) => room.zoneId === zone.id))
      problems.push({ code: "zone-without-rooms", id: zone.id });
  }
  for (const system of house.systems) {
    if (!house.zones.some((zone) => zone.systemId === system.id))
      problems.push({ code: "system-without-zones", id: system.id });
    if (system.ducts.some((d) => LEAKAGE_NEEDING_A_TEST.has(d.leakage) && !d.leakageTested))
      problems.push({ code: "low-duct-leakage-not-tested", id: system.id });
  }
  for (const room of house.rooms) refer(room.id, room.zoneId, zones);
  for (const { id, supply } of house.ventilation) {
    if (supply.kind === "return-duct") refer(id, supply.systemId, systems);
    if (supply.kind === "rooms") for (const { roomId } of supply.rooms) refer(id, roomId, rooms);
  }

  const surfaces = new Map(house.surfaces.map((surface) => [surface.id, surface]));
  const openings = Map.groupBy(house.openings, (opening) => opening.surfaceId);
  for (const surface of house.surfaces) {
    refer(surface.id, surface.roomId, rooms);
    if ("bufferSpaceId" in surface) refer(surface.id, surface.bufferSpaceId, buffers);
    if ("aboveGradeBufferSpaceId" in surface && surface.aboveGradeBufferSpaceId !== null)
      refer(surface.id, surface.aboveGradeBufferSpaceId, buffers);
    const cut = (openings.get(surface.id) ?? []).reduce((sum, o) => sum + o.areaSquareFeet, 0);
    if (cut > wholeArea(surface))
      problems.push({ code: "openings-larger-than-surface", id: surface.id });
  }
  for (const opening of house.openings) {
    const host = surfaces.get(opening.surfaceId);
    const allowed = opening.kind === "skylight" ? HOSTS_SKYLIGHTS : HOSTS_WINDOWS;
    if (!host)
      problems.push({
        code: "unknown-reference",
        id: opening.id,
        reference: opening.surfaceId,
      });
    else if (!allowed.has(host.kind))
      problems.push({ code: "opening-host-not-a-wall-or-roof", id: opening.id });
  }
  for (const { id, kind } of house.bufferSpaces) {
    const beside = house.surfaces.filter((s) => "bufferSpaceId" in s && s.bufferSpaceId === id);
    const above = house.surfaces.some(
      (s) => s.kind === "below-grade-wall" && s.aboveGradeBufferSpaceId === id,
    );
    if (
      (kind === "crawlspace" || kind === "basement") &&
      (beside.length > 0 || above) &&
      !beside.some((surface) => surface.kind === "partition-floor")
    )
      problems.push({ code: "no-floor-over-crawlspace-or-basement", id });
  }
  const { exposures, leakage } = house.infiltration;
  if (exposures === "one-or-two" && "shieldingClass" in leakage && leakage.shieldingClass === 1)
    problems.push({ code: "no-wind-data-for-shielding-class", id: "house" });
  if (!house.surfaces.some((surface) => windExposedArea(surface, house.bufferSpaces) > 0))
    problems.push({ code: "no-exposed-wall", id: "house" });
  return problems;
}
