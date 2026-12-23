import type { House, HouseSurface, HouseSystem } from "@pe/loads-contract/house";
import type { Load, LoadLine, LoadReport, SpaceLoad, TraceStep } from "@pe/loads-contract/report";

import { altitudeFactor, latentAirBtuh, sensibleAirBtuh } from "./air.ts";
import { pressureAdjustedCfm } from "./infiltration.ts";
import { areaForOpenings, wallSplitAtGrade, windExposedArea } from "./surface-areas.ts";

export interface Rate {
  readonly heating: number;
  readonly cooling: number;
  readonly trace: readonly TraceStep[];
}

export interface Factors {
  readonly surfaces: ReadonlyMap<string, Rate>;
  readonly buriedWalls: ReadonlyMap<string, Rate>;
  readonly openings: ReadonlyMap<string, Rate & { readonly hourlyCooling: readonly number[] }>;
  readonly infiltration: { readonly heatingCfm: number; readonly coolingCfm: number };
  readonly ducts: ReadonlyMap<
    string,
    { readonly heating: number; readonly sensible: number; readonly latentBtuh: number }
  >;
}

type Component = LoadLine["component"];
type RoomId = House["rooms"][number]["id"];

const EXPOSURE_DIVERSITY_LIMIT = 1.3;
const OCCUPANT = { sensibleBtuh: 230, latentBtuh: 200 };
const NO_LOAD: Load = { heatingBtuh: 0, sensibleBtuh: 0, latentBtuh: 0 };

const SURFACE_COMPONENT: Record<HouseSurface["kind"], Component> = {
  "exterior-wall": "above-grade-walls",
  "below-grade-wall": "above-grade-walls",
  "partition-wall": "partition-walls",
  "partition-ceiling": "ceilings",
  "roof-ceiling": "ceilings",
  "partition-floor": "floors",
  "floor-over-open-air": "floors",
  "slab-on-grade": "floors",
  "basement-slab": "floors",
};
const OPENING_COMPONENT = { window: "windows", skylight: "skylights", door: "doors" } as const;

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

const add = (loads: readonly Load[]): Load => ({
  heatingBtuh: sum(loads.map((load) => load.heatingBtuh)),
  sensibleBtuh: sum(loads.map((load) => load.sensibleBtuh)),
  latentBtuh: sum(loads.map((load) => load.latentBtuh)),
});

function required<T>(from: ReadonlyMap<string, T>, id: string, what: string): T {
  const found = from.get(id);
  if (found === undefined) throw new Error(`No ${what} for ${id}`);
  return found;
}

const line = (
  component: Component,
  subjectId: string,
  load: Partial<Load>,
  trace: readonly TraceStep[] = [],
): LoadLine => ({ component, subjectId, ...NO_LOAD, ...load, trace });

const step = (
  quantity: string,
  value: number,
  unit: string,
  basis: TraceStep["basis"],
  reference: string,
): TraceStep => ({ quantity, value, unit, basis, reference });

export function assemble(house: House, factors: Factors): LoadReport {
  const { heating, cooling, elevationFeet } = house.conditions;
  const altitude = altitudeFactor(elevationFeet);
  const heatingDifference = heating.indoorF - heating.outdoorF;
  const coolingDifference = cooling.outdoorF - cooling.indoorF;
  const surfaces = new Map(house.surfaces.map((surface) => [surface.id, surface]));
  const openingsBySurface = Map.groupBy(house.openings, (opening) => opening.surfaceId);

  const air = (heatingCfm: number, coolingCfm: number, latentCfm = coolingCfm): Load => ({
    heatingBtuh: sensibleAirBtuh(altitude, heatingCfm, heatingDifference),
    sensibleBtuh: sensibleAirBtuh(altitude, coolingCfm, coolingDifference),
    latentBtuh: latentAirBtuh(altitude, latentCfm, cooling.grainsDifference),
  });
  const supplied = (unit: House["ventilation"][number], cfm: number) =>
    air(
      cfm * (1 - unit.recovery.heatingSensible),
      cfm * (1 - unit.recovery.coolingSensible),
      cfm * (1 - unit.recovery.coolingLatent),
    );

  const exhaustCfm = sum(house.ventilation.map((unit) => unit.exhaustCfm));
  const supplyCfm = sum(
    house.ventilation.map(({ supply }) => {
      if (supply.kind === "none") return 0;
      return supply.kind === "return-duct" ? supply.cfm : sum(supply.rooms.map(({ cfm }) => cfm));
    }),
  );
  const netInfiltration = air(
    pressureAdjustedCfm(factors.infiltration.heatingCfm, exhaustCfm, supplyCfm),
    pressureAdjustedCfm(factors.infiltration.coolingCfm, exhaustCfm, supplyCfm),
  );
  const exposedArea = (roomId?: RoomId) =>
    sum(
      house.surfaces
        .filter((surface) => roomId === undefined || surface.roomId === roomId)
        .map(windExposedArea),
    );
  const houseExposedArea = exposedArea();

  const steadyLines = (room: House["rooms"][number]): LoadLine[] => {
    const rated = (
      component: Component,
      id: string,
      size: number,
      unit: "ft2" | "ft",
      rate: Rate,
    ) =>
      line(component, id, { heatingBtuh: size * rate.heating, sensibleBtuh: size * rate.cooling }, [
        step("net size", size, unit, "input", "Form J1"),
        ...rate.trace,
      ]);
    const envelope = house.surfaces
      .filter((surface) => surface.roomId === room.id)
      .flatMap((surface) => {
        const { id, kind } = surface;
        const cut = sum((openingsBySurface.get(id) ?? []).map((o) => o.areaSquareFeet));
        const perimeter = kind === "slab-on-grade";
        const size = perimeter ? surface.exposedPerimeterFeet : areaForOpenings(surface) - cut;
        const lines = [];
        if (size > 0) {
          const rate = required(factors.surfaces, id, "surface rate");
          const partition = kind === "below-grade-wall" && surface.aboveGradeBufferSpaceId !== null;
          const component = partition ? "partition-walls" : SURFACE_COMPONENT[kind];
          lines.push(rated(component, id, size, perimeter ? "ft" : "ft2", rate));
        }
        const buried = kind === "below-grade-wall" ? wallSplitAtGrade(surface).belowGrade : 0;
        if (buried > 0) {
          const rate = required(factors.buriedWalls, id, "buried wall rate");
          lines.push(rated("below-grade-walls", id, buried, "ft2", rate));
        }
        return lines;
      });
    const share = houseExposedArea === 0 ? 0 : exposedArea(room.id) / houseExposedArea;
    const roomSupply = house.ventilation.flatMap((unit) =>
      unit.supply.kind === "rooms"
        ? unit.supply.rooms
            .filter(({ roomId }) => roomId === room.id)
            .map(({ cfm }) => line("room-ventilation", unit.id, supplied(unit, cfm)))
        : [],
    );
    return [
      ...envelope,
      line(
        "infiltration",
        room.id,
        {
          heatingBtuh: share * netInfiltration.heatingBtuh,
          sensibleBtuh: share * netInfiltration.sensibleBtuh,
          latentBtuh: share * netInfiltration.latentBtuh,
        },
        [step("share of exposed wall", share, "ratio", "formula", "Worksheet E")],
      ),
      ...roomSupply,
      line(
        "occupants",
        room.id,
        {
          sensibleBtuh: room.occupants * OCCUPANT.sensibleBtuh,
          latentBtuh: room.occupants * OCCUPANT.latentBtuh,
        },
        [step("occupants", room.occupants, "people", "input", "Section 3-11")],
      ),
      line("appliances", room.id, {
        sensibleBtuh: room.applianceSensibleBtuh,
        latentBtuh: room.applianceLatentBtuh,
      }),
    ];
  };
  const steadyByRoom = new Map(house.rooms.map((room) => [room.id, steadyLines(room)]));

  const openingLines = (roomIds: ReadonlySet<RoomId>, procedure: "average" | "peak") => {
    const own = house.openings
      .filter((opening) =>
        roomIds.has(required(surfaces, opening.surfaceId, "host surface").roomId),
      )
      .map((opening) => ({
        opening,
        rate: required(factors.openings, opening.id, "opening rate"),
      }));
    const glass = own.filter(({ opening }) => opening.kind !== "door");
    const hours = Math.max(0, ...glass.map(({ rate }) => rate.hourlyCooling.length));
    const hourlyBtuh = Array.from({ length: hours }, (_, hour) =>
      sum(glass.map(({ opening, rate }) => opening.areaSquareFeet * rate.hourlyCooling[hour]!)),
    );
    const peakBtuh = Math.max(0, ...hourlyBtuh);
    const peakHour = hourlyBtuh.indexOf(peakBtuh);
    const limit = EXPOSURE_DIVERSITY_LIMIT * (hours === 0 ? 0 : sum(hourlyBtuh) / hours);
    return {
      hourlyBtuh,
      excursion: Math.max(0, peakBtuh - limit),
      lines: own.map(({ opening, rate }) => {
        const atPeak = procedure === "peak" && opening.kind !== "door" && peakHour >= 0;
        const coolingRate = atPeak ? rate.hourlyCooling[peakHour]! : rate.cooling;
        return line(
          OPENING_COMPONENT[opening.kind],
          opening.id,
          {
            heatingBtuh: opening.areaSquareFeet * rate.heating,
            sensibleBtuh: opening.areaSquareFeet * coolingRate,
          },
          [step("area", opening.areaSquareFeet, "ft2", "input", "Form J1"), ...rate.trace],
        );
      }),
    };
  };

  const systemRooms = (system: HouseSystem) => {
    const zones = new Set(house.zones.filter((z) => z.systemId === system.id).map((z) => z.id));
    return house.rooms.filter((room) => zones.has(room.zoneId));
  };

  const space = (
    id: string,
    rooms: House["rooms"],
    system: HouseSystem,
    procedure: "average" | "peak",
    systemLines: readonly LoadLine[] = [],
  ): SpaceLoad => {
    const roomIds = new Set(rooms.map((room) => room.id));
    const openings = openingLines(roomIds, procedure);
    const spaceLines = [
      ...openings.lines,
      ...rooms.flatMap((room) => required(steadyByRoom, room.id, "room")),
    ];
    const subtotal = add(spaceLines);
    const duct = required(factors.ducts, system.id, "duct factor");
    const area = (of: House["rooms"]) => sum(of.map((room) => room.floorAreaSquareFeet));
    const excursion = procedure === "average" ? openings.excursion : 0;
    const lines = [
      ...spaceLines,
      line("ducts", system.id, {
        heatingBtuh: subtotal.heatingBtuh * duct.heating,
        sensibleBtuh: subtotal.sensibleBtuh * duct.sensible,
        latentBtuh: (duct.latentBtuh * area(rooms)) / area(systemRooms(system)),
      }),
      line("glass-excursion", id, { sensibleBtuh: excursion }, [
        step("limit over average", EXPOSURE_DIVERSITY_LIMIT, "ratio", "formula", "Appendix 3"),
      ]),
      ...systemLines,
    ];
    return {
      id,
      glass: {
        procedure,
        hourlyBtuh: openings.hourlyBtuh,
        adequateExposureDiversity: openings.excursion === 0,
      },
      lines,
      subtotal,
      total: add(lines),
    };
  };

  const systems = new Map(house.systems.map((system) => [system.id, system]));
  const zones = new Map(house.zones.map((zone) => [zone.id, zone]));
  const systemOf = (zoneId: string) =>
    required(systems, required(zones, zoneId, "zone").systemId, "system");
  const procedureOf = (system: HouseSystem) =>
    system.coolingControl === "zoned" ? "peak" : "average";

  return {
    rooms: house.rooms.map((room) => {
      const system = systemOf(room.zoneId);
      return space(room.id, [room], system, procedureOf(system));
    }),
    zones: house.zones.map((zone) => {
      const system = systemOf(zone.id);
      const rooms = house.rooms.filter((room) => room.zoneId === zone.id);
      return space(zone.id, rooms, system, procedureOf(system));
    }),
    systems: house.systems.map((system) =>
      space(system.id, systemRooms(system), system, "average", [
        ...house.ventilation.flatMap((unit) =>
          unit.supply.kind === "return-duct" && unit.supply.systemId === system.id
            ? [line("ventilation", unit.id, supplied(unit, unit.supply.cfm))]
            : [],
        ),
        line("humidification", system.id, { heatingBtuh: system.humidificationBtuh }),
        line("piping", system.id, { heatingBtuh: system.pipeLossBtuh }),
        line("blower", system.id, { sensibleBtuh: system.blowerHeatBtuh }),
        line("moisture-migration", system.id, { latentBtuh: system.moistureMigrationBtuh }),
      ]),
    ),
  };
}
