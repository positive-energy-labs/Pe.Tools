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
  const exposedArea = (rooms: House["rooms"]) => {
    const ids = new Set(rooms.map(({ id }) => id));
    return sum(
      house.surfaces
        .filter((surface) => ids.has(surface.roomId))
        .map((surface) => windExposedArea(surface, house.bufferSpaces)),
    );
  };
  const exposedShare = (room: House["rooms"][number], served: "heated" | "cooled") => {
    const all = exposedArea(house.rooms.filter((other) => other[served]));
    return room[served] && all > 0 ? exposedArea([room]) / all : 0;
  };

  const servedOnly = (room: House["rooms"][number], row: LoadLine): LoadLine => ({
    ...row,
    heatingBtuh: room.heated ? row.heatingBtuh : 0,
    sensibleBtuh: room.cooled ? row.sensibleBtuh : 0,
    latentBtuh: room.cooled ? row.latentBtuh : 0,
  });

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
    const heatingShare = exposedShare(room, "heated");
    const coolingShare = exposedShare(room, "cooled");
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
          heatingBtuh: heatingShare * netInfiltration.heatingBtuh,
          sensibleBtuh: coolingShare * netInfiltration.sensibleBtuh,
          latentBtuh: coolingShare * netInfiltration.latentBtuh,
        },
        [
          step("share of heated exposed wall", heatingShare, "ratio", "formula", "Worksheet E"),
          step("share of cooled exposed wall", coolingShare, "ratio", "formula", "Worksheet E"),
        ],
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
    ].map((row) => servedOnly(room, row));
  };
  const steadyByRoom = new Map(house.rooms.map((room) => [room.id, steadyLines(room)]));

  const openingLines = (rooms: House["rooms"], procedure: "average" | "peak") => {
    const served = new Map(rooms.map((room) => [room.id, room]));
    const own = house.openings.flatMap((opening) => {
      const room = served.get(required(surfaces, opening.surfaceId, "host surface").roomId);
      const rate = required(factors.openings, opening.id, "opening rate");
      return room ? [{ opening, room, rate }] : [];
    });
    const glass = own.filter(({ opening, room }) => opening.kind !== "door" && room.cooled);
    const hours = Math.max(0, ...glass.map(({ rate }) => rate.hourlyCooling.length));
    const hourlyBtuh = Array.from({ length: hours }, (_, hour) =>
      sum(glass.map(({ opening, rate }) => opening.areaSquareFeet * rate.hourlyCooling[hour]!)),
    );
    const peakBtuh = Math.max(0, ...hourlyBtuh);
    const limit = EXPOSURE_DIVERSITY_LIMIT * (hours === 0 ? 0 : sum(hourlyBtuh) / hours);
    const averageBtuh = sum(
      glass.map(({ opening, rate }) => opening.areaSquareFeet * rate.cooling),
    );
    return {
      hourlyBtuh,
      adequateExposureDiversity: peakBtuh <= limit,
      excursion: Math.max(0, peakBtuh - (procedure === "peak" ? averageBtuh : limit)),
      lines: own.map(({ opening, room, rate }) =>
        servedOnly(
          room,
          line(
            OPENING_COMPONENT[opening.kind],
            opening.id,
            {
              heatingBtuh: opening.areaSquareFeet * rate.heating,
              sensibleBtuh: opening.areaSquareFeet * rate.cooling,
            },
            [step("area", opening.areaSquareFeet, "ft2", "input", "Form J1"), ...rate.trace],
          ),
        ),
      ),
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
    whole: { readonly ductLatentBtuh: number; readonly lines: readonly LoadLine[] } = {
      ductLatentBtuh: 0,
      lines: [],
    },
  ): SpaceLoad => {
    const openings = openingLines(rooms, procedure);
    const spaceLines = [
      ...openings.lines,
      ...rooms.flatMap((room) => required(steadyByRoom, room.id, "room")),
    ];
    const subtotal = add(spaceLines);
    const duct = required(factors.ducts, system.id, "duct factor");
    const lines = [
      ...spaceLines,
      line("ducts", system.id, {
        heatingBtuh: subtotal.heatingBtuh * duct.heating,
        sensibleBtuh: subtotal.sensibleBtuh * duct.sensible,
        latentBtuh: whole.ductLatentBtuh,
      }),
      line("glass-excursion", id, { sensibleBtuh: openings.excursion }),
      ...whole.lines,
    ];
    return {
      id,
      glass: {
        procedure,
        hourlyBtuh: openings.hourlyBtuh,
        adequateExposureDiversity: openings.adequateExposureDiversity,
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
    systems: house.systems.map((system) => {
      const load = space(system.id, systemRooms(system), system, "average", {
        ductLatentBtuh: required(factors.ducts, system.id, "duct factor").latentBtuh,
        lines: [
          ...house.ventilation.flatMap((unit) =>
            unit.supply.kind === "return-duct" && unit.supply.systemId === system.id
              ? [line("ventilation", unit.id, supplied(unit, unit.supply.cfm))]
              : [],
          ),
          line("humidification", system.id, { heatingBtuh: system.humidificationBtuh }),
          line("piping", system.id, { heatingBtuh: system.pipeLossBtuh }),
          line("blower", system.id, { sensibleBtuh: system.blowerHeatBtuh }),
          line("moisture-migration", system.id, { latentBtuh: system.moistureMigrationBtuh }),
        ],
      });
      return { ...load, latentForEquipmentBtuh: Math.max(0, load.total.latentBtuh) };
    }),
  };
}
