import type { HostOffers, CommandBody } from "@pe/host-internal/product";
import { product as ductSystems } from "@pe/ducts-contract/product/duct-systems";
import { builtinCommands } from "@pe/host-contracts/agent/semantic-actions";
import { product as fans } from "@pe/ducts-contract/product/fans";
const fansTool = fans.tool;

import {
  type DecisionsReading,
  isRecord,
  siblingWork,
  subjectOf,
  workKey,
  type WorkPath,
} from "@pe/host-contracts/agent";
import { ductsDesign, ownerBlobReplacementSchema } from "@pe/ducts-contract/duct-systems/ducts";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import {
  defineCommand,
  HomeRead,
  resolveOpenDocument,
  RevitRead,
  WorkRead,
  type FeedDeps,
  type Refused,
  type RequestIdentity,
} from "@pe/host-core";
import { HEAVY_READ_KINDS } from "@pe/host-core/cache";
import {
  consumedWork,
  openProductDocument,
  productDecode,
  productRefusal,
  productTry,
  productWorkWrite,
  readProductWork,
  stepResult,
} from "@pe/host-internal/product-command";
import { Clock, Effect } from "effect";
import type { Capture } from "@pe/ducts-domain/capture";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { z } from "zod";
import { resolveCriteria } from "@pe/ducts-domain/calc/inputs";

import { firmLayer, workLayer, acquireSnapshotInputs, terminalFlowSlot } from "./ducts-inputs.ts";
import { countedJoins } from "./duct-systems/ruling-reviews.ts";
import { ductLayers, type CatalogReading } from "./index.ts";
import { acquireFreshDuctWalk, type WalkRequest } from "./walk-owner.ts";

import type { DuctsApply } from "@pe/host-contracts/generated";
import { ROOMS_CFM } from "@pe/ducts-contract/duct-systems/ducts-read";
import { recordedRooms, roomRows, isRoomTerminals } from "@pe/ducts-domain/room-terminals";
import { rulesRequest, rulingsNote, withRecorded, decidedRuling } from "@pe/ducts-domain/rulings";
import { ductWriteEvidence } from "@pe/ducts-domain/write-evidence";
import { ductWriteExpect } from "@pe/ducts-domain/write-expect";

export type DuctActionDependencies = Pick<HostOffers, "cache" | "documentMark" | "readings">;
type ReadResult<A> = Effect.Effect<A, Refused, FeedDeps | RequestIdentity>;
export type ReadSnapshot = (selector: Record<string, unknown>) => ReadResult<Capture<DuctSnapshot>>;
type Intent = {
  groups?: string[];
  walk?: { unitId: number; portIndex: number };
  fan?: { unitId: number; systemId: number };
};
type ReadNative = <K extends "ducts.tables">(
  key: K,
  input: unknown,
) => ReadResult<z.output<ReturnType<typeof nativeResponseSchema<K>>>>;
export interface DuctActionPreparation {
  flow?: Awaited<ReturnType<typeof terminalFlowSlot>>;
  intent: Intent;
  read: ReadSnapshot;
  readNative: ReadNative;
  snapshot: Capture<DuctSnapshot>;
  decisions: DecisionsReading | null;
  design: import("@pe/ducts-contract/duct-systems/ducts").DuctsDesign;
  designFor: (
    snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
  ) => import("@pe/ducts-contract/duct-systems/ducts").DuctsDesign;
  doc: import("@pe/ducts-contract/system-work").DuctsRouteDocument;
  fans: import("@pe/ducts-contract/fans/fans").FansRouteDocument;
  firm: import("@pe/ducts-contract/duct-inputs").DuctsFirm;
  catalogs: ReadResult<CatalogReading>;
  appliedAt: string | undefined;
}
const ductCommands = {
  ...ductSystems.tool.commands,
  "sheet.plan": builtinCommands["sheet.plan"],
  "sheet.apply": builtinCommands["sheet.apply"],
};

export interface DuctAction {
  ruled: boolean;
  snapshot: (intent: Intent, read: ReadSnapshot) => ReadResult<Capture<DuctSnapshot>>;
  derive: (input: DuctActionPreparation) => ReadResult<{
    input: object;
    dependencies: unknown;
    cells?: readonly (readonly [string, string])[];
    subjects?: Record<string, string>;
    nothingToWrite?: boolean;
    labels?: Record<string, string>;
    claim?: { basis: string; requiredEspInWg: number };
  }>;
  entry: {
    key: string;
    native: string;
    rehearsalPlan?: "ducts.plan-heal" | "ducts.plan-assign-fan";
    intentPath?: WorkPath;
    refusePlan: ((value: unknown) => string | null) | null;
    retires: (
      input: Record<string, unknown>,
      value: unknown,
      subjects: Record<string, string>,
      cells: [string, string][],
    ) => readonly import("@pe/host-contracts/agent").WorkPath[];
  };
}

type Phase = "plan" | "rehearse" | "apply";
const ductsRoute = ductSystems.tool.work.route,
  fansRoute = fansTool.work.route;

const rulesDoor: DuctAction = {
  ruled: false,
  snapshot: (_intent, read) => read({ kind: "roster" }),
  derive: ({ design, snapshot, appliedAt }) =>
    Effect.sync(() => ({
      ...rulesRequest(design, snapshot, appliedAt ?? ""),
      dependencies: ductWriteEvidence(snapshot),
    })),
  entry: {
    key: "ducts.apply",
    native: "ducts.apply.plan",
    refusePlan: (value) =>
      nativeResponseSchema("ducts.apply.plan")
        .parse(value)
        .writes.some((w) => w.outcome === "refused")
        ? "refused"
        : null,
    retires: (_input, value, _subjects, cells) => {
      const { previewOnly, writes } = nativeResponseSchema("ducts.apply").parse(value);
      return !previewOnly &&
        writes.some(
          (w) => w.kind === "store" && (w.outcome === "written" || w.outcome === "unchanged"),
        )
        ? cells
        : [];
    },
  },
};
export function ductActionBody(
  action: DuctAction,
  owner: typeof fansTool | typeof ductSystems.tool,
) {
  return (
    key:
      | "sheet.plan"
      | "sheet.apply"
      | `ducts.${"plan" | "apply" | "rehearse"}-${"heal" | "assign-fan"}`,
    mode: Phase | "seal",
  ): CommandBody<DuctActionDependencies> =>
    (deps) => {
      const isApply = mode === "apply";
      const invalidate = invalidateDucts(deps);
      const entry = ductCommands[key];
      if (!("writeBoundary" in entry)) {
        const { rehearsalPlan } = action.entry;
        if (!rehearsalPlan) throw Error(`No plan declared for ${key}`);
        const plan = ductActionBody(action, owner)(rehearsalPlan, "seal")(deps);
        return defineCommand(
          { key, input: entry.input as z.ZodType<unknown> },
          {
            bind: plan.bind,
            run: ({ opening, p }, step) =>
              Effect.gen(function* () {
                const result = yield* stepResult(
                  yield* step.native({
                    key: action.entry.native,
                    body: p.request,
                    sessionId: opening.sessionId,
                    target: opening.act,
                  }),
                );
                return { result: { value: result, derivedRequest: p.request } };
              }),
          },
        );
      }
      return productWorkWrite(
        { key, ...entry },
        { ...owner.work, schema: owner.work.schema as z.ZodType<unknown> },
        deps.documentMark,
        Effect.fn("Ducts.prepare")(function* (ctx) {
          const supplied = ctx.readWorks;
          const primary = ctx.work;
          const select = Effect.fn("Ducts.siblingWork")(function* (route: string) {
            if (route === primary.key.route) return primary;
            const key = siblingWork(primary.key, route);
            const requested = supplied?.[route];
            if (requested) {
              if (workKey(requested.key) !== workKey(key))
                return yield* productRefusal(
                  `Expected ${route} Work for the selected document.`,
                  "work.target",
                );
              return requested;
            }
            const { revision } = yield* (yield* WorkRead).get(key);
            return { key, revision };
          });
          const ductsHandle = yield* select(ductsRoute);
          const fansHandle = yield* select(fansRoute);
          const doc = yield* readProductWork(ductSystems.tool.work.schema, ductsHandle);
          const fans = yield* readProductWork(fansTool.work.schema, fansHandle);
          let { projectHome } = ctx.openDoc;
          if (action.ruled && !ctx.openDoc.projectBinding) {
            yield* (yield* RevitRead)
              .native("project.home.get", { via: null, request: {}, target: ctx.target })
              .pipe(Effect.ignore);
            ({ projectHome } = (yield* resolveOpenDocument(ctx.target)).openDoc);
          }
          const journal = action.ruled ? yield* (yield* HomeRead).decisions(ctx.act.key) : null;
          const recorded = recordedRooms(journal);
          const rulings = journal?.decisions.filter(
            ({ key }) =>
              decidedRuling(key) ||
              isRoomTerminals(key) ||
              (key.product === "rooms" &&
                key.cell === "supply-cfm" &&
                recorded.some((row) => row.key.subject === key.subject)),
          );
          if (isApply && rulings?.some((row) => row.waiting))
            return yield* productRefusal(
              "Review Pea’s proposed decisions before writing.",
              "work.suggestions-waiting",
            );
          const decisions = journal && rulings ? { ...journal, decisions: rulings } : null;
          const rooms = recorded.length
            ? roomRows(
                decisions,
                deps.readings
                  ? yield* deps.readings.consume(ROOMS_CFM, ctx.act.key)
                  : { ok: false, reason: "Rooms is not running on this computer" },
              )
            : [];
          const base = ductsDesign(doc, fans);
          const designFor = (s: Pick<DuctSnapshot, "nodes" | "segments">) =>
            withRecorded(base, decisions ? countedJoins(s, decisions) : null, rooms);
          const plan = ctx.preview;
          const result =
            plan?.state === "succeeded" && isRecord(plan.result) ? plan.result : undefined;
          const reviewed = result && isRecord(result.value) ? result.value : undefined;
          const replacement =
            isApply && reviewed
              ? yield* productDecode(
                  ownerBlobReplacementSchema,
                  reviewed.replacement,
                  "preview.stale",
                )
              : undefined;
          const derived =
            result && isRecord(result.derivedRequest) ? result.derivedRequest : undefined;
          const store = derived && isRecord(derived.store) ? derived.store : undefined;
          const appliedAt = plan
            ? typeof store?.appliedAt === "string"
              ? store.appliedAt
              : undefined
            : new Date(yield* Clock.currentTimeMillis).toISOString();
          const ductsScope = doc.writeIntent.edit?.value;
          const intent = {
            ...ductsScope,
            groups: ductsScope?.groups?.map((code) => String(subjectOf(code).key)),
            walk: fans.writeIntent.edit?.value?.walk,
          };
          const { settings, firm: reading, catalogs } = yield* ductLayers(ctx.act.key);
          const firm = firmLayer(reading, settings);
          const criteria = resolveCriteria(workLayer(base), firm);
          const native = yield* RevitRead;
          const freshWalk = (request: WalkRequest) =>
            acquireFreshDuctWalk(ctx.target, request).pipe(
              Effect.provideService(RevitRead, native),
            );
          const readNative: ReadNative = (key, input) =>
            native
              .native(key, {
                target: ctx.target,
                request: nativeRequestSchema(key).parse(input),
                via: null,
              })
              .pipe(Effect.map((answer) => nativeResponseSchema(key).parse(answer.body)));
          const measuredReads: DuctSnapshot[] = [];
          const measured = <S extends DuctSnapshot>(snapshot: S): S => {
            measuredReads.push(snapshot);
            return snapshot;
          };
          const { flow } = yield* acquireSnapshotInputs(settings, (slots) =>
            freshWalk({ slots, selector: { kind: "roster" } }).pipe(
              Effect.map((answer) => measured(answer.body)),
            ),
          );
          const read: ReadSnapshot = (selector) => {
            const scopedSelector = (
              selector.kind === "from"
                ? {
                    ...selector,
                    candidateBoxIn: criteria.healBoxIn.value,
                  }
                : selector
            ) as WalkRequest["selector"];
            return freshWalk({
              selector: scopedSelector,
              slots: flow.slots,
            }).pipe(Effect.map((answer) => measured(answer.body)));
          };
          const snapshot = yield* action.snapshot(intent, read);
          const p = yield* action.derive({
            flow,
            intent,
            read,
            readNative,
            snapshot,
            decisions,
            design: designFor(snapshot),
            designFor,
            doc,
            fans,
            firm,
            catalogs,
            appliedAt,
          });
          const { openDoc } = yield* resolveOpenDocument(ctx.target);
          if ((openDoc.projectHome ?? null) !== (projectHome ?? null))
            return yield* productRefusal(
              "The project home changed during preparation. Plan again.",
              "document.stale",
            );
          const expect = yield* productTry("ducts.expect", () => ductWriteExpect(measuredReads));
          const request = z.record(z.string(), z.unknown()).parse({ ...p.input, expect });
          const cells = (p.cells ?? []).map(([field, subject]): [string, string] => [
            field,
            subject,
          ]);
          const paths = action.entry.intentPath ? [action.entry.intentPath] : cells;
          const edits = new Map(
            paths.map((path) => [
              JSON.stringify(path),
              owner.work.editable.some((pattern) => pattern[0] === path[0])
                ? ctx.bindEdit(path)
                : undefined,
            ]),
          );
          return {
            ...p,
            note: rulingsNote(decisions),
            request,
            evidence: p.dependencies,
            replacement,
            cells,
            edits,
            consumes: [
              primary.key.route === ductsRoute
                ? consumedWork(fansHandle, fans, [], fansTool.work.editable)
                : consumedWork(ductsHandle, doc, [], ductSystems.tool.work.editable),
            ],
          };
        }),
        mode === "seal"
          ? undefined
          : (p, opening, step) =>
              Effect.gen(function* () {
                if (p.nothingToWrite) {
                  if (isApply)
                    return yield* productRefusal(
                      "Nothing to write: no staged changes in the selected scope",
                    );
                  return {
                    value: {
                      previewOnly: true,
                      writes: [],
                      counts: { planned: 0, written: 0, refused: 0, unchanged: 0 },
                    },
                  };
                }
                const input = p.replacement
                  ? { ...p.request, replacement: p.replacement }
                  : p.request;
                const answer = yield* step.native({
                  key: isApply ? action.entry.key : action.entry.native,
                  body: input,
                  sessionId: opening.sessionId,
                  target: opening.act,
                });
                const value = yield* stepResult(answer);
                if (isApply) {
                  yield* invalidate(opening);
                  const confirmed = action.entry.retires(
                    p.request,
                    value,
                    p.subjects ?? {},
                    p.cells,
                  );
                  yield* step.retire(
                    confirmed.flatMap((path) => p.edits.get(JSON.stringify(path)) ?? []),
                    { kind: "op-attempt", stepId: answer.stepId },
                  );
                } else if (action.entry.refusePlan?.(value)) {
                  return {
                    value,
                    planRefusalCode: "ducts.plan-refused",
                    planRefusal: (value as DuctsApply.Res.Response).writes
                      .filter((w) => w.outcome === "refused")
                      .map(
                        (w) =>
                          `${p.labels?.[String(w.id)] ?? "Requested write"}: ${w.reason}. ${/neither|missing|no .*parameter/i.test(w.reason ?? "") ? "Add the missing parameter to the family or map the value to an existing writable parameter." : "Resolve this refusal and Plan again."}`,
                      )
                      .join("; "),
                  };
                }
                return { value, ...(p.claim && { claim: p.claim }) };
              }),
      );
    };
}

export const invalidateDucts =
  ({ cache }: DuctActionDependencies) =>
  (opening: Effect.Success<ReturnType<typeof openProductDocument>>) =>
    cache?.invalidateScope(opening.act.key, HEAVY_READ_KINDS.ductsRetained) ?? Effect.void;

export const ductsRefresh: CommandBody<DuctActionDependencies> = (deps) =>
  defineCommand(
    { key: "ducts.refresh", input: ductSystems.tool.commands["ducts.refresh"].input },
    {
      bind: (_, ctx) =>
        openProductDocument(ctx.target).pipe(
          Effect.map((opening) => ({
            prepared: opening,
            target: opening.target,
            footprint: [],
            claims: [],
            consumes: [],
          })),
        ),
      run: (opening) =>
        invalidateDucts(deps)(opening).pipe(
          Effect.as({ result: { target: opening.act.key, refreshed: true } }),
        ),
    },
  );
export const ductsRules = ductActionBody(rulesDoor, ductSystems.tool);
