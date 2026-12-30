const RHO = 983, NU = 4.75e-7, ROUGHNESS = 4.5e-5;

export function hydraulics(flow        , inner        ) {
  const d = inner / 1000, v = flow / 1000 / ((Math.PI * d * d) / 4), re = (v * d) / NU;
  const f = re < 2300 ? 64 / re : 0.25 / Math.log10(ROUGHNESS / (3.7 * d) + 5.74 / re ** 0.9) ** 2;
  return { velocity: v, friction: (f * RHO * v * v) / (2 * d) };
}

const fits = (flow        , size      , limits        ) => {
  const h = hydraulics(flow, size.inner);
  return h.velocity <= limits.maxVelocity && h.friction <= limits.maxFriction;
};

export const unsetLimits = (limits        ) =>
  ["maxVelocity", "maxFriction"].filter((name) => (limits[name] ?? null) === null);

export function size(pipes                 , catalogs                                           , limits        ,
  chosen                                  , rooted = true) {
  if (unsetLimits(limits).length) return { rows: [], unresolved: [], pumpHead: { pa: null, greyed: true } };
  const rows = pipes.map((pipe) => {
    const sizes = [...(catalogs[pipe.segment ?? ""] ?? [])].sort((a, b) => a.nominal - b.nominal);
    const current = sizes.find((s) => s.nominal === pipe.diameter);
    const flow = pipe.flow;
    const candidate = flow ? (sizes.find((s) => fits(flow, s, limits))?.nominal ?? null) : null;
    const status         = !flow ? "no-flow"
      : !current || !fits(flow, current, limits) ? "undersized"
      : candidate !== null && pipe.diameter > candidate ? "oversized" : "ok";
    return { ...pipe, candidate, chosen: chosen[pipe.uniqueId] ?? null, status };
  });
  const unresolved = rows.flatMap((row)           =>
    row.status === "no-flow" ? [{ uniqueId: row.uniqueId, kind: "no-flow" }]
    : row.status === "undersized" ? [{ uniqueId: row.uniqueId, kind: "exceeds-limit" }]
    : row.candidate === null ? [{ uniqueId: row.uniqueId, kind: "no-catalog-size" }] : []);
  const greyed = unresolved.length > 0 || !rooted;
  return { rows, unresolved, pumpHead: { pa: greyed ? null : head(rows, catalogs), greyed } };
}

function head(rows                                               , catalogs                                           ) {
  const loss = new Map                ();
  for (const row of rows) {
    const inner = catalogs[row.segment ?? ""]?.find((s) => s.nominal === (row.chosen ?? row.diameter))?.inner;
    if (inner === undefined || !row.flow || row.length === null) return null;
    loss.set(row.uniqueId, hydraulics(row.flow, inner).friction * row.length);
  }
  const downstream = Map.groupBy(rows, (row) => row.upstream);
  let worst = 0;
  const open = [[null, 0]];
  for (let at = open.pop(); at; at = open.pop())
    for (const row of downstream.get(at[0]) ?? []) {
      const total = at[1] + loss.get(row.uniqueId);
      worst = Math.max(worst, total);
      open.push([row.uniqueId, total]);
    }
  return worst;
}

const mm = (ft        ) => Math.round(ft * 304800) / 1000;
const fact = (f                                              ) => (f.state === "Value" ? f.value : null);

export function fromRevit(read                               , segments                              ) {
  const byId = new Map(read.elements.map((m) => [m.uniqueId, m]));
  const system = read.systems.find((s) => s.uniqueId === read.systemUniqueId);
  const source = system?.source.state === "Value" ? system.source.value : null;
  const start = source?.connectors.find((c) => c.connectorId === source.baseConnectorId)?.peers ?? [];
  const upstream = new Map                       ();
  // TODO: 2026-12-21 Enumerate alternate paths before using the spanning tree to size looped networks.
  const queue                            = start.map((peer) => [peer.uniqueId, null]);
  for (let item = queue.shift(); item; item = queue.shift()) {
    const [id, up] = item, member = byId.get(id);
    if (!member || upstream.has(id)) continue;
    upstream.set(id, up);
    const next = member.kind === "curve" ? id : up;
    for (const c of member.connectors) for (const peer of c.peers) queue.push([peer.uniqueId, next]);
  }
  const curves = read.elements.filter((m) => m.kind === "curve");
  const pipes = curves.map((m)       => {
    const flow = fact(m.flowCubicFeetPerSecond), nominal = fact(m.nominalDiameterFt), long = fact(m.lengthFt);
    return {
      uniqueId: m.uniqueId, label: `${m.name} ${m.elementId}`,
      flow: flow === null ? null : flow * 28.316846592, diameter: nominal === null ? 0 : mm(nominal),
      length: long === null ? null : long * 0.3048, upstream: upstream.get(m.uniqueId) ?? null,
      segment: m.segment.state === "Value" ? m.segment.value.uniqueId : null,
    };
  });
  const catalogs = Object.fromEntries(segments.segments.map((s) =>
    [s.uniqueId, s.sizes.map((z) => ({ nominal: mm(z.nominalDiameterFt), inner: mm(z.innerDiameterFt) }))]));
  return { pipes, catalogs, rooted: curves.every((m) => upstream.has(m.uniqueId)) };
}
