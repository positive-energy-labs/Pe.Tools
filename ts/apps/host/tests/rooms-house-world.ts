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
import type { product } from "@pe/rooms-contract/product";
import { Effect, Layer } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

type Plan = { view: string; level: string; name: string; rooms: string[]; fails?: string };
const region = (view: string, name: string, index: number) => {
  const [x, y] = [(index % 3) * 16, Math.floor(index / 3) * 12];
  return {
    elementId: index + 1,
    uniqueId: `region-${name.toLowerCase().replaceAll(" ", "-")}`,
    view,
    level: "",
    role: "room",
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
  (plans: readonly Plan[], native: Native = {}): ExchangeFn =>
  (_session, sent) => {
    const { requestId = randomUUID(), key, body, target } = JSON.parse(sent.body || "{}");
    const plan = plans.find(({ view }) => view === body?.view);
    const answers: Record<string, () => unknown> = {
      "project.home.get": () => ({
        state: "bound",
        path: FOLDER,
        set: SET,
        from: null,
        username: "ana@firm",
      }),
      "rooms.roster": () => ({
        trackedRegionIds: [],
        levels: [...new Set(plans.map(({ level }) => level))].map((level, index) => ({
          name: level,
          elevation: index * 10,
          views: plans
            .filter((row) => row.level === level)
            .map(({ view, name }) => ({ uniqueId: view, name, type: "FloorPlan" })),
        })),
      }),
      "rooms.snapshot": () => ({
        levels: [],
        regions: plan!.rooms.map((name, index) => region(plan!.view, name, index)),
      }),
      ...(key in native && { [key]: () => native[key]!(body) }),
    };
    const answer = answers[key];
    if (!answer || (key === "rooms.snapshot" && plan?.fails))
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: plan?.fails ?? key },
        409,
      );
    return jsonReply({
      requestId,
      key,
      verdict: "ok",
      touched: { kind: "none" },
      ranOn: target,
      result: answer(),
    });
  };

export const reportRow = (
  Identifier: number,
  Description: string,
  cooling: number,
  heating: number,
) => ({
  Identifier,
  Number: 100 + Identifier,
  Description,
  CFMSupplyCooling: cooling,
  CFMSupplyHeating: heating,
  CFMSupplyActual: cooling,
});
export const reportBytes = (rows: readonly object[]) => JSON.stringify({ rows });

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
                tables: { Room: JSON.parse(bytes.toString("utf8")) },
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
  readonly webRoot?: string;
  readonly runner?: Layer.Layer<RhvacRunner>;
  readonly native?: Native;
}) {
  const host = await bootHost({
    exchange: roomsExchange(options.plans, options.native),
    rhvacRunner: options.runner ?? fileRunner(options.refusal),
    mcpSessions: new Map([["pea-bearer", PEA]]),
    ...(options.isolatedRoot && { isolatedRoot: options.isolatedRoot }),
    ...(options.webRoot && { webRoot: options.webRoot }),
  });
  const project = join(host.isolatedRoot, "shared-drive", FOLDER);
  mkdirSync(project, { recursive: true });
  sawPerson(
    lastPersonState({ ...resolveDesktopHostConfig(), serviceName: host.serviceName }),
    options.person ?? "ana@firm",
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
    if (staged.status !== 200) throw Error(staged.text);
  };
  return {
    ...host,
    project,
    work,
    pea: () => openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" }),
    documentChanged: async (revision: number) => {
      await host.emitDocumentChanged(revision);
      await bind();
    },
    value,
    house: (): Promise<House> => value("rooms.house"),
    async decisions(): Promise<unknown> {
      const read = Effect.provideService(
        host.homeRead.decisions(DOC_KEY),
        RequestIdentity,
        identity,
      );
      return settle(read.pipe(Effect.provide(FeedDepsNoopLayer)));
    },
    async act(key: string, input: object) {
      const id = randomUUID();
      const target = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };
      const sent = await post("/actions", { id, key, target, input });
      if (sent.status !== 202 && sent.status !== 200) return { state: "refused", error: sent.text };
      const receipt = (await settle(host.journal.wait(id))) as { state: string; error?: string };
      return { state: receipt.state, error: receipt.error ?? "" };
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
      await stage("rooms", [{ path: ["report", "edit"], value: { value: path } }]);
      return bindWork("rooms", DOC_KEY);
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
