import { fanRoster, networkCalcs as fanNetworkCalcs } from "@pe/ducts/product/fans";
import {
  DUCTS_DETAIL_LIMIT,
  ductDetailLimitMessage,
  ductsPricingData,
  ROOMS_CFM,
} from "@pe/ducts/contract/duct-systems/ducts-read";
import * as contracts from "@pe/ducts/contract/duct-systems/contract";
import { ductsDesign } from "@pe/ducts/contract/duct-systems/ducts";
import { designCalcSlot } from "@pe/ducts/contract/duct-systems/slots";
import { pricingValue, pricingWire } from "@pe/ducts/domain/duct-systems/pricing-value";
import { systemList } from "@pe/ducts/domain/duct-systems/system-list";
import { resolveCriteria } from "@pe/ducts/domain/calc/inputs";
import { mergeSnapshots, portWalkSystems, SYSTEMS_PER_READ } from "@pe/ducts/domain/system-reads";
import { elementLabeler } from "@pe/ducts/domain/element-label";
import { nameTerminals, proposeRooms, supplyTerminals } from "@pe/ducts/domain/room-terminals";
import { TABLE_IDS } from "@pe/ducts/domain/table-ids";
import { rosterInputsFor, designLayers, ductsCoreReads, firmLayer, workLayer } from "../index.ts";
import { stateCells } from "@pe/host-contracts/agent/slots";
import { Refused, RevitRead } from "@pe/host-core";
import { DUCTS_IDS_PER_READ } from "@pe/ducts/contract/reading";
import { Readings } from "@pe/host-core/readings";
import { readValue, defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { rebindNeighborIds, rulingReviews } from "./ruling-reviews.ts";
import { acquireDuctWalk, snapshotProvenance } from "../walk-owner.ts";

const rosterHandle = { ...contracts.roster, data: contracts.roster.data.and(snapshotProvenance) };
const networkHandle = {
  ...contracts.network,
  data: contracts.network.data.and(snapshotProvenance),
};

const rosterRead = defineRead(rosterHandle, ({ target }) =>
  Effect.gen(function* () {
    const layers = yield* readValue(designLayers, target);
    const acquired = yield* rosterInputsFor(target, layers);
    const { version } = acquired;
    if (!version) {
      return yield* new Refused({
        next: { kind: "again" },
        problem: "ducts.missing-version",
        status: 409,
        message: "Duct roster has no observation version",
      });
    }
    return {
      ...acquired.snapshot,
      rows: systemList(acquired.snapshot, null),
      sourceVersion: version,
      slotSources: acquired.flow.slotSources,
      ...(acquired.reuse && { reuse: acquired.reuse }),
    };
  }),
);

const network = defineRead(networkHandle, (args) =>
  Effect.gen(function* () {
    const roster = yield* readValue(rosterRead, { target: args.target });
    const layers = yield* readValue(designLayers, args.target);
    const { design } = layers;
    const fan = args.fan;
    const port =
      fan &&
      (yield* readValue(fanRoster, { target: args.target })).rows.find(
        (row) => row.uniqueId === fan.uniqueId && row.portIndex === fan.portIndex,
      );
    if (fan && !port)
      return yield* new Refused({
        next: { kind: "again" },
        problem: "ducts.unknown-port",
        status: 400,
        message: "Fan port is not in this document",
      });
    const walk = port
      ? yield* Effect.gen(function* () {
          const criteria = resolveCriteria(
            workLayer(design, { ducts: layers.revision, fans: layers.fansRevision }),
            firmLayer(layers.firm, layers.settings),
          );
          const { flow } = yield* rosterInputsFor(args.target, layers);
          return yield* acquireDuctWalk(args.target, {
            ...(Object.keys(flow.slots).length ? { slots: flow.slots } : {}),
            selector: {
              kind: "from",
              unitId: port.unitId,
              candidateBoxIn: criteria.healBoxIn.value,
            },
          });
        })
      : null;
    const names = walk
      ? portWalkSystems(walk.body, port!.unitId, port!.portIndex, roster.systems)
      : [...new Set(args.system)];
    const unknown = names.filter((name) => !roster.systems.some((s) => s.name === name));
    if (unknown.length) {
      return yield* new Refused({
        next: { kind: "again" },
        problem: "ducts.unknown-system",
        status: 400,
        message: `System is not in this document: ${unknown.join(", ")}`,
      });
    }
    const wanted = [
      ...new Set(
        roster.systems.filter((system) => names.includes(system.name)).map((system) => system.id),
      ),
    ];
    if (wanted.length > DUCTS_DETAIL_LIMIT)
      return yield* new Refused({
        next: { kind: "again" },
        problem: "ducts.detail-limit",
        status: 400,
        message: ductDetailLimitMessage,
      });
    const parts = [];
    for (let i = 0; i < wanted.length; i += SYSTEMS_PER_READ) {
      const systemIds = wanted.slice(i, i + SYSTEMS_PER_READ);
      const response = yield* acquireDuctWalk(args.target, {
        slots: roster.slots,
        selector: { kind: "systems", systemIds },
      });
      if (!response.version) {
        return yield* new Refused({
          next: { kind: "again" },
          problem: "ducts.missing-version",
          status: 409,
          message: "Duct network has no observation version",
        });
      }
      parts.push({
        ...response.body,
        ...(response.reuse && { reuse: response.reuse }),
        sourceVersion: response.version,
        slotSources: roster.slotSources,
        systemReads: {
          completed: systemIds,
          missing: systemIds.filter((id) => !response.body.systems.some((s) => s.id === id)),
        },
      });
    }
    const reuse =
      parts.length === 1 ? parts[0]?.reuse : parts.length === 0 ? roster.reuse : undefined;
    return {
      ...(mergeSnapshots(parts) ?? roster),
      ...(reuse && { reuse }),
      slotSources: parts.at(-1)?.slotSources ?? roster.slotSources,
      sourceVersion: parts.length
        ? parts.map((part) => part.sourceVersion).join("+")
        : roster.sourceVersion,
      systemReads: {
        completed: parts.flatMap((part) => part.systemReads.completed),
        missing: parts.flatMap((part) => part.systemReads.missing),
      },
    };
  }),
);

export const ductSystemsCoreReads = {
  roster: rosterRead,

  overview: defineRead(contracts.overview, (args) =>
    Effect.gen(function* () {
      const { rows, sourceVersion } = yield* readValue(rosterRead, args);
      return { rows, sourceVersion };
    }),
  ),

  network,
  roomTerminals: defineRead(
    contracts.roomTerminals,
    Effect.fn("DuctSystems.roomTerminals")(function* ({ target }) {
      const read = yield* (yield* Readings).consume(ROOMS_CFM, target);
      if (!read.ok) return { reason: read.reason, rooms: [], unplaced: [] };
      const roster = yield* readValue(rosterRead, { target });
      const { rooms: held } = yield* readValue(designLayers, target);
      const ids = supplyTerminals(roster, held).map(({ id }) => id);
      const placed = [];
      for (let i = 0; i < ids.length; i += DUCTS_IDS_PER_READ)
        placed.push(
          ...(yield* acquireDuctWalk(target, {
            slots: roster.slots,
            selector: { kind: "ids", ids: ids.slice(i, i + DUCTS_IDS_PER_READ) },
          })).body.nodes,
        );
      const wanted = new Set(ids);
      const proposed = proposeRooms(
        read.rows,
        held,
        placed.filter(({ id }) => wanted.has(id)),
        roster.levels,
      );
      return {
        reason: null,
        rooms: nameTerminals(proposed.rooms, roster),
        unplaced: proposed.unplaced
          .map(({ id }) => id)
          .map(elementLabeler(roster, { unique: true })),
      };
    }),
  ),
  pricing: defineRead(
    { ...contracts.pricing, data: ductsPricingData.extend({ network: network.output }) },
    Effect.fn("DuctSystems.pricing")(function* (args) {
      const net = yield* readValue(network, args);
      const layers = yield* readValue(designLayers, args.target);
      const catalog = yield* readValue(ductsCoreReads.catalogs, { target: args.target });
      const tables = yield* (yield* RevitRead).native("ducts.tables", {
        via: null,
        role: "acquire",
        target: { kind: "document", key: args.target },
        request: { ids: [...TABLE_IDS] },
      });
      const roster = yield* readValue(rosterRead, { target: args.target });
      const wanted = roster.systems.filter((system) =>
        args.fan
          ? net.systemReads.completed.includes(system.id)
          : args.system.includes(system.name),
      );
      if (
        wanted.some((system) => !net.systemReads.completed.includes(system.id)) ||
        net.systemReads.missing.length
      )
        return yield* new Refused({
          next: { kind: "internal" },
          problem: "read.failed",
          status: 500,
          message: "Pricing requires every requested system batch; read the network coverage",
        });
      const fans = yield* readValue(fanRoster, { target: args.target });
      const {
        sourceVersion: _version,
        systemReads: _coverage,
        slotSources: _sources,
        reuse: _reuse,
        ...snapshot
      } = net;
      const { design } = layers;
      const calcs = yield* readValue(fanNetworkCalcs, {
        snapshot,
        tables: tables.body,
        catalogs: catalog.tables,
        design,
        firm: firmLayer(layers.firm, layers.settings),
        revision: layers.revision,
      });
      const result = pricingWire(pricingValue(snapshot, calcs, design, layers.settings));
      const priced = new Map(result.analysis.systems.map((row) => [row.key, row]));
      let reviews = rulingReviews(net, layers.decisions);
      const neighborIds = rebindNeighborIds(net, layers.decisions, reviews);
      if (neighborIds.length) {
        const nodes = [];
        const segments = [];
        for (let i = 0; i < neighborIds.length; i += DUCTS_IDS_PER_READ) {
          const { body } = yield* acquireDuctWalk(args.target, {
            slots: roster.slots,
            selector: { kind: "ids", ids: neighborIds.slice(i, i + DUCTS_IDS_PER_READ) },
          });
          nodes.push(...body.nodes);
          segments.push(...body.segments);
        }
        reviews = rulingReviews(net, layers.decisions, { nodes, segments });
      }
      const payload = {
        ...result,
        analysis: {
          ...result.analysis,
          systems: roster.rows.map((row) => priced.get(row.key) ?? row),
        },
        fanRows: fans.rows,
        design: ductsDesign(layers.ducts, layers.fans),
        decisions: layers.decisions,
        rulingReviews: reviews,
        roomTerminals: nameTerminals(layers.rooms, roster),
        network: net,
        ductSystemsWork: layers.ducts,
        fansWork: layers.fans,
        catalogFindings: catalog.findings,
        criteria: resolveCriteria(
          workLayer(design),
          firmLayer(layers.firm, layers.settings),
          null,
          { Work: layers.revision },
        ),
        firm:
          "refused" in layers.firm
            ? layers.firm
            : {
                version: firmLayer(layers.firm, layers.settings).version,
                path: layers.firm.path,
                present: layers.firm.present,
              },
        settings: { ducts: layers.settings } as Readonly<Record<string, typeof layers.settings>>,
      };
      return {
        ...payload,
        cells: [
          ...stateCells(designCalcSlot, { rows: args.system, work: layers.ducts, read: payload }),
        ],
      };
    }),
  ),
} as const;
