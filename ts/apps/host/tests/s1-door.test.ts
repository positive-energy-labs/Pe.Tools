import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { IN_PROC_BASE_URL } from "@pe/host-core";
import { bundledPeaSkills } from "@pe/product-catalog/skills";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { withMintedContext } from "../src/page-identity.ts";
import { requestSchema } from "../src/runs/bridge.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession, SESSION_ID } from "./action-host.ts";
import { bootFans, FAN_SCOPE, fanWorld, TERMINAL } from "./fans-put-back-world.ts";

const resOf = <T = any>(reply: { parsed: { result?: unknown } }): T => reply.parsed.result as T;

test("multi-argument @pe/ducts members match independent arithmetic and refuse bad inputs", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  try {
    const pea = await openMcpSession(host.baseUrl, {});
    const call = (member: string, input?: unknown) =>
      pea.callTool("run", { member, ...(input !== undefined && { input }) });

    const expectedDarcy = ((12 * 0.019 * 35) / 16) * 0.09;
    const expectedF0 = 0.11 * ((12 * 0.0003) / 16 + 68 / 120000) ** 0.25;
    const expectedFrictionFactor = expectedF0 >= 0.018 ? expectedF0 : 0.85 * expectedF0 + 0.0028;
    const expectedArea = (24 * 12) / 144;
    const expectedDh = (2 * 24 * 12) / (24 + 12);
    const expectedFpm = 2400 / expectedArea;
    const expectedPv = 0.075 * (expectedFpm / 1097) ** 2;
    const expectedRe = 8.56 * expectedDh * expectedFpm;
    const f0Fric = 0.11 * ((12 * 0.0003) / expectedDh + 68 / expectedRe) ** 0.25;
    const fFric = f0Fric >= 0.018 ? f0Fric : 0.85 * f0Fric + 0.0028;
    const expectedDp = ((12 * fFric * 35) / expectedDh) * expectedPv;
    const f0Lined = 0.11 * ((12 * 0.003) / expectedDh + 68 / expectedRe) ** 0.25;
    const fLined = f0Lined >= 0.018 ? f0Lined : 0.85 * f0Lined + 0.0028;
    const expectedDpLined = ((12 * fLined * 35) / expectedDh) * expectedPv;

    for (const input of [
      [0.019, 35, 16, 0.09],
      { frictionFactor: 0.019, lengthFt: 35, dhIn: 16, pvInWg: 0.09 },
    ]) {
      const res = await call("ts:@pe/ducts#darcyLoss", input);
      expect(res.isError, res.text).toBe(false);
      expect(res.parsed.result).toBeCloseTo(expectedDarcy, 12);
    }

    for (const input of [
      [16, 0.0003, 120000],
      { dhIn: 16, roughnessFt: 0.0003, reynolds: 120000 },
    ]) {
      const res = await call("ts:@pe/ducts#altshulTsalFriction", input);
      expect(res.isError, res.text).toBe(false);
      expect(res.parsed.result).toBeCloseTo(expectedFrictionFactor, 12);
    }

    for (const input of [[24, 12], { wIn: 24, hIn: 12 }]) {
      const res = await call("ts:@pe/ducts#rectSection", input);
      expect(res.isError, res.text).toBe(false);
      expect(res.parsed.result).toEqual({ areaFt2: expectedArea, dhIn: expectedDh });
    }

    const re = await call("ts:@pe/ducts#reynoldsNumber", [16, 1200]);
    expect(re.isError, re.text).toBe(false);
    expect(re.parsed.result).toBeCloseTo(8.56 * 16 * 1200, 10);

    for (const input of [
      [{ areaFt2: expectedArea, dhIn: expectedDh }, 2400, 35],
      { section: { areaFt2: expectedArea, dhIn: expectedDh }, cfm: 2400, lengthFt: 35 },
    ]) {
      const res = await call("ts:@pe/ducts#friction", input);
      expect(res.isError, res.text).toBe(false);
      expect(resOf<{ dp: number; fpm: number }>(res).dp).toBeCloseTo(expectedDp, 12);
      expect(resOf<{ dp: number; fpm: number }>(res).fpm).toBeCloseTo(expectedFpm, 12);
    }

    const lined = await call("ts:@pe/ducts#friction", [
      { areaFt2: expectedArea, dhIn: expectedDh },
      2400,
      35,
      0.003,
    ]);
    expect(lined.isError, lined.text).toBe(false);
    expect(resOf<{ dp: number }>(lined).dp).toBeCloseTo(expectedDpLined, 12);

    const vpDefault = await call("ts:@pe/ducts#velocityPressure", 1200);
    expect(vpDefault.isError, vpDefault.text).toBe(false);
    expect(vpDefault.parsed.result).toBeCloseTo(0.075 * (1200 / 1097) ** 2, 12);

    for (const input of [[1200, 0.065], { fpm: 1200, density: 0.065 }]) {
      const res = await call("ts:@pe/ducts#velocityPressure", input);
      expect(res.isError, res.text).toBe(false);
      expect(res.parsed.result).toBeCloseTo(0.065 * (1200 / 1097) ** 2, 12);
    }

    for (const input of [
      ["rectangular", null, 24, 12],
      { shape: "rectangular", widthIn: 24, heightIn: 12 },
    ]) {
      const res = await call("ts:@pe/ducts#sectionOf", input);
      expect(res.isError, res.text).toBe(false);
      expect(res.parsed.result).toEqual({ areaFt2: expectedArea, dhIn: expectedDh });
    }

    const round = await call("ts:@pe/ducts#sectionOf", ["round", 20]);
    expect(round.isError, round.text).toBe(false);
    expect(resOf<{ areaFt2: number }>(round).areaFt2).toBeCloseTo(
      (Math.PI / 4) * (20 / 12) ** 2,
      12,
    );

    const constant = await call("ts:@pe/ducts#GALVANIZED_STEEL_ROUGHNESS");
    expect(constant.isError, constant.text).toBe(false);
    expect(constant.parsed.result).toBe(0.0003);

    for (const [member, input] of [
      ["ts:@pe/ducts#darcyLoss", 0.019],
      ["ts:@pe/ducts#darcyLoss", [0.019, 35]],
      ["ts:@pe/ducts#darcyLoss", { frictionFactor: 0.019 }],
      ["ts:@pe/ducts#altshulTsalFriction", 16],
      ["ts:@pe/ducts#altshulTsalFriction", [16, 0.0003]],
      ["ts:@pe/ducts#friction", [{ areaFt2: 2, dhIn: 16 }, 2400]],
      ["ts:@pe/ducts#rectSection", 24],
      ["ts:@pe/ducts#rectSection", { width: 24, height: 12 }],
      ["ts:@pe/ducts#rectSection", ["bad", 12]],
      ["ts:@pe/ducts#velocityPressure", { foo: 1200 }],
      ["ts:@pe/ducts#DuctInput", {}],
      ["ts:@pe/ducts#GALVANIZED_STEEL_ROUGHNESS", 1],
    ] as const) {
      const refused = await call(member, input);
      expect(refused.isError, `${member} with ${JSON.stringify(input)}: ${refused.text}`).toBe(
        true,
      );
    }

    const darcy = await pea.callTool("run", {
      language: "cs",
      member: "ts:@pe/ducts#darcyLoss",
      input: [0.019, 35, 16, 0.09],
    });
    expect(darcy.parsed.result).toBeCloseTo(expectedDarcy, 12);
    expect(requestSchema.safeParse({ source: "Result(1);" }).success).toBe(false);
    expect(() => requestSchema.parse({ member: "other:thing" })).toThrow("cs:, ts: or route:");

    const bareRoute = requestSchema.safeParse({ member: "route:reads.value" });
    expect(bareRoute.success).toBe(true);
    expect(bareRoute.data?.language).toBe("ts");

    const postRun = (body: unknown, readOnly: boolean) =>
      host.inProc.fetch({
        requestId: randomUUID(),
        caller: { kind: "human", via: "local" },
        readOnly,
      })(IN_PROC_BASE_URL + "/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const roPlaces = await postRun({ member: "route:places.get" }, true);
    expect(roPlaces.status).toBe(200);
    expect(((await roPlaces.json()) as { status: string }).status).toBe("succeeded");

    const roCommit = await postRun(
      {
        member: "route:cells.edit",
        mode: "commit",
        input: { product: "fans", edits: [], seen: [], meta: {} },
      },
      true,
    );
    expect(roCommit.status).toBe(403);

    const roReadWrite = await postRun(
      {
        member: "route:cells.edit",
        input: { product: "fans", edits: [], seen: [], meta: {} },
      },
      true,
    );
    expect(roReadWrite.status).toBe(200);
    const roReadWriteBody = (await roReadWrite.json()) as { status: string; error?: string };
    expect(roReadWriteBody.status).toBe("failed");
    expect(roReadWriteBody.error).toContain("Host writes require commit");
  } finally {
    await host.close();
  }
}, 60_000);

test("run member route:reads.value works with and without language while enforcing route permissions", async () => {
  const host = await bootFans(fanWorld());
  try {
    const pea = await openMcpSession(host.baseUrl, {});
    const args = { read: "fans.roster", args: { target: DOC_KEY } };

    for (const req of [
      { member: "route:reads.value", input: args },
      { language: "ts", member: "route:reads.value", input: args },
      { language: "cs", member: "route:reads.value", input: args },
      { member: "route:reads.value", input: { body: args } },
    ]) {
      const reply = await pea.callTool("run", req);
      expect(reply.isError, reply.text).toBe(false);
      const rows = resOf<{ value: { rows: { unitId: number; portIndex: number }[] } }>(reply).value
        .rows;
      expect(rows[0]).toMatchObject(FAN_SCOPE.walk);
    }

    const writeBlocked = await pea.callTool("run", {
      member: "route:cells.edit",
      input: { product: "fans", edits: [], seen: [], meta: {} },
    });
    expect(writeBlocked.isError, writeBlocked.text).toBe(true);
    expect(writeBlocked.text).toContain("Host writes require commit");

    const unknownRoute = await pea.callTool("run", { member: "route:no.such.route" });
    expect(unknownRoute.isError, unknownRoute.text).toBe(true);
    expect(unknownRoute.text).toContain("Unknown Host route");

    await withMintedContext({ kind: "human", via: "local" }, async (token) => {
      const res = await fetch(`${host.baseUrl}/runs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: token,
        },
        body: JSON.stringify({ member: "route:reads.value", input: args }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        result?: { value?: { rows?: { unitId: number; portIndex: number }[] } };
      };
      expect(body.status).toBe("succeeded");
      expect(body.result?.value?.rows?.[0]).toMatchObject(FAN_SCOPE.walk);
    });
  } finally {
    await host.close();
  }
}, 60_000);

test("every call in calc-duct-pressure-drop works through /pe/mcp and no bundled skill teaches route:reads.value", async () => {
  for (const skill of bundledPeaSkills) {
    expect(skill.content, skill.name).not.toContain("route:reads.value");
    expect(skill.content, skill.name).not.toContain("route:captures.list");
  }

  const host = await bootFans(fanWorld());
  try {
    const pea = await openMcpSession(host.baseUrl, {});
    const run = (source: string, extra: Record<string, unknown> = {}) =>
      pea.callTool("run", { language: "ts", source, ...extra });

    const roster = await run(
      `import { host } from "@pe/sdk";
       export default () => host("reads.value", { body: { read: "fans.roster", args: { target: ${JSON.stringify(DOC_KEY)} } } });`,
    );
    expect(roster.isError, roster.text).toBe(false);
    const row = resOf<{
      value: { rows: { unitId: number; uniqueId: string; portIndex: number }[] };
    }>(roster).value.rows[0]!;
    expect(row).toMatchObject({
      unitId: FAN_SCOPE.walk.unitId,
      portIndex: FAN_SCOPE.walk.portIndex,
    });

    const code = `UniqueId:${row.uniqueId}#port:${row.portIndex}`;
    const launched = await run(
      `import { host } from "@pe/sdk";
       export default async () => {
         const { hostStart, ticket } = await host("places.get", {});
         return host("pages.launch", {
           body: {
             key: "route:fans.open",
             target: { kind: "document", key: ${JSON.stringify(DOC_KEY)} },
             input: { fan: { kind: "ids", ids: [${JSON.stringify(code)}], active: ${JSON.stringify(code)} } },
             opening: { hostStart, ticket, requestId: crypto.randomUUID() },
           },
         });
       };`,
      { mode: "commit" },
    );
    expect(launched.isError, launched.text).toBe(false);
    expect(launched.parsed.result).toMatchObject({ kind: "opened", place: { route: "fans" } });

    const overview = await run(
      `import { host } from "@pe/sdk";
       export default () => host("reads.value", { body: { read: "fans.calc-detail", args: { target: ${JSON.stringify(DOC_KEY)}, mode: "fan", unitId: ${row.unitId}, portIndex: ${row.portIndex} } } });`,
    );
    expect(overview.isError, overview.text).toBe(false);
    const { basis, next } = resOf<{ value: { basis: string; next: { inputs: unknown } } }>(
      overview,
    ).value;
    expect(basis).toBeTruthy();

    const inputs = await run(
      `import { host } from "@pe/sdk";
       export default () => host("reads.value", { body: { read: "fans.calc-detail", args: { target: ${JSON.stringify(DOC_KEY)}, mode: "fan", unitId: ${row.unitId}, portIndex: ${row.portIndex}, basis: ${JSON.stringify(basis)}, detail: ${JSON.stringify(next.inputs)} } } });`,
    );
    expect(inputs.isError, inputs.text).toBe(false);
    expect(resOf<{ value: { kind: string } }>(inputs).value.kind).toBe("inputs");

    const work = await run(
      `import { host } from "@pe/sdk";
       export default () => host("work.get", { params: { route: "fans" }, query: { target: ${JSON.stringify(DOC_KEY)} } });`,
    );
    expect(work.isError, work.text).toBe(false);
    const handle = resOf<{ handle: unknown }>(work).handle;

    const stagedIntent = await run(
      `import { host } from "@pe/sdk";
       export default (seen: unknown) => host("cells.edit", {
         body: {
           product: "fans",
           edits: [{ target: { at: "cell", product: "fans", cell: "writeIntent" }, value: { walk: { unitId: ${row.unitId}, portIndex: ${row.portIndex} } } }],
           seen: [seen],
           meta: { surface: { kind: "route", id: "fans" }, gestureId: crypto.randomUUID() },
         },
       });`,
      { mode: "commit", input: handle },
    );
    expect(stagedIntent.isError, stagedIntent.text).toBe(false);
    expect(stagedIntent.parsed.result).toMatchObject({ ok: true });

    const slug = "s1-lesson-" + randomUUID().slice(0, 8);
    const page = await run(
      `import { place } from "@pe/sdk";
       export default () => place.publishPage({ slug: ${JSON.stringify(slug)}, title: "Duct pressure budget", html: "<!doctype html><html><head><title>Duct pressure budget</title></head><body><p>0.43 in. wg</p></body></html>" });`,
      { mode: "commit", documentKey: DOC_KEY, sessionId: SESSION_ID },
    );
    expect(page.isError, page.text).toBe(false);
    const published = resOf<{ ok: boolean; slug: string; openUrl: string }>(page);
    expect(published).toMatchObject({ ok: true, slug });
    const card = await pea.callTool("find", { card: `page:@pages/${slug}` });
    expect(card.isError, card.text).toBe(false);
    expect(card.text).toContain("0.43 in. wg");
  } finally {
    await host.close();
  }
}, 60_000);

test("cells.edit asked: true succeeds for an in-app Pea thread and refuses external MCP callers until omitted", async () => {
  const host = await bootHost({
    exchange: () => jsonReply({}),
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-asked",
          turn: "turn-asked",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
  });
  try {
    const ext = await openMcpSession(host.baseUrl, {});
    const inApp = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
    const stageFlow = (
      session: Awaited<ReturnType<typeof openMcpSession>>,
      subject: string,
      value: number,
      asked?: true,
    ) =>
      session.callTool("run", {
        language: "ts",
        mode: "commit",
        source: `import { host } from "@pe/sdk";
          export default async () => {
            const work = await host("work.get", { params: { route: "fans" }, query: { target: ${JSON.stringify(DOC_KEY)} } });
            return host("cells.edit", {
              body: {
                product: "fans",
                ${asked ? "asked: true," : ""}
                edits: [{ target: { at: "cell", product: "fans", cell: "flows", subject: ${JSON.stringify(subject)} }, value: ${value} }],
                seen: [work.handle],
                meta: { surface: { kind: "route", id: "fans" }, gestureId: crypto.randomUUID() },
              },
            });
          };`,
      });

    const otherTerminal = "UniqueId:cccccccc-1111-2222-3333-444444444444-0000c003";
    const extAsked = await stageFlow(ext, TERMINAL, 150, true);
    expect(extAsked.isError, extAsked.text).toBe(false);
    expect(extAsked.parsed.result).toMatchObject({
      ok: false,
      cells: [expect.objectContaining({ reason: "Omit asked." })],
    });

    const extPlain = await stageFlow(ext, TERMINAL, 150);
    expect(extPlain.isError, extPlain.text).toBe(false);
    expect(extPlain.parsed.result).toMatchObject({ ok: true });

    const peaAsked = await stageFlow(inApp, otherTerminal, 175, true);
    expect(peaAsked.isError, peaAsked.text).toBe(false);
    expect(peaAsked.parsed.result).toMatchObject({ ok: true });

    const work = await inApp.callTool("run", {
      language: "ts",
      source: `import { host } from "@pe/sdk";
        export default () => host("work.get", { params: { route: "fans" }, query: { target: ${JSON.stringify(DOC_KEY)} } });`,
    });
    const flows = resOf<{ doc: { flows: Record<string, unknown> } }>(work).doc.flows;
    expect(flows[TERMINAL]).toMatchObject({
      edit: { value: 150, by: "device" },
    });
    expect(flows[otherTerminal]).toMatchObject({
      edit: { value: 175, by: "pea", asked: true },
    });
  } finally {
    await host.close();
  }
}, 60_000);

test("a full Places list gives Pea a working close call before retrying the page", async () => {
  const host = await bootFans(fanWorld());
  try {
    const pea = await openMcpSession(host.baseUrl, {});
    const result = await pea.callTool("run", {
      mode: "commit",
      source: `import {host} from "@pe/sdk";
      export default async () => {
        const open = async () => {
          const { hostStart, ticket } = await host("places.get", {});
          return host("pages.launch", {body: {
            key: "route:fans.open", target: {kind:"document",key:${JSON.stringify(DOC_KEY)}},
            input: {}, opening: {hostStart, ticket, requestId: crypto.randomUUID()}
          }});
        };
        for (let i=0;i<12;i++) {
          const {places,hostStart,ticket} = await host("places.get", {});
          if (places.length >= 12) break;
          const destination = places.length ? {copyOf:places[0].id} : {route:"schedules",document:${JSON.stringify(DOC_KEY)},work:null};
          const saved = await host("places.put", {body:{kind:"open-place",reads:{},hostStart,ticket,requestId:crypto.randomUUID(),destination}});
          if (saved.kind!=="place-saved") throw Error(JSON.stringify(saved));
        }
        const refusal = await open();
        const { places } = await host("places.get", {});
        if (refusal.next?.kind !== "use") return {refusal, count: places.length};
        const choices = JSON.parse(refusal.reason.split("\\n").at(-1));
        await host(refusal.next.target, choices[0].input);
        return {refusal, choices, ids:places.map(p=>p.id), reopened: (await open()).kind};
      }`,
    });
    expect(result.isError, result.text).toBe(false);
    const { refusal, choices, ids, reopened } = resOf(result);
    expect(refusal, JSON.stringify(refusal)).toMatchObject({
      code: "place-limit",
      next: { kind: "use", target: "places.put" },
    });
    expect(ids).toHaveLength(12);
    expect(choices.map((row: { input: { body: { id: string } } }) => row.input.body.id)).toEqual(
      ids,
    );
    expect(choices).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Sheet" })]));
    expect(reopened).toBe("opened");
    await withMintedContext({ kind: "human", via: "local" }, async (token) => {
      const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: token };
      const roster = await fetch(`${host.baseUrl}/pe/places`, { headers });
      const { hostStart, ticket } = (await roster.json()) as { hostStart: string; ticket: number };
      const response = await fetch(`${host.baseUrl}/pe/pages/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          key: "route:rooms.open",
          target: { kind: "document", key: DOC_KEY },
          input: {},
          opening: { hostStart, ticket, requestId: randomUUID() },
        }),
      });
      expect(await response.json()).toMatchObject({
        code: "place-limit",
        reason: "This machine keeps 12 Places. Close one first.",
        next: { kind: "again" },
      });
    });
  } finally {
    await host.close();
  }
}, 60_000);
