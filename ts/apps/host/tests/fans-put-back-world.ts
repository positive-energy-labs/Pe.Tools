import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { calc } from "@pe/ducts/product/fans";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import type {
  DuctsApply,
  DuctsPutBack,
  RevitDetailParameterValues,
} from "@pe/host-contracts/generated";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import type { WrittenFanValue } from "@pe/ducts/contract/fans/put-back";
import { expect } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { writer, type Command } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import { settle } from "./effect-test.ts";
import {
  bindWork,
  cellEditVersion,
  executionTargetSchema,
  subjectCode,
  uniqueIdSchema,
  workTimeline,
  type CellWrite,
  type Place,
} from "@pe/host-contracts/agent";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { storeOf } from "../../../products/ducts/domain/src/snapshot.fixture.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { writeState, wrote } from "./write-record.ts";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  jsonReply,
  rawHttp,
  SESSION_ID,
  type ExchangeFn,
} from "./action-host.ts";

type Target = DuctsPutBack.Req.Request["values"][number]["wrote"];
type Write = DuctsApply.Res.Response["writes"][number];

const [unit, branch, terminal, back] = [
  snapshot.nodes[0]!,
  snapshot.nodes[1]!,
  snapshot.nodes[2]!,
  snapshot.nodes[3]!,
];
export const FAN = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(unit.uniqueId) });
export const TERMINAL = subjectCode({
  keyKind: "UniqueId",
  key: uniqueIdSchema.parse(terminal.uniqueId),
});
export const FAN_SCOPE = { walk: { unitId: unit.id, portIndex: 0 } };
const FOLDER = "Projects/clinic";
const FLOW = "Observed flow";
const ESP = "PE_M_Fan_ExternalStaticPressure";

const port = (elementId: number) => ({
  ...unit.connectors[0]!,
  peer: { kind: "element" as const, target: { elementId, connector: 0 } },
  shape: "rectangular" as const,
  widthIn: 12,
  heightIn: 4,
  flowCfm: 100,
});
export const fanWalk = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  slots: { ...snapshot.slots, requiredEsp: ESP, fanFlow: FLOW },
  parameterCohorts: [
    {
      parameter: ESP,
      owner: { kind: "type" as const, id: 77 },
      members: [{ elementId: unit.id, uniqueId: unit.uniqueId }],
      basis: snapshot.document.readAt,
      complete: true,
    },
  ],
  nodes: [
    {
      ...unit,
      family: "Fan Coil",
      connectors: [
        port(terminal.id),
        { ...port(back.id), index: 1, direction: "in" as const, classification: "Return Air" },
      ],
    },
    {
      ...back,
      connectors: [
        {
          ...port(unit.id),
          classification: "Return Air",
          peer: { kind: "element" as const, target: { elementId: unit.id, connector: 1 } },
        },
      ],
    },
    { ...terminal, connectors: [{ ...port(unit.id), direction: "in" as const }] },
  ],
  segments: [],
  walk: {
    startId: unit.id,
    hops: 1,
    elementsReached: 3,
    openEnds: 0,
    candidates: [],
    truncated: false,
    elapsedMs: 1,
    uncoveredPeers: [],
  },
};

export interface FanModel {
  readonly target?: "missing" | "wrong-kind" | "read-only" | "shared-type" | "unset";
  readonly terminals?: readonly number[];
  readonly walk?: object;
}
function walkOf({ target, terminals }: FanModel) {
  const branched = terminals && {
    nodes: [
      ...fanWalk.nodes.flatMap((node): unknown[] =>
        node.id === unit.id
          ? [{ ...node, connectors: [port(branch.id), node.connectors[1]!] }]
          : node.id === terminal.id
            ? terminals.map((id, index) => ({
                ...node,
                id,
                uniqueId: `${node.uniqueId}-${id}`,
                facts: [],
                terminalDrop: { writable: true, catalogDropInWg: -1 },
                connectors: [
                  {
                    ...node.connectors[0]!,
                    flowCfm: index === 0 ? null : 50,
                    peer: {
                      kind: "element" as const,
                      target: { elementId: branch.id, connector: index + 1 },
                    },
                  },
                ],
              }))
            : [node],
      ),
      {
        ...branch,
        connectors: [
          { ...port(unit.id), direction: "in" as const },
          ...terminals.map((id, index) => ({ ...port(id), index: index + 1 })),
        ],
      },
    ],
  };
  return {
    ...fanWalk,
    ...branched,
    ...(terminals && {
      systems: fanWalk.systems.map((system) => ({
        ...system,
        baseEquipmentId: unit.id,
        baseEquipmentConnector: 0,
      })),
      store: storeOf({
        terminals: Object.fromEntries(
          terminals.map((id) => [
            `${terminal.uniqueId}-${id}`,
            { inWg: 0.05, appliedAt: "2026-12-01T09:00:00Z" },
          ]),
        ),
      }),
    }),
    ...(target && { requiredEspTargets: [{ elementId: unit.id, state: target }] }),
  };
}

const modelWriteOps = new Set<string>(
  hostOpCatalog.filter((entry) => entry.effect === "ModelWrite").map((entry) => entry.key),
);

export function fanWorld(
  set: string | null = null,
  model: FanModel = {},
  native: Readonly<Record<string, (body: any) => unknown>> = {},
) {
  let revision = 1;
  const walk = (model.walk ?? walkOf(model)) as ReturnType<typeof walkOf>;
  const units = { equipment: "in-wg", "equipment-flow": "CFM" } as const;
  type Kind = keyof typeof units;
  const live: Record<Kind, number | null> = { equipment: 0.1, "equipment-flow": 80 };
  let flowAtPutBack: number | null | undefined;
  const held = {
    get equipment() {
      return live.equipment;
    },
    get "equipment-flow"() {
      return live["equipment-flow"];
    },
    set "equipment-flow"(value: number | null) {
      if (flowAtPutBack === undefined) live["equipment-flow"] = value;
      else flowAtPutBack = value;
    },
  };
  const read = (kind: Kind): Target => ({
    elementId: kind === "equipment" ? 77 : unit.id,
    uniqueId: kind === "equipment" ? "fixture-type-77" : unit.uniqueId,
    parameterId: kind === "equipment" ? 901 : 902,
    parameterName: kind === "equipment" ? ESP : FLOW,
    storageType: "Double",
    isReadOnly: false,
    hasValue: live[kind] !== null,
    rawValue: live[kind] === null ? null : String(live[kind]),
    elementLabel: "FC-1",
    scope: kind === "equipment" ? "type" : "instance",
    displayValue: live[kind] === null ? "unset" : `${live[kind]} ${units[kind]}`,
  });
  const apply = (request: DuctsApply.Req.Request, preview: boolean): DuctsApply.Res.Response => {
    const asked: [Kind, number][] = [
      ...(request.equipment ?? []).map((w): [Kind, number] => ["equipment", w.externalStaticInWg]),
      ...(request.equipmentFlows ?? []).map((w): [Kind, number] => ["equipment-flow", w.cfm]),
    ];
    const writes = asked.map(([kind, value]): Write => {
      const was = read(kind);
      if (!preview) {
        live[kind] = value;
        if (kind === "equipment-flow") flowAtPutBack = value;
      }
      const after = `${value} ${units[kind]}`;
      return {
        id: unit.id,
        kind,
        outcome: preview ? "planned" : "written",
        before: was.displayValue,
        after,
        uniqueId: unit.uniqueId,
        elementLabel: "FC-1",
        parameter: was.parameterName,
        scope: was.scope,
        changes: [
          {
            parameter: was.parameterName!,
            before: was.displayValue,
            after,
            was,
            ...(preview ? {} : { wrote: read(kind) }),
          },
        ],
      };
    });
    writes.push({
      id: terminal.id,
      kind: "terminal",
      outcome: preview ? "planned" : "written",
      before: "0.02 in-wg",
      after: "0.03 in-wg",
      uniqueId: terminal.uniqueId,
      elementLabel: "SD-1",
      parameter: "Pressure Drop",
      scope: "instance",
    });
    const count = writes.length;
    return {
      previewOnly: preview,
      writes,
      counts: {
        planned: preview ? count : 0,
        written: preview ? 0 : count,
        refused: 0,
        unchanged: 0,
      },
      storeRevision: 1,
      ...(!preview && { warnings: ["Elements have duplicate 'Mark' values. (element 100, 4)"] }),
    };
  };
  const detail = ({
    edits,
  }: RevitDetailParameterValues.Req.Request): RevitDetailParameterValues.Res.Response => {
    const targets = [read("equipment"), read("equipment-flow")];
    const results = edits.map(({ uniqueId, parameterId }, index) => {
      const current = targets.find((t) => t.uniqueId === uniqueId && t.parameterId === parameterId);
      return current ? { index, ok: true, current } : { index, ok: false, error: "Owner deleted" };
    });
    return {
      applied: 0,
      dryRun: true,
      documentKey: DOC_KEY,
      results,
      types: results.some((r) => r.current?.scope === "type")
        ? [
            {
              uniqueId: targets[0]!.uniqueId,
              name: "Fan Coil",
              affectedCount: 1,
              placedUniqueIds: [unit.uniqueId],
            },
          ]
        : [],
    };
  };
  const putBack = ({ values }: DuctsPutBack.Req.Request): DuctsPutBack.Res.Response => ({
    values: values.map(({ kind, was, wrote }) => {
      if (kind === "equipment-flow" && flowAtPutBack !== undefined) {
        live[kind] = flowAtPutBack;
        flowAtPutBack = undefined;
      }
      const current = read(kind as Kind);
      if (current.rawValue !== wrote.rawValue)
        return { putBack: false, reason: "Expected target evidence is stale", current };
      live[kind as Kind] = Number(was.rawValue);
      return { putBack: true, current: read(kind as Kind) };
    }),
  });
  const exchange: ExchangeFn = (_session, sent) => {
    const { requestId = randomUUID(), key, body, target } = JSON.parse(sent.body || "{}");
    const answers: Record<string, () => unknown> = {
      "host.ops.catalog": () => ({
        hostContractVersion: HOST_CONTRACT_VERSION,
        keys: Object.keys(answers),
      }),
      "project.home.get": () => ({
        ...(set ? { ...revitAnswers.bound, path: FOLDER, set } : revitAnswers.unbound),
        username: "",
      }),
      "ducts.snapshot.roster": () => ({ ...walk, segments: [], walk: null }),
      "ducts.snapshot.walk": () => ({ ...walk, slots: { ...walk.slots, ...body.slots } }),
      "ducts.tables": () => ({ folder: "/ashrae", tables: {}, missing: [], unsupported: {} }),
      "ducts.apply.plan": () => apply(body, true),
      "ducts.apply": () => apply(body, false),
      "revit.detail.parameter-values": () => detail(body),
      "ducts.put-back": () => putBack(body),
      ...Object.fromEntries(Object.entries(native).map(([key, run]) => [key, () => run(body)])),
    };
    const answer = answers[key];
    if (!answer)
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    const writes = modelWriteOps.has(key);
    const result = answer();
    const before = writes
      ? Math.max(revision, typeof target?.changeRevision === "number" ? target.changeRevision : 1)
      : revision;
    if (writes) revision = before + 1;
    return jsonReply({
      requestId,
      key,
      verdict: "ok",
      ranOn: target,
      ...(writes && {
        touched: wrote(
          ["Edit"],
          { modified: [1] },
          { before: writeState(before), after: writeState(revision) },
        ),
      }),
      result,
    });
  };
  return {
    held,
    live,
    exchange,
  };
}

const target = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };

export async function bootFans(
  world: ReturnType<typeof fanWorld>,
  webRoot?: string,
  isolatedRoot?: string,
) {
  const host = await bootHost({
    exchange: world.exchange,
    isolatedRoot,
    asksProjectHome: true,
    ...(webRoot && { webRoot }),
  });
  const context = mintContext({ kind: "human", via: "local" });
  const run = { thread: "fans-pea", turn: "fans-pea-1" };
  await settle(host.runs.open(run, [], false));
  const pea = mintContext({ kind: "pea", context: "fans-pea", thread: run.thread, run, root: run });
  const headersOf = (by: typeof context) => ({
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(by),
  });
  const headers = headersOf(context);
  const post = (path: string, body: unknown, by = context) =>
    rawHttp(host.baseUrl + path, {
      method: "POST",
      headers: headersOf(by),
      body: JSON.stringify(body),
    });
  const act = async (key: string, input: object = {}, by = context, id = randomUUID()) => {
    const sent = await post("/actions", { id, key, target, input }, by);
    if (sent.status !== 202 && sent.status !== 200)
      return {
        id,
        state: "refused",
        error: sent.text,
        result: null,
        suggestionsWaiting: undefined as number | undefined,
      };
    const receipt = await settle(host.journal.wait(id));
    return {
      id,
      state: receipt.state,
      error: "error" in receipt ? receipt.error : "",
      result: ("result" in receipt ? receipt.result : null) as any,
      suggestionsWaiting: receipt.suggestionsWaiting,
    };
  };
  const route = `/pe/route-state/fans`;
  const at = `?target=${encodeURIComponent(DOC_KEY)}`;
  const view = async (product = "fans") =>
    JSON.parse((await rawHttp(`${host.baseUrl}/pe/route-state/${product}${at}`, { headers })).text);
  const work = async () => ({
    work: { key: bindWork("fans", DOC_KEY), revision: (await view()).revision as number },
  });
  const send = async (label: string, patches: unknown, product: string, by = context, extra = {}) =>
    post(
      `/pe/route-state/${product}/apply${at}`,
      {
        expectedRevision: (await view(product)).revision,
        press: randomUUID(),
        label,
        patches,
        ...extra,
      },
      by,
    );
  const stage = async (label: string, patches: unknown, product = "fans") => {
    const staged = await send(label, patches, product);
    expect(staged.status, staged.text).toBe(200);
  };
  const stageFlow = (cfm: number) =>
    stage("Stage a fan flow", [
      { path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } },
      { path: ["equipmentFlows", FAN, "edit"], value: { value: cfm } },
    ]);
  const key = bindWork("fans", DOC_KEY);
  const asked = { person: context, pea };
  type By = keyof typeof asked;
  async function edit(by: By, edits: CellWrite[], label: string, product = "fans", extra = {}) {
    const key = bindWork(product, DOC_KEY);
    const { revision, doc } = await view(product);
    const answer = await post(
      "/pe/cells/edit",
      {
        product,
        ...extra,
        edits: edits.map((e) => {
          if (!("review" in e) || e.expectedVersion || e.target.at !== "cell") return e;
          const { cell, subject } = e.target;
          const held = subject ? doc[cell][subject] : doc[cell];
          return { ...e, expectedVersion: cellEditVersion(held.suggestion) };
        }),
        seen: [{ key, revision }],
        meta: { surface: { kind: "route", id: product }, gestureId: randomUUID() },
        label,
      },
      asked[by],
    );
    return JSON.parse(answer.text);
  }
  const timeline = async (by: By) =>
    JSON.parse(
      (await post("/pe/reads/value", { read: workTimeline.key, args: { works: [key] } }, asked[by]))
        .text,
    ).value;
  const undo = async (by: By, expected: unknown) =>
    JSON.parse(
      (
        await post(
          `${route}/history${at}`,
          { works: [key], direction: "undo", expected },
          asked[by],
        )
      ).text,
    );
  return {
    doc: async (product?: string) => (await view(product)).doc,
    work: view,
    places: async (): Promise<readonly Place[]> =>
      JSON.parse((await rawHttp(`${host.baseUrl}/pe/places`, { headers })).text).places,
    stage,
    root: host.isolatedRoot,
    workInput: work,
    documentChanged: host.emitDocumentChanged,
    reopenDocument: host.reopenDocument,
    dbPath: host.dbPath,
    receipts: async (key: string) =>
      (await settle(host.journal.read({ document: DOC_KEY }))).filter((r) => r.key === key),
    peaActs: (key: string, input: object) => act(key, input, pea),
    peaStages: (label: string, patches: unknown, product: string, extra = {}) =>
      send(label, patches, product, pea, extra),
    edit,
    timeline,
    undo,
    capture: async () =>
      JSON.parse((await post("/pe/history", { kind: "captured", document: DOC_KEY })).text),
    stageFlow,
    journal: host.journal,
    workHandle: work,
    async run<I, P>(command: Command<I, P>, input: I) {
      const by = await settle(
        writer({
          requestId: randomUUID(),
          caller: { kind: "human", via: "local" },
          readOnly: false,
        }).pipe(Effect.provideContext(host.services)),
      );
      return settle(
        host.journal
          .execute(command, input, by, { target: executionTargetSchema.parse(target), wait: true })
          .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provideContext(host.services)),
      );
    },
    project: join(host.isolatedRoot, "shared-drive", FOLDER),
    firm: join(host.isolatedRoot, "shared-drive", "Software", "Pe.Tools"),
    read: async (read: string, args: object, by: By = "pea") =>
      (await post("/pe/reads/value", { read, args }, asked[by])).text,
    calc: async () => {
      const args = { target: DOC_KEY, fan: [`${FAN}#port:0`] };
      const answer = await post("/pe/reads/value", { read: calc.key, args });
      expect(answer.status, answer.text).toBe(200);
      return JSON.parse(answer.text).value;
    },
    plan: async () => act("sheet.plan", await work()),
    baseUrl: host.baseUrl,
    stateDir: host.stateDir,
    act,
    replay: (id: ReturnType<typeof randomUUID>, key: string, input: object) =>
      act(key, input, context, id),
    async putBack(rows: readonly WrittenFanValue[], between?: () => Promise<void>) {
      await stage("Put back", [
        { path: ["putBack", "edit"], value: { value: { values: rows.map(named) } } },
      ]);
      const plan = await act("fans.plan-put-back", await work());
      await between?.();
      return plan.state === "succeeded"
        ? act("fans.put-back", { ...(await work()), previewRef: plan.id })
        : plan;
    },
    written: async () => (await act("fans.written")).result.values as WrittenFanValue[],
    async write(cfm: number) {
      await stageFlow(cfm);
      const plan = await act("sheet.plan", await work());
      expect(plan, plan.error).toMatchObject({ state: "succeeded" });
      const applied = await act("sheet.apply", { ...(await work()), previewRef: plan.id });
      expect(applied, applied.error).toMatchObject({ state: "succeeded" });
      expect(applied.result.value.warnings).toEqual([
        "Elements have duplicate 'Mark' values. (element 100, 4)",
      ]);
      return applied.id;
    },
    close: async () => {
      retireContext(context);
      retireContext(pea);
      await host.close();
    },
  };
}
const named = ({ receipt, value: { wrote } }: WrittenFanValue) => ({
  receipt,
  uniqueId: wrote.uniqueId,
  parameterId: wrote.parameterId,
});
