import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import {
  bindWork,
  decisionBytes,
  decisionKey,
  decisionSubjectSchema,
  personKeySchema,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { RequestIdentity, RhvacRunner, sha256Hex } from "@pe/host-core";
import { RhvacError } from "@pe/host-core/contributions";
import { Readings, type ConsumedReading } from "@pe/host-core/readings";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { reportChoice } from "@pe/loads/contract/imported-report";
import type { product } from "@pe/rooms/product";
import { Effect, Layer } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { z } from "zod";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import type { T3McpSession } from "../src/local/plugin-types.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  jsonReply,
  openMcpSession,
  rawHttp,
  SESSION_ID,
  type ExchangeFn,
} from "./action-host.ts";
import { settle } from "./effect-test.ts";

export const FOLDER = "Projects/clinic";
export const SET = "a".repeat(32);
export type House = z.output<typeof product.readings.house.handle.data>;

type Plan = {
  view: string;
  level: string;
  name: string;
  rooms: string[];
  ids?: Record<string, string>;
  zone?: string;
  fails?: string;
};
const regionUniqueId = (name: string) => `region-${name.toLowerCase().replaceAll(" ", "-")}`;
const region = ({ view, zone, ids }: Plan, name: string, index: number) => {
  const [x, y] = [(index % 3) * 16, Math.floor(index / 3) * 12];
  return {
    elementId: index + 1,
    uniqueId: ids?.[name] ?? regionUniqueId(name),
    view,
    level: "",
    role: name === zone ? "zone" : "room",
    ...(zone && name !== zone && { zone: ids?.[zone] ?? regionUniqueId(zone) }),
    name,
    type: "",
    sqft: 180,
    outer: [
      [x, y],
      [x + 15, y],
      [x + 15, y + 11],
      [x, y + 11],
    ],
    holes: [],
    label: [x + 7, y + 5],
    runId: "run-1",
    touched: false,
    locked: false,
    stale: false,
  };
};

type Native = Readonly<Record<string, (request: any) => unknown>>;
const roomsExchange =
  (
    plans: readonly Plan[],
    asked: { key: string; body: unknown }[],
    username: string,
    native: Native = {},
  ): ExchangeFn =>
  (_session, sent) => {
    const { requestId = randomUUID(), key, body, target } = JSON.parse(sent.body || "{}");
    if (key?.startsWith("rooms.")) asked.push({ key, body });
    const levels = [...new Set(plans.map(({ level }) => level))].map((level, index) => ({
      name: level,
      elevation: index * 10,
      views: plans
        .filter((row) => row.level === level)
        .map(({ view, name }) => ({ uniqueId: view, name, type: "FloorPlan" })),
    }));
    const answers: Record<string, () => unknown> = {
      "project.home.get": () => ({
        ...revitAnswers.bound,
        path: FOLDER,
        set: SET,
        username,
      }),
      "rooms.roster": () => ({ trackedRegionIds: [], levels }),
      "rooms.snapshot": () => {
        const read = plans.filter(({ view }) => !body?.view || view === body.view);
        return {
          levels,
          regions: read.flatMap((plan) =>
            [...plan.rooms, ...(plan.zone ? [plan.zone] : [])].map((name, index) =>
              region(plan, name, index),
            ),
          ),
          unreadable: read.flatMap(({ view, fails }) =>
            fails ? [{ elementId: 99, parameter: "Boundary", reason: fails, view }] : [],
          ),
        };
      },
      ...(key in native && { [key]: () => native[key]!(body) }),
    };
    const answer = answers[key];
    if (!answer)
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    const reply = (result: unknown) =>
      jsonReply({
        requestId,
        key,
        verdict: "ok",
        touched: { kind: "none" },
        ranOn: target,
        result,
      });
    const result = answer();
    return Effect.isEffect(result)
      ? Effect.map(result as Effect.Effect<unknown>, reply)
      : reply(result);
  };

export const reportRow = (
  Identifier: number,
  Description: string,
  cooling: number,
  heating: number,
  SystemNumber = 1,
) => ({
  Identifier,
  SystemNumber,
  Number: 100 + Identifier,
  Description,
  CFMSupplyCooling: cooling,
  CFMSupplyHeating: heating,
  CFMSupplyActual: cooling,
});
export const reportSystem = (Identifier: number, Number: number, over: object = {}) => ({
  Identifier,
  Number,
  Description: `AHU-${Number}`,
  CalculatedHeatingLoad: 24_000,
  CalculatedCoolingSensibleLoadAverage: 18_000,
  CalculatedPeakMethodForSystem: false,
  CapacityCooling: 0,
  ...over,
});
export const reportBytes = (
  rows: readonly object[],
  systems: readonly object[] = [reportSystem(31, 1), reportSystem(32, 2)],
) => JSON.stringify({ Room: { rows }, System: { rows: systems } });

const fileRunner = (refusal: () => string | null = () => null) =>
  Layer.succeed(RhvacRunner, {
    run: ({ op, input }) =>
      Effect.try({
        try: () => {
          const said = refusal();
          if (said) throw Error(said);
          const bytes = readFileSync((input as { path: string }).path);
          const sha256 = sha256Hex(bytes);
          return op === "hash"
            ? sha256
            : {
                schemaVersion: 1,
                source: { sha256 },
                tables: JSON.parse(bytes.toString("utf8")),
              };
        },
        catch: (error) => new RhvacError({ op, code: "failed", message: (error as Error).message }),
      }),
  });

const PEA: T3McpSession = {
  thread: "thr-rooms",
  turn: "turn-rooms",
  stopRequested: false,
  ancestors: [],
  initiatingRole: "owner",
};

export async function bootRooms(options: {
  readonly plans: readonly Plan[];
  readonly person?: string;
  readonly refusal?: () => string | null;
  readonly isolatedRoot?: string;
  readonly transport?: (base: ExchangeFn) => ExchangeFn;
  readonly webRoot?: string;
  readonly runner?: Layer.Layer<RhvacRunner>;
  readonly native?: Native;
  readonly documentPath?: string;
}) {
  const person = options.person ?? "ana@firm";
  const asked: { key: string; body: unknown }[] = [];
  const host = await bootHost({
    exchange: (options.transport ?? ((base) => base))(
      roomsExchange(options.plans, asked, person, options.native),
    ),
    rhvacRunner: options.runner ?? fileRunner(options.refusal),
    mcpSessions: new Map([["pea-bearer", PEA]]),
    ...(options.isolatedRoot && { isolatedRoot: options.isolatedRoot }),
    ...(options.webRoot && { webRoot: options.webRoot }),
    ...(options.documentPath && { documentPath: options.documentPath }),
  });
  const project = join(host.isolatedRoot, "shared-drive", FOLDER);
  mkdirSync(project, { recursive: true });
  sawPerson(
    lastPersonState({ ...resolveDesktopHostConfig(), serviceName: host.serviceName }),
    person,
  );
  const caller = { kind: "human", via: "local" } as const;
  const context = mintContext(caller);
  const headers = {
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(context),
  };
  const post = (path: string, body: unknown) =>
    rawHttp(host.baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });
  const identity = { caller, requestId: randomUUID(), readOnly: true };
  const bind = () =>
    settle(
      host.revitRead
        .native("project.home.get", {
          via: null,
          request: {},
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        })
        .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provideService(RequestIdentity, identity)),
    );
  await bind();
  const value = async (read: string, args: object = {}) => {
    const answer = await post("/pe/reads/value", { read, args: { target: DOC_KEY, ...args } });
    if (answer.status !== 200) throw Error(answer.text);
    return JSON.parse(answer.text).value;
  };
  const doc = async (product: string) =>
    JSON.parse(
      (
        await rawHttp(
          host.baseUrl + `/pe/route-state/${product}?target=${encodeURIComponent(DOC_KEY)}`,
          { headers },
        )
      ).text,
    ).doc;
  const work = async (product: string) => {
    const at = `/pe/route-state/${product}?target=${encodeURIComponent(DOC_KEY)}`;
    const { revision } = JSON.parse((await rawHttp(host.baseUrl + at, { headers })).text);
    return { key: bindWork(product, DOC_KEY), revision: revision as number };
  };
  const stage = async (product: string, patches: object[]) => {
    const { revision } = await work(product);
    const at = `/pe/route-state/${product}/apply?target=${encodeURIComponent(DOC_KEY)}`;
    const staged = await post(at, {
      expectedRevision: revision,
      press: randomUUID(),
      label: "Stage a value",
      patches,
    });
    if (staged.status !== 200 || !JSON.parse(staged.text).ok) throw Error(staged.text);
  };
  const house = (): Promise<House> => value("rooms.house");
  const act = async (key: string, input: object, id: string = randomUUID()) => {
    const target = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };
    const sent = await post("/actions", { id, key, target, input });
    if (sent.status !== 202 && sent.status !== 200)
      return {
        id,
        state: "refused",
        error: sent.text,
        suggestionsWaiting: undefined as number | undefined,
      };
    const receipt = await settle(host.journal.wait(id));
    return {
      id,
      state: receipt.state,
      error: "error" in receipt ? (receipt.error ?? "") : "",
      suggestionsWaiting: receipt.suggestionsWaiting,
    };
  };
  return {
    ...host,
    project,
    work,
    doc,
    asked,
    value,
    house,
    act,
    call: (key: string, request: object) => post("/call", { key, request }),
    pea: () => openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" }),
    documentChanged: async (revision: number) => {
      await host.emitDocumentChanged(revision);
      await bind();
    },
    async decisions(): Promise<unknown> {
      const read = Effect.provideService(
        host.homeRead.decisions(DOC_KEY),
        RequestIdentity,
        identity,
      );
      return settle(read.pipe(Effect.provide(FeedDepsNoopLayer)));
    },
    async coworker(room: House["rooms"][number], value: number) {
      const bytes = decisionBytes({
        v: 1,
        kind: "value",
        key: decisionKey({
          product: "rooms",
          cell: "supply-cfm",
          subject: decisionSubjectSchema.parse(room.subject),
        }),
        label: `Supply airflow for ${room.name}`,
        value,
        unit: "cfm",
        why: "Measured on site.",
        proposedBy: { kind: "person", key: personKeySchema.parse("ben@firm") },
        recordedBy: "ben@firm",
        recordedAt: new Date().toISOString(),
        replaces: room.cfmSaw,
      });
      const sha256 = sha256Hex(bytes);
      const files = join(project, "Pe.Tools", ".pe", "decisions", SET);
      mkdirSync(files, { recursive: true });
      writeFileSync(join(files, `${sha256}.json`), bytes);
      return sha256;
    },
    stage,
    async chooseReport(path: string) {
      const source = { fileName: basename(path), sha256: sha256Hex(readFileSync(path)) };
      const { report } = await house();
      const said = await act("decisions.record", {
        decision: reportChoice(source, path),
        saw: report.saw,
      });
      if (said.state !== "succeeded") throw Error(said.error);
      return source.sha256;
    },
    consume: (name: ReadingName): Promise<ConsumedReading> =>
      settle(
        Effect.flatMap(Readings, (readings) => readings.consume(name, DOC_KEY)).pipe(
          Effect.provide(host.services as never),
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(RequestIdentity, identity),
        ) as Effect.Effect<ConsumedReading>,
      ),
    close: async () => {
      retireContext(context);
      await host.close();
    },
  };
}
