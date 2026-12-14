import { aggregate, load, sum, type Unit, type Project, type Room, type Load } from "./fixtures";

export const fmt = (n: number, digits = 0) =>
  Number.isFinite(n)
    ? n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits })
    : "—";
export const ratio = (n: number, d: number) => (d > 0 && n > 0 ? n / d : NaN);
export const plus = (v: number) => (v > 0 ? "+" + fmt(v) : fmt(v));
export const balance = (r: Room) => r.supply + r.oa + r.transfer - r.ret - r.exhaust;
export const exception = (u: Unit) => u.override?.values;
export const demand = (u: Unit) => ({ ...u.load, ...exception(u) });
export function size(p: Project, u: Unit) {
  const children = p.units.filter((c) => c.parent === u.tag);
  const base = children.length ? aggregate(children.map(demand)) : u.load;
  const l = { ...base, ...exception(u) };
  const r = u.rating;
  const cap = { sens: r.sens * u.qty, net: r.net * u.qty, heat: r.heat * u.qty };
  const party = l.sens + u.people * p.partySens,
    partyNet = l.net + u.people * p.partyNet;
  const gauges = [
    { name: "Sensible", load: l.sens, cap: cap.sens },
    { name: "Net cooling", load: l.net, cap: cap.net },
    { name: "Heating", load: l.heat, cap: cap.heat },
    { name: "Party", load: u.people ? party : 0, cap: cap.sens },
  ].map((g) => ({ ...g, value: ratio(g.cap, g.load) }));
  const deficit = l.heat - cap.heat;
  const strips =
    u.parent && cap.heat && deficit > p.threshold ? Math.ceil(deficit / p.conversion) : 0;
  const connected = ratio(
    sum(children, (c) => c.rating.nominal * c.qty),
    r.nominal * u.qty,
  );
  const correction = cap.sens && cap.sens < l.sens ? (cap.net + cap.sens) / 2 : NaN;
  return {
    children,
    base,
    l,
    cap,
    partyNet,
    gauges,
    strips,
    connected,
    correction,
    estimate: u.estimate || children.some((c) => c.estimate),
  };
}
export function ventilation(p: Project) {
  const irc =
    30 +
    15 *
      (Math.min(5, Math.max(0, Math.ceil(p.ventArea / 1500) - 1)) +
        Math.min(4, Math.floor(p.ventBeds / 2)));
  const ash = p.occupants * 7.5 + p.ventArea * 0.03;
  const required = Math.max(irc, ash) * (p.ventMode === "Intermittent" ? 2 : 1);
  const bar = (p.barPeople * p.personRate + p.barArea * p.areaRate) / p.ez;
  const sauna = p.sauna * 3412.14 * 0.15;
  const factor = 1.08 * (p.maxTemp - p.db);
  const av = factor > 0 ? (p.solveCfm ? p.avHeat / factor : p.closetCfm * factor) : NaN;
  return { irc, ash, required, bar, sauna, av };
}
export const zoneRooms = (p: Project, tag: string) => p.rooms.filter((r) => r.system === tag);
export const getUnit = (p: Project, tag: string) => p.units.find((u) => u.tag === tag)!;
export function serialize(p: Project, u: Unit) {
  const row = (name: string, l: Load) =>
    [name, "", "", "", l.area, l.sens, l.lat, l.net, l.heat, l.cfm, l.cfm, l.cfm].join("\t");
  return [
    "Scope\tNet Ton\tRec Ton\tft²/Ton\tArea\tSen Gain\tLat Gain\tNet Gain\tSen Loss\tSys Htg CFM\tSys Clg CFM\tSys Act CFM",
    row("System 1 " + u.name + " " + u.tag, u.load),
    ...zoneRooms(p, u.tag).map((r) => row(r.id, r.load)),
  ].join("\n");
}
const identity = (s: string) =>
  s
    .replace(/^\d+\s*-\s*/, "")
    .trim()
    .toLowerCase();
export function parse(p: Project, text: string) {
  const systems = new Map<string, Load>();
  const rooms = new Map<string, { system: string; load: Load }>();
  const issues: string[] = [],
    changes: string[] = [],
    errors: string[] = [];
  let tag = "";
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const cols = line.split(/\t|\s*\|\s*/).map((s) => s.trim());
    const name = cols[0];
    if (/^(Scope|Building|Zone\b|Ventilation|Misc\. Return|Ducts?\b)/i.test(name)) continue;
    const isSystem = /^System\s+\d+/i.test(name);
    if (isSystem) tag = "";
    const raw = cols.length >= 12 ? [...cols.slice(4, 9), cols[11]] : cols.slice(1);
    const nums = raw.map((s) => Number(s.replaceAll(",", "")));
    if (
      !name ||
      nums.length !== 6 ||
      raw.some((s) => !s) ||
      nums.some((n) => !Number.isFinite(n)) ||
      nums[0] < 0 ||
      nums[5] < 0
    ) {
      errors.push("Line " + (index + 1) + " · expected 12 RHVAC or 7 summary columns");
      continue;
    }
    const l = load(...nums);
    if (isSystem) {
      const tags = name.match(/\b[A-Z]+-\d+[A-Z]?(?:-\d+)?(?![\w-])/gi) ?? [];
      if (!tags.length) errors.push(name + " · missing Mark");
      if (tags.length > 1 && !tags.every((t) => /^WS-/i.test(t))) {
        errors.push(name + " · split the load before assigning it to multiple systems");
        continue;
      }
      for (const mark of tags) {
        const key = mark.toUpperCase();
        const unit = p.units.find((u) => u.tag === key);
        if (!unit) {
          issues.push(key + " · no Revit equipment");
          continue;
        }
        if (p.units.some((u) => u.parent === key) || systems.has(key)) {
          errors.push(key + " · parent or duplicate Mark");
          continue;
        }
        if (tags.length === 1) tag = key;
        systems.set(key, l);
        for (const k of Object.keys(l) as (keyof Load)[])
          if (l[k] !== unit.load[k])
            changes.push(key + " " + k + " " + fmt(unit.load[k]) + " → " + fmt(l[k]));
        if (unit.override) issues.push(key + " · recheck override on import");
      }
    } else {
      if (!tag) {
        issues.push(name + " · no unique system");
        continue;
      }
      const matches = p.rooms.filter((r) => identity(r.id) === identity(name));
      if (matches.length !== 1) {
        issues.push(name + " · no unique Space");
        continue;
      }
      const r = matches[0];
      if (rooms.has(r.id)) {
        errors.push(name + " · duplicate room");
        continue;
      }
      if (r.zone !== tag) issues.push(r.id + " · Revit " + r.zone + " ↔ RHVAC " + tag);
      if (
        r.system !== tag ||
        Object.keys(l).some((k) => l[k as keyof Load] !== r.load[k as keyof Load])
      )
        changes.push(r.id + " · room load or membership changed");
      rooms.set(r.id, { system: tag, load: l });
    }
  }
  for (const r of p.rooms)
    if (systems.has(r.zone) && !rooms.has(r.id)) issues.push(r.id + " · absent from paste");
  const absent = p.units.filter((u) => u.parent && !systems.has(u.tag)).map((u) => u.tag);
  return { issues, errors, changes, absent, systems, rooms };
}
export function applyImport(p: Project, d: ReturnType<typeof parse>): Partial<Project> {
  return {
    revision: p.revision + 1,
    units: p.units.map((u) => {
      const next = d.systems.get(u.tag);
      if (u.override && p.units.some((c) => c.parent === u.tag && d.systems.has(c.tag)))
        return { ...u, override: { ...u.override, stale: true } };
      return next
        ? {
            ...u,
            load: next,
            override: u.override ? { ...u.override, stale: true } : undefined,
          }
        : u;
    }),
    rooms: p.rooms.map((r) => ({ ...r, ...d.rooms.get(r.id) })),
  };
}
export type Desk = {
  p: Project;
  edit: (patch: Partial<Project>, note?: string) => void;
  select: (tag: string) => void;
  update: (u: Unit, patch: Partial<Unit>, note?: string) => void;
  terminal: (r: Room, patch: Partial<Room>) => void;
};
