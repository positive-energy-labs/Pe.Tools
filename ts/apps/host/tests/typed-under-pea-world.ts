import {
  bindFile,
  cellEditVersion,
  bindWork,
  familyCellKey,
  subjectCode,
  uniqueIdSchema,
  workQuery,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { Effect } from "effect";
import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { wrote } from "./write-record.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished } from "vite-plus/test";
import { mkdtempSync as isolatedDir } from "../../../tests/isolated-home/storage.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_FENCE, DOC_KEY, jsonReply, rawHttp, SESSION_ID } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { familiesHost, readFamilies, SUPPLY, TYPE } from "./families-model.ts";
import { FAN, FAN_SCOPE, fanWorld } from "./fans-put-back-world.ts";
import { bootRooms } from "./rooms-house-world.ts";

type Host = Pick<
  Awaited<ReturnType<typeof bootHost>>,
  "baseUrl" | "serviceName" | "journal" | "runs"
>;
type Edit = {
  value?: unknown;
  by?: string;
  acceptedBy?: string;
  asked?: true;
};
type Cell = {
  edit: Edit | null;
  suggestion: Edit | null;
};
type Writes = { readonly plan?: string; readonly write: string };
export type Said = {
  readonly id?: string;
  readonly state: string;
  readonly error: string;
  readonly code?: string;
  readonly result?: any;
  readonly suggestionsWaiting?: number;
  readonly cells?: readonly { work: WorkKey; path: string[] }[];
};

const document = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID } as const;

export async function peopleOn(host: Host, key: WorkKey, target: object = document) {
  const run = { thread: "typed-pea", turn: "typed-pea-1" };
  await settle(host.runs.open(run, [], false));
  const person = mintContext({ kind: "human", via: "local" });
  const pea = mintContext({ kind: "pea", context: "typed", thread: run.thread, run, root: run });
  onTestFinished(() => (retireContext(person), retireContext(pea)));
  const as = { person: [person], pea: [pea], "a page Pea opened": [pea, "helper"] } as const;
  type By = keyof typeof as;
  const send = (by: By, path: string, body?: unknown) =>
    rawHttp(host.baseUrl + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(as[by][0]),
        ...(as[by][1] && { "x-pe-page": as[by][1] }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const at = `/pe/route-state/${key.route}`;
  const query = `?${new URLSearchParams(workQuery(key))}`;
  const view = async () => JSON.parse((await send("person", at + query)).text);
  const patch = async (by: By, patches: { path: string[]; value?: unknown }[]) => {
    const { revision: expectedRevision } = await view();
    const said = await send(by, `${at}/apply${query}`, {
      expectedRevision,
      press: randomUUID(),
      label: `${by} edits`,
      patches,
    });
    expect(said.status, said.text).toBe(200);
  };
  const act = async (by: By, command: string, input: object = {}): Promise<Said> => {
    const id = randomUUID();
    const work = { key, revision: (await view()).revision };
    const sent = await send(by, "/actions", {
      id,
      key: command,
      target,
      input: { work, ...input },
    });
    if (sent.status >= 300) {
      const { error, refusal } = JSON.parse(sent.text);
      const details = refusal ?? error?.details?.refusal;
      return {
        state: "refused",
        code: details?.code,
        error: details?.reason ?? sent.text,
        ...(details?.cells && { cells: details.cells }),
      };
    }
    const row = await settle(host.journal.wait(id));
    return {
      id,
      state: row.state,
      error: "error" in row ? (row.error ?? "") : "",
      result: "result" in row ? row.result : null,
      ...(row.suggestionsWaiting ? { suggestionsWaiting: row.suggestionsWaiting } : {}),
    };
  };
  return {
    patch,
    act,
    set: (by: By, path: readonly string[], value: unknown) =>
      patch(by, [{ path: [...path, "edit"], value: { value } }]),
    cell: async (path: readonly string[]): Promise<Cell> => {
      const slot = path.reduce((node, part) => node?.[part], (await view()).doc);
      return { edit: slot?.edit ?? null, suggestion: slot?.suggestion ?? null };
    },
    review: async (by: By, path: readonly string[], review: "accept" | "reject") => {
      const { revision, doc } = await view();
      const [cell, subject] = path;
      const answer = await send(by, "/pe/cells/edit", {
        product: key.route,
        edits: [
          {
            target: {
              at: "cell",
              product: key.route,
              cell: subject === "" ? cell + "." : cell,
              ...(subject && { subject }),
            },
            review,
            expectedVersion: cellEditVersion(
              path.reduce((node, part) => node[part], doc).suggestion,
            ),
          },
        ],
        seen: [{ key, revision }],
        meta: { surface: { kind: "route", id: key.route }, gestureId: randomUUID() },
        label: review,
      });
      expect(JSON.parse(answer.text), answer.text).toMatchObject({ ok: true });
    },
  };
}
export type People = Awaited<ReturnType<typeof peopleOn>>;

export interface Opened {
  readonly baseUrl: string;
  readonly people: People;
  readonly writes: Writes;
  readonly sent: () => unknown;
}
export interface PageCase {
  readonly page: string;
  readonly path: readonly string[];
  readonly mine: unknown;
  readonly peas: unknown;
  readonly says: string;
  readonly sends: (value: unknown) => unknown;
  readonly nothing: unknown;
  readonly stays?: true;
  readonly open: (webRoot?: string) => Promise<Opened>;
}

const sheet = { plan: "sheet.plan", write: "sheet.apply" };

async function bootFanModel(webRoot?: string) {
  const world = fanWorld();
  const rules: unknown[] = [];
  const during: { asked?: (key: string) => Promise<void> } = {};
  const host = await bootHost({
    asksProjectHome: true,
    ...(webRoot && { webRoot }),
    exchange: (session, request) => {
      const { requestId, key, body, target } = JSON.parse(request.body || "{}");
      if (during.asked)
        return Effect.promise(() => during.asked!(key)).pipe(
          Effect.map(() => world.exchange(session, request) as ReturnType<typeof jsonReply>),
        );
      const applied = body?.store?.rules;
      if (!key?.startsWith("ducts.apply") || !applied || !Object.keys(applied).length)
        return world.exchange(session, request);
      const preview = key === "ducts.apply.plan";
      if (!preview) rules.push(applied);
      const counts = { planned: 0, written: 0, refused: 0, unchanged: 0 };
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        ...(!preview && {
          touched: { kind: "wrote", created: [], modified: [0], deleted: [] },
        }),
        result: {
          previewOnly: preview,
          writes: [{ kind: "store", id: 0, outcome: preview ? "planned" : "written" }],
          counts: { ...counts, [preview ? "planned" : "written"]: 1 },
          storeRevision: 1,
        },
      });
    },
  });
  onTestFinished(() => host.close());
  return { host, world, rules, during };
}

export async function openFans(webRoot?: string): Promise<
  Opened & {
    people: People;
    held: { flow: number };
    during: { asked?: (key: string) => Promise<void> };
  }
> {
  const { host, world, during } = await bootFanModel(webRoot);
  const people = await peopleOn(host, bindWork("fans", DOC_KEY));
  await people.set("person", ["writeIntent"], FAN_SCOPE);
  const held = {
    get flow() {
      return world.held["equipment-flow"]!;
    },
  };
  return { baseUrl: host.baseUrl, people, writes: sheet, sent: () => held.flow, held, during };
}

const VIEW = "plan-1";
const IDS = {
  Kitchen: "11111111-1111-4111-8111-111111111111-00000001",
  Hall: "22222222-2222-4222-8222-222222222222-00000002",
};
const regionOf = (id: string) =>
  subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(id) });
export const KITCHEN = regionOf(IDS.Kitchen);
const HALL = regionOf(IDS.Hall);
export async function openRooms(webRoot?: string, command?: "rooms.partition" | "rooms.merge") {
  const sent: any[] = [];
  const take = (body: unknown) => (sent.push(body), { created: [], regions: [], cells: [] });
  const host = await bootRooms({
    ...(webRoot && { webRoot }),
    plans: [
      { view: VIEW, level: "Level 1", name: "Level 1", rooms: ["Kitchen", "Hall"], ids: IDS },
    ],
    native: {
      "takeoffs.record-replacements": () => ({ regions: null, registry: null }),
      "rooms.roster": () => ({ levels: [], trackedRegionIds: Object.values(IDS) }),
      "rooms.write": (body: { regions: { uniqueId: string }[] }) => {
        sent.push(body);
        return {
          cells: body.regions.flatMap(({ uniqueId, ...fields }) =>
            Object.entries(fields).map(([field, value]) => ({ uniqueId, field, value })),
          ),
        };
      },
      "rooms.partition": take,
      "rooms.merge": take,
    },
  });
  onTestFinished(() => host.close());
  return {
    baseUrl: host.baseUrl,
    people: await peopleOn(host, bindWork("rooms", DOC_KEY)),
    writes: command ? { plan: `${command}.preview`, write: command } : sheet,
    sent: () =>
      command
        ? sent.map(({ name, rejected }) => name ?? rejected?.length ?? 0)
        : sent.flatMap(({ regions }) => regions.map(({ name }: { name: string }) => name)),
    pea: host.pea,
    work: () => host.work("rooms"),
  };
}

async function openFanAssignment(webRoot?: string): Promise<Opened> {
  const sent: number[] = [];
  const network = {
    ...snapshot,
    reach: { complete: true, uncoveredPeers: [] },
    groups: snapshot.groups.map((group) => ({ ...group, systemNames: ["SA", "SB"] })),
    systems: [900, 901].map((id, index) => ({
      ...snapshot.systems[0]!,
      id,
      name: ["SA", "SB"][index]!,
      isWellConnected: true,
    })),
  };
  const host = await bootHost({
    asksProjectHome: true,
    ...(webRoot && { webRoot }),
    exchange: (_session, request) => {
      const { requestId, key, body, target } = JSON.parse(request.body || "{}");
      const assign = (previewOnly: boolean) => {
        if (!previewOnly) sent.push(body.systemId);
        return {
          systemId: body.systemId,
          unitId: body.unitId,
          previewOnly,
          outcome: previewOnly ? "planned" : "assigned",
        };
      };
      const answers: Record<string, () => unknown> = {
        "host.ops.catalog": () => ({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: Object.keys(answers),
        }),
        "project.home.get": () => ({ ...revitAnswers.unbound, username: "" }),
        "ducts.snapshot.roster": () => network,
        "ducts.snapshot.walk": () => network,
        "ducts.tables": () => ({ folder: "/ashrae", tables: {}, missing: [], unsupported: {} }),
        "ducts.assign-fan": () => assign(false),
      };
      const answer = answers[key];
      if (!answer)
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
          409,
        );
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        ...(key === "ducts.assign-fan" && { touched: wrote(["Assign"], { modified: [100] }) }),
        result: answer(),
      });
    },
  });
  onTestFinished(() => host.close());
  return {
    baseUrl: host.baseUrl,
    people: await peopleOn(host, bindWork("duct-systems", DOC_KEY)),
    writes: { plan: "ducts.plan-assign-fan", write: "ducts.apply-assign-fan" },
    sent: () => sent,
  };
}

const FAMILY = familyCellKey({ familyName: SUPPLY, typeName: TYPE, parameter: "Model" });
const model = (value: string) => ({ value, storageType: "String" });

const ring = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 0],
];

async function openPod(webRoot?: string): Promise<Opened> {
  const isolatedRoot = isolatedDir(join(tmpdir(), "pe-typed-pods-"));
  const pod = join(isolatedRoot, "user-home", "Pods", "saved-specs");
  mkdirSync(join(pod, "settings"), { recursive: true });
  const manifest = { schemaVersion: 2, id: "saved-specs", name: "Specs", version: "0.1.0" };
  writeFileSync(join(pod, "pod.json"), JSON.stringify(manifest));
  const path = join(pod, "settings", "spec.json");
  writeFileSync(path, JSON.stringify({ first: 0 }));
  const host = await bootHost({
    isolatedRoot,
    ...(webRoot && { webRoot }),
    exchange: () => jsonReply({}, 409),
  });
  onTestFinished(() => host.close());
  const key = bindFile({ home: "pod:saved-specs", path: "settings/spec.json" });
  const people = await peopleOn(host, key, { kind: "host" });
  const member = { pod: "saved-specs", path: "settings/spec.json" };
  expect(
    await people.act("person", "settings.observe", { member, replaceEdits: false }),
  ).toMatchObject({ state: "succeeded" });
  return {
    baseUrl: host.baseUrl,
    people,
    writes: { write: "settings.write" },
    sent: () => JSON.parse(readFileSync(path, "utf8")).first,
  };
}

async function openSettings(webRoot?: string): Promise<Opened> {
  let path = "";
  const host = await bootHost({
    ...(webRoot && { webRoot }),
    exchange: () => jsonReply({}, 409),
    setupHomes: ({ firmHome }) => {
      mkdirSync(join(firmHome, "Settings"), { recursive: true });
      path = join(firmHome, "Settings", "ducts.json");
      writeFileSync(path, "{}");
    },
  });
  onTestFinished(() => host.close());
  const key = bindFile({ home: "firm", path: "Settings/ducts.json" });
  const people = await peopleOn(host, key, { kind: "host" });
  expect(await people.act("person", "settings.adopt")).toMatchObject({ state: "succeeded" });
  return {
    baseUrl: host.baseUrl,
    people,
    writes: { write: "settings.apply" },
    sent: () => JSON.parse(readFileSync(path, "utf8")).designFriction ?? null,
  };
}

export const PAGES: readonly PageCase[] = [
  {
    page: "Fans",
    path: ["equipmentFlows", FAN],
    mine: 120,
    peas: 150,
    says: "Pea suggests 150 cfm where a person set 120 cfm.",
    sends: (value) => value,
    nothing: 80,
    open: openFans,
  },
  {
    page: "Ducts",
    path: ["rules", "elbow-round-smooth"],
    mine: { table: "CD3-21" },
    peas: { table: "CD3-9" },
    says: "Pea suggests CD3-9 where a person set CD3-21.",
    sends: (value) => [{ "elbow-round-smooth": value }],
    nothing: [],
    open: async (webRoot) => {
      const { host, rules } = await bootFanModel(webRoot);
      const people = await peopleOn(host, bindWork("duct-systems", DOC_KEY));
      return { baseUrl: host.baseUrl, people, writes: sheet, sent: () => rules };
    },
  },
  {
    page: "Ducts make the fan",
    path: ["writeIntent"],
    mine: { fan: { unitId: 100, systemId: 900 } },
    peas: { fan: { unitId: 100, systemId: 901 } },
    says: "Pea suggests 901 where a person set 900.",
    sends: (value) => [(value as { fan: { systemId: number } }).fan.systemId],
    nothing: [],
    stays: true,
    open: openFanAssignment,
  },
  {
    page: "Rooms",
    path: ["name", KITCHEN],
    mine: "Kitchen 1",
    peas: "Galley",
    says: "Pea suggests Galley where a person set Kitchen 1.",
    sends: (value) => [value],
    nothing: [],
    open: (webRoot) => openRooms(webRoot),
  },
  {
    page: "Rooms partition",
    path: ["writeIntent", "rooms.partition"],
    mine: { view: VIEW },
    peas: { view: VIEW, rejected: [ring] },
    says: "Rooms partition · rejected: Pea suggests 1 row where a person set nothing.",
    sends: (value) => [(value as { rejected?: unknown[] }).rejected?.length ?? 0],
    nothing: [],
    open: (webRoot) => openRooms(webRoot, "rooms.partition"),
  },
  {
    page: "Rooms merge",
    path: ["writeIntent", "rooms.merge"],
    mine: { view: VIEW, regions: [KITCHEN, HALL], name: "Suite" },
    peas: { view: VIEW, regions: [KITCHEN, HALL], name: "Lab" },
    says: "Rooms merge · name: Pea suggests Lab where a person set Suite.",
    sends: (value) => [(value as { name: string }).name],
    nothing: [],
    open: (webRoot) => openRooms(webRoot, "rooms.merge"),
  },
  {
    page: "Families",
    path: ["cells", FAMILY],
    mine: model("M-1"),
    peas: model("P-9"),
    says: "Pea suggests P-9 where a person set M-1.",
    sends: (value) => [(value as { value: string }).value],
    nothing: [],
    async open(webRoot) {
      const world = await familiesHost(webRoot ? { webRoot } : {});
      await world.host.stage("families", [
        {
          path: ["scope", "edit"],
          value: {
            value: {
              categoryNames: ["Air Terminals"],
              familyNames: [],
              placementScope: "AllLoaded",
            },
          },
        },
      ]);
      await readFamilies(world);
      return {
        baseUrl: world.host.baseUrl,
        people: await peopleOn(world.host, bindWork("families", DOC_KEY)),
        writes: { plan: "families.apply.preview", write: "families.apply" },
        sent: () => world.applied.map(({ types }: any) => types[TYPE].Model),
      };
    },
  },
  {
    page: "Settings",
    path: ["fields", "/designFriction"],
    mine: 0.09,
    peas: 0.12,
    says: "Design friction: Pea suggests 0.12 where a person set 0.09.",
    sends: (value) => value,
    nothing: null,
    open: openSettings,
  },
  {
    page: "Settings file editor",
    path: ["fields", ""],
    mine: '{"designFriction":0.09}',
    peas: '{"designFriction":0.12}',
    says: 'File: Pea suggests {"designFriction":0.12} where a person set {"designFriction":0.09}.',
    sends: (value) => JSON.parse(value as string).designFriction,
    nothing: null,
    open: openSettings,
  },
  {
    page: "Pods",
    path: ["fields", "/first"],
    mine: 1,
    peas: 2,
    says: "First: Pea suggests 2 where a person set 1.",
    sends: (value) => value,
    nothing: 0,
    open: openPod,
  },
  {
    page: "Pods file editor",
    path: ["fields", ""],
    mine: '{"first":1}',
    peas: '{"first":2}',
    says: 'File: Pea suggests {"first":2} where a person set {"first":1}.',
    sends: (value) => JSON.parse(value as string).first,
    nothing: 0,
    open: openPod,
  },
];
