import {
  calc,
  FAN_DETAIL_LIMIT,
  fanDetailLimitMessage,
  fansCalcData,
  openFanCalcSchema,
} from "@pe/ducts/product/fans";
import { ductsDesign } from "@pe/ducts/contract/duct-systems/ducts";
import { decisionKeyCode, subjectOf } from "@pe/host-contracts/agent";
import { calcSnapshot } from "@pe/ducts/domain/calc/scoped-snapshot";
import { mergeSnapshots } from "@pe/ducts/domain/system-reads";
import { DUCTS_IDS_PER_READ } from "@pe/ducts/contract/reading";
import { recordedRulings, rulingsNote } from "@pe/ducts/domain/rulings";
import { calcState } from "@pe/ducts/domain/fans/calc/state";
import { designLayers, rosterInputsFor } from "../index.ts";
import { countedJoins } from "../duct-systems/ruling-reviews.ts";
import { stateCells } from "@pe/host-contracts/agent/slots";
import { fansDomainSlot } from "@pe/ducts/domain/fans/slots";
import { Refused } from "@pe/host-core";
import { readValue, defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { acquireDuctWalk } from "../walk-owner.ts";
import { fanPressureRows, openFan } from "./fan-calc.ts";
import { fanRoster } from "./index.ts";

export const fansCalc = defineRead(
  calc,
  Effect.fn("Fans.calc")(function* (args) {
    const fans = yield* args.fan === "all"
      ? readValue(fanPressureRows, { target: args.target })
      : readValue(fanRoster, { target: args.target });
    const requested = args.fan === "all" ? [] : [...new Set(args.fan)];
    if (requested.length > FAN_DETAIL_LIMIT)
      return yield* new Refused({
        next: { kind: "internal" },
        problem: "read.failed",
        status: 500,
        message: fanDetailLimitMessage,
      });
    const opened = yield* Effect.forEach(requested, (key) =>
      Effect.gen(function* () {
        const ref = subjectOf(key);
        const port = ref.sub && "port" in ref.sub ? ref.sub.port : null;
        const row = fans.rows.find(
          (row) => ref.keyKind === "UniqueId" && row.uniqueId === ref.key && row.portIndex === port,
        );
        if (!row)
          return yield* new Refused({
            next: { kind: "internal" },
            problem: "read.failed",
            status: 500,
            message: `Fan '${key}' is unavailable; choose it from the roster`,
          });
        return openFanCalcSchema.parse(
          yield* openFan(args.target, row.unitId, row.portIndex, args.calcPath),
        );
      }),
    );
    const rows = fans.rows.map((row) => {
      const overview = opened.find(
        (open) =>
          open.overview.fan?.unitId === row.unitId &&
          open.overview.fan?.portIndex === row.portIndex,
      )?.overview;
      return overview
        ? {
            ...row,
            blockerCount: overview.blockers.length,
            requiredEspInWg: overview.totals?.requiredEspInWg ?? null,
            requiredEspAssumedInWg: overview.totals?.requiredEspAssumedInWg ?? null,
            complete: overview.claim?.kind === "complete",
          }
        : row;
    });
    const saved = yield* readValue(designLayers, args.target);
    const { ducts: ductsDoc, fans: fansDoc, revision: ductSystemsRevision, settings } = saved;
    const design = ductsDesign(ductsDoc, fansDoc);
    const ids = [
      ...new Set(
        opened.flatMap((open) => [
          open.overview.fan!.unitId,
          ...(open.elements?.walkedElementIds ?? []),
          ...(open.elements?.beyond ?? []).flatMap((unit) => unit.elementIds),
          ...(open.inputs?.blockers ?? []).flatMap((blocker) =>
            [
              blocker.elementId,
              blocker.closer.candidate?.toElementId,
              blocker.proposal?.to.elementId,
            ].filter((id): id is number => id != null),
          ),
        ]),
      ),
    ].sort((a, b) => a - b);
    const flow = ids.length ? (yield* rosterInputsFor(args.target, saved)).flow : null;
    const geometry = [];
    if (flow) {
      for (let offset = 0; offset < ids.length; offset += DUCTS_IDS_PER_READ) {
        geometry.push(
          yield* acquireDuctWalk(args.target, {
            ...(Object.keys(flow.slots).length ? { slots: flow.slots } : {}),
            selector: { kind: "ids", ids: ids.slice(offset, offset + DUCTS_IDS_PER_READ) },
          }),
        );
      }
    }
    const data = { opened, rows, fans, geometry };
    const snapshot = mergeSnapshots(data.geometry.map((part) => part.body));
    const moved = snapshot ? countedJoins(snapshot, saved.decisions).note : undefined;
    const payload = {
      open: data.opened[0] ?? null,
      opened: [...data.opened],
      rows: data.rows,
      progress: null,
      calcView: fansCalcData.shape.calcView.parse(calcState(data.opened[0] ?? null)),
      design: fansCalcData.shape.design.parse(design),
      settings: { ducts: settings },
      fans: { ...data.fans, rows: data.rows },
      rulings: {
        note: rulingsNote(saved.decisions) ?? moved,
        roles: Object.fromEntries(
          recordedRulings(saved.decisions).flatMap(({ segment, key, value }) =>
            segment === "roles" && (value === "fan" || value === "passive") ? [[key, value]] : [],
          ),
        ),
        saw: Object.fromEntries(
          saved.decisions.decisions.flatMap((r) =>
            r.key.ruling === "join" && r.replaces.length
              ? [[decisionKeyCode(r.key), [...r.replaces]]]
              : [],
          ),
        ),
      },
      ductSystemsWork: ductsDoc,
      ductSystemsRevision,
      fansWork: fansDoc,
      calcSnapshot: snapshot
        ? {
            ...calcSnapshot(snapshot),
            sourceVersion:
              data.geometry
                .map((part) => part.version)
                .filter(Boolean)
                .join("+") || undefined,
            slotSources: flow?.slotSources,
          }
        : ({ kind: "absent" } as const),
    };
    return {
      ...payload,
      cells: [
        ...stateCells(fansDomainSlot, {
          rows: args.fan === "all" ? [] : args.fan,
          work: fansDoc,
          read: payload,
        }),
      ],
    };
  }),
);
