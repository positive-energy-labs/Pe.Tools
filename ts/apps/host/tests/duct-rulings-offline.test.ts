import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { bindWork, subjectCode } from "@pe/host-contracts/agent";
import { reveal } from "@pe/host-contracts/credential-read";
import type { DuctsHeal } from "@pe/host-contracts/generated";
import { ContentStore } from "@pe/host-core";
import { Effect, Option } from "effect";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_FENCE, DOC_KEY, jsonReply, rawHttp, SESSION_ID } from "./action-host.ts";
import { ok, shared } from "./decision-hosts.ts";
import { settle } from "./effect-test.ts";

const SET = "a".repeat(32);
const FOLDER = "Projects/clinic";
const endOf = (id: number) => `open-end:fixture-${id}:9`;
const network = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  segments: snapshot.segments.map((duct) =>
    duct.id === 1
      ? duct
      : {
          ...duct,
          connectors: [
            ...duct.connectors,
            {
              ...duct.connectors[0]!,
              index: 9,
              kind: "end" as const,
              point: [duct.id * 100, 0, 0],
              facing: [0, 1, 0],
              shape: "round" as const,
              diameterIn: 8,
              flowCfm: 0,
              peer: { kind: "vacant" as const },
            },
          ],
        },
  ),
  systems: snapshot.systems.map((system) => ({ ...system, isWellConnected: true })),
  issues: [3, 5].map((id) => ({
    id: endOf(id),
    kind: "open-end" as const,
    elementId: id,
    connector: 9,
    note: "end 9 is open",
    groupId: "g1",
  })),
};

const heal = ({ groups }: DuctsHeal.Req.Request, previewOnly: boolean): DuctsHeal.Res.Response => {
  const outcome = previewOnly ? "planned" : "healed";
  const count = groups.flatMap(({ items }) => items).length;
  return {
    previewOnly,
    groups: groups.map(({ group, items }) => ({
      group,
      outcome,
      systemsBefore: [],
      systemsAfter: [],
      items: items.map(({ key, kind }) => ({ key, kind, outcome, created: [], replaced: [] })),
    })),
    counts: { planned: previewOnly ? count : 0, healed: previewOnly ? 0 : count, refused: 0 },
  };
};

async function boot(isolatedRoot?: string, stamp: { state?: string; unread?: boolean } = {}) {
  const sent: DuctsHeal.Req.Request[] = [];
  const host = await bootHost({
    asksProjectHome: true,
    ...(isolatedRoot && { isolatedRoot }),
    exchange: (_session, request) => {
      const { requestId = randomUUID(), key, body, target } = JSON.parse(request.body || "{}");
      const answers: Record<string, () => unknown> = {
        "host.ops.catalog": () => ({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: Object.keys(answers),
        }),
        "project.home.get": () => ({
          ...(stamp.state === "moved-or-copy" ? revitAnswers.movedOrCopy : revitAnswers.bound),
          path: FOLDER,
          set: SET,
        }),
        "ducts.snapshot.roster": () => network,
        "ducts.snapshot.walk": () => network,
        "ducts.tables": () => ({ folder: "/ashrae", tables: {}, missing: [], unsupported: {} }),
        "ducts.heal.preview": () => heal(body, true),
        "ducts.heal": () => {
          sent.push(body);
          return heal(body, false);
        },
        "ducts.assign-fan.preview": () => ({ ...body, previewOnly: true, outcome: "planned" }),
        "ducts.assign-fan": () => ({ ...body, previewOnly: false, outcome: "assigned" }),
      };
      const answer = answers[key];
      if (!answer || (key === "project.home.get" && stamp.unread))
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
          409,
        );
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        ...(["ducts.heal", "ducts.assign-fan"].includes(key) && {
          touched: {
            kind: "wrote",
            transactions: ["Heal"],
            added: 1,
            modified: 0,
            deleted: 0,
          },
        }),
        result: answer(),
      });
    },
  });
  const context = mintContext({ kind: "human", via: "local" });
  const headers = {
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(context),
  };
  const drive = join(host.isolatedRoot, "shared-drive");
  const state = lastPersonState({ ...resolveDesktopHostConfig(), serviceName: host.serviceName });
  const post = (path: string, body: unknown) =>
    rawHttp(host.baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });
  const act = async (key: string, input: object, target: object) => {
    const id = randomUUID();
    const answer = await post("/actions", { id, key, target, input });
    if (answer.status !== 202) return { state: "refused", error: answer.text } as any;
    return (await settle(host.journal.wait(id))) as any;
  };
  const model = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };
  const key = bindWork("duct-systems", DOC_KEY);
  const route = `/pe/route-state/duct-systems`;
  const at = `?target=${encodeURIComponent(DOC_KEY)}`;
  const revision = async () =>
    JSON.parse((await rawHttp(host.baseUrl + route + at, { headers })).text).revision as number;
  const scope = async (value: object) => {
    const staged = await post(`${route}/apply${at}`, {
      expectedRevision: await revision(),
      press: randomUUID(),
      label: "Choose write scope",
      patches: [{ path: ["writeIntent", "edit"], value: { value } }],
    });
    expect(staged.status, staged.text).toBe(200);
  };
  const run = async (command: string, previewRef?: string) =>
    act(command, { previewRef, work: { key, revision: await revision() } }, model);
  let last = "";
  return {
    last: () => last,
    drive,
    isolatedRoot: host.isolatedRoot,
    cache: join(host.stateDir, "cache.db"),
    run,
    scope,
    kept: async (id: string) =>
      (await settle(host.journal.read({ id, document: DOC_KEY })))[0] as any,
    record: async (person: string, id: number) => {
      sawPerson(state, person);
      const decision = {
        kind: "value",
        key: rulingDecision("assumptions", endOf(id)),
        label: `Open end ${id}`,
        value: "ignore",
        why: "Capped in the field.",
      };
      return act(
        "decisions.record",
        { folder: FOLDER, set: SET, saw: [], decision },
        { kind: "host" },
      );
    },
    heal: async (between?: () => void) => {
      await scope({ groups: [subjectCode({ keyKind: "group", key: "g1" })] });
      const plan = await run("ducts.plan-heal");
      expect(plan, plan.error).toMatchObject({ state: "succeeded" });
      between?.();
      const applied = await run("ducts.apply-heal", plan.id);
      expect(applied, applied.error).toMatchObject({ state: "succeeded" });
      last = applied.id;
      return {
        ends: sent.at(-1)!.groups.flatMap(({ items }) => items.map(({ end }) => end)),
        said: [plan.result.note, applied.result.note],
      };
    },
    page: async () => {
      const answer = await post("/pe/reads/value", {
        read: "ducts.pricing",
        args: { target: DOC_KEY, system: ["SA"] },
      });
      expect(answer.status, answer.text).toBe(200);
      const { decisions } = JSON.parse(answer.text).value;
      return { problem: decisions.problem, rulings: decisions.decisions.length as number };
    },
    close: async () => {
      retireContext(context);
      await host.close();
    },
  };
}

const LAST = "Pe is using the last rulings this computer read from it";
const NONE = "No rulings from it are saved on this computer, so none are used";
const twice = (words: string) => [expect.stringContaining(words), expect.stringContaining(words)];

test("With the project folder offline a heal still runs on the last rulings this computer read, its kept receipt says so, and a coworker's new ruling counts when the folder returns", async () => {
  let host = await boot();
  const { isolatedRoot, drive } = host;
  const projects = join(drive, "Projects");
  const away = join(drive, "Away");
  const restart = async () => {
    await host.close();
    host = await boot(isolatedRoot);
  };
  try {
    mkdirSync(join(drive, FOLDER), { recursive: true });
    expect(await host.heal()).toEqual({ ends: ["3:9", "5:9"], said: [undefined, undefined] });
    expect(await host.record("ana@firm", 3)).toMatchObject({ state: "succeeded" });
    expect(await host.heal(() => renameSync(projects, away))).toEqual({
      ends: ["5:9"],
      said: [undefined, expect.stringContaining(LAST)],
    });

    await restart();
    expect(await host.heal()).toEqual({ ends: ["5:9"], said: twice(LAST) });
    const receipt = host.last();
    expect(await host.page()).toEqual({
      problem: { code: "unreachable", message: expect.stringContaining(LAST) },
      rulings: 1,
    });
    expect(await host.record("ana@firm", 5)).toMatchObject({ state: "failed", status: 503 });
    await host.scope({ fan: { unitId: 100, systemId: 900 } });
    const plan = await host.run("ducts.plan-assign-fan");
    for (const answer of [plan, await host.run("ducts.apply-assign-fan", plan.id)])
      expect(answer).toMatchObject({
        state: "succeeded",
        result: { note: expect.stringContaining(LAST) },
      });

    await host.close();
    rmSync(host.cache, { force: true });
    host = await boot(isolatedRoot);
    expect(await host.kept(receipt)).toMatchObject({
      key: "ducts.apply-heal",
      state: "succeeded",
      result: { note: expect.stringContaining(LAST) },
    });
    expect(await host.heal()).toEqual({ ends: ["3:9", "5:9"], said: twice(NONE) });
    expect(await host.page()).toEqual({
      problem: { code: "unreachable", message: expect.stringContaining(NONE) },
      rulings: 0,
    });

    renameSync(away, projects);
    await restart();
    expect(await host.heal()).toEqual({ ends: ["5:9"], said: [undefined, undefined] });
    renameSync(projects, away);
    await host.heal();
    expect((await host.page()).problem).toMatchObject({ code: "unreachable" });
    renameSync(away, projects);
    await expect
      .poll(async () => (await host.record("ben@firm", 5)).state, { timeout: 5_000 })
      .toBe("succeeded");
    await expect.poll(host.page).toEqual({ problem: null, rulings: 2 });
    await host.scope({ groups: [subjectCode({ keyKind: "group", key: "g1" })] });
    expect(await host.run("ducts.plan-heal")).toMatchObject({
      error: expect.stringContaining("nothing to heal"),
    });
  } finally {
    await host.close();
  }
}, 60_000);

test("A heal runs without recorded rulings, and says so, while nobody has said whether the model was moved or copied, or Revit has not said which folder it uses", async () => {
  for (const [stamp, words] of [
    [{ state: "moved-or-copy" }, "Answer moved or copy first"],
    [{ unread: true }, "has not read this model's project folder yet"],
  ] as const) {
    const host = await boot(undefined, stamp);
    try {
      mkdirSync(join(host.drive, FOLDER), { recursive: true });
      expect(await host.record("ana@firm", 3)).toMatchObject({ state: "succeeded" });
      expect(await host.heal()).toEqual({ ends: ["3:9", "5:9"], said: twice(words) });
    } finally {
      await host.close();
    }
  }
}, 60_000);

test("Listing decision files while the project folder disappears is refused, never read as an empty folder", async ({
  onTestFinished,
}) => {
  const { drive, files, host } = shared(onTestFinished);
  const { run } = host("ana");
  mkdirSync(files(SET), { recursive: true });
  writeFileSync(join(files(SET), "ruling.json"), "{}");
  const homeId = ok(
    await run(
      Effect.flatMap(ContentStore, (content) =>
        Effect.map(content.locate(FOLDER), (home) => Option.getOrThrow(home).homeId),
      ),
    ),
  );
  const names = Effect.flatMap(ContentStore, (content) =>
    content.stores({ tier: "project", homeId, relPath: `.pe/decisions/${SET}` }),
  ).pipe(Effect.map(({ folders }) => folders.flatMap((folder) => folder.names)));
  const [here, away] = [join(drive, "Projects"), join(drive, "Away")];
  const read = new Set<string>();
  const list = async () => {
    const listed = await run(names);
    read.add(listed._tag === "Success" ? listed.success.join() || "empty" : "refused");
  };
  for (let round = 0; round < 60; round++) {
    await list();
    let gone = false;
    const moved = promisify(execFile)("mv", [here, away]).then(() => (gone = true));
    while (!gone) await list();
    await moved;
    renameSync(away, here);
  }
  expect([...read].sort()).toEqual(["refused", "ruling.json"]);
}, 30_000);
