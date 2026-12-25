import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import {
  decisionBytes,
  feedDep,
  feedFactSchema,
  personKeySchema,
  staleUnder,
  type FeedFact,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { sha256Hex } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { reportChoice } from "@pe/loads-contract/imported-report";
import { max } from "drizzle-orm";
import { Deferred, Effect } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_KEY, jsonReply, rawHttp } from "./action-host.ts";
import { settle } from "./effect-test.ts";

const FOLDER = "Projects/clinic";
const SET = "a".repeat(32);

async function collectFeedUntil(
  url: string,
  headers: Record<string, string>,
  done: (facts: readonly FeedFact[]) => boolean,
  timeoutMs = 5_000,
): Promise<FeedFact[]> {
  const controller = new AbortController();
  const seen: FeedFact[] = [];
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done: eof } = await reader.read();
      if (eof) throw new Error(`SSE stream closed; seen=${JSON.stringify(seen)}`);
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const dataLine = block
          .split("\n")
          .find((line) => line.startsWith("data:"))
          ?.slice(5)
          .trim();
        if (!dataLine) continue;
        const parsed = feedFactSchema.safeParse(JSON.parse(dataLine));
        if (!parsed.success) continue;
        seen.push(parsed.data);
        if (done(seen)) return seen;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test("E-HOME-1: a page read before project.home.get completes is invalidated on /feed when the project folder arrives", async () => {
  const probeStarted = Deferred.makeUnsafe<void>();
  const allowHome = Deferred.makeUnsafe<void>();
  const reportSha = sha256Hex(new TextEncoder().encode("report-fixture"));
  const person = personKeySchema.parse("ana@firm");
  const recorded = decisionBytes({
    v: 1,
    ...reportChoice({ fileName: "clinic.r10", sha256: reportSha }, "clinic.r10"),
    citations: [{ sha256: reportSha, label: "clinic.r10" }],
    recordedBy: person,
    recordedAt: "2030-01-01T00:00:00.000Z",
    proposedBy: { kind: "person", key: person },
    replaces: [],
  });
  const host = await bootHost({
    asksProjectHome: true,
    setupHomes: ({ isolatedRoot }) => {
      const dir = join(isolatedRoot, "shared-drive", FOLDER, "Pe.Tools", ".pe", "decisions", SET);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sha256Hex(recorded)}.json`), recorded);
    },
    exchange: (_session, sent) => {
      const { requestId = randomUUID(), key, target } = JSON.parse(sent.body || "{}");
      if (key === "project.home.get") {
        Deferred.doneUnsafe(probeStarted, Effect.void);
        return Effect.map(Deferred.await(allowHome), () =>
          jsonReply({
            requestId,
            key,
            verdict: "ok",
            touched: { kind: "none" },
            ranOn: target,
            result: { ...revitAnswers.bound, path: FOLDER, set: SET, username: "ana@firm" },
          }),
        );
      }
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  const context = mintContext({ kind: "human", via: "local" });
  const headers = {
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(context),
  };
  const readLoads = async () => {
    const res = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
      method: "POST",
      headers,
      body: JSON.stringify({ read: "rooms.loads", args: { target: DOC_KEY } }),
    });
    expect(res.status, res.text).toBe(200);
    return JSON.parse(res.text) as {
      value: {
        imported: { fileName: string } | null;
        calculated: { fileName: string } | null;
      };
      seq: number;
      deps: string[];
    };
  };
  const lastFactSeq = () =>
    settle(
      host.authorityDb.read(
        (tx) =>
          tx
            .select({ head: max(peDbSchema.hostFact.seq) })
            .from(peDbSchema.hostFact)
            .get()?.head ?? 0,
      ),
    );
  const inventoryCount = () =>
    settle(
      host.authorityDb.read(
        (tx) =>
          tx
            .select({ seq: peDbSchema.hostFact.seq, payload: peDbSchema.hostFact.payloadJson })
            .from(peDbSchema.hostFact)
            .all()
            .filter((row) => {
              const parsed = JSON.parse(row.payload) as { kind?: string; dep?: string };
              return parsed.kind === "reading" && parsed.dep === feedDep.inventory;
            }).length,
      ),
    );
  try {
    await settle(Deferred.await(probeStarted));
    await expect.poll(inventoryCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    const held = await readLoads();
    expect(held.value.imported).toBeNull();
    expect(held.deps).toContain(feedDep.document(DOC_KEY));
    expect(held.deps).not.toContain(feedDep.inventory);

    const beforeRelease = await lastFactSeq();
    const feedPromise = collectFeedUntil(
      `${host.baseUrl}/feed?after=${held.seq}`,
      headers,
      (facts) =>
        facts.filter((fact) => fact.seq > beforeRelease && fact.event.dep === feedDep.inventory)
          .length >= 2,
    );
    Deferred.doneUnsafe(allowHome, Effect.void);
    await expect
      .poll(async () => (await settle(host.fleet.roster)).documents[0]?.projectBinding?.state, {
        timeout: 5_000,
      })
      .toBe("bound");
    const facts = await feedPromise;

    const afterHome = await readLoads();
    expect(afterHome.value.imported).toMatchObject({ fileName: "clinic.r10" });

    expect(
      facts.some((fact) => staleUnder(held, fact)),
      `expected a /feed fact after project.home.get to stale held read (held.seq=${held.seq}, held.deps=${JSON.stringify(held.deps)}), received=${JSON.stringify(facts.map((f) => ({ seq: f.seq, dep: f.event.dep })))}`,
    ).toBe(true);
  } finally {
    Deferred.doneUnsafe(allowHome, Effect.void);
    retireContext(context);
    await host.close();
  }
});

test("a gap in Revit's event numbers keeps the project folder without asking Revit again", async () => {
  let asked = 0;
  const host = await bootHost({
    asksProjectHome: true,
    exchange: (_session, sent) => {
      const { requestId = randomUUID(), key, target } = JSON.parse(sent.body || "{}");
      if (key === "project.home.get") asked++;
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        touched: { kind: "none" },
        ranOn: target,
        result: { ...revitAnswers.bound, path: FOLDER, set: SET },
      });
    },
  });
  const model = async () => (await settle(host.fleet.roster)).documents[0];
  const bound = { projectHome: FOLDER, projectBinding: { state: "bound", set: SET } };
  try {
    await expect.poll(model, { timeout: 5_000 }).toMatchObject(bound);
    await host.loseEvents(2);
    expect(await model()).toMatchObject({ changeRevision: 2, ...bound });
    expect(asked).toBe(1);
  } finally {
    await host.close();
  }
});
