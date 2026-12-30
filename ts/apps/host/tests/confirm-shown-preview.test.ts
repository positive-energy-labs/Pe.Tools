import { actionSource, runAction } from "./run-helpers.ts";
import { bindWork } from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { computeWriteSeal, sealDiff } from "@pe/host-core";
import { PeaCliCommands } from "@pe/mcps";
import { regionCode } from "@pe/rooms/product";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { DOC_FENCE, DOC_KEY, rawHttp, SESSION_ID } from "./action-host.ts";
import { bootNames, BOTH, HALL, KITCHEN } from "./confirm-shown-preview-world.ts";
import { settle } from "./effect-test.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";

type Host = Awaited<ReturnType<typeof bootNames>>;
type Sender = (key: string, input: object) => Promise<string>;

const byPea = async (host: Host): Promise<Sender> => {
  const pea = await host.pea();
  return async (key, input) => (await runAction(pea, key, input)).text;
};
const byCommandLine = async (host: Host): Promise<Sender> => {
  const cli = new PeaCliCommands({ hostBaseUrl: host.baseUrl });
  return async (key, input) => {
    const caller = mintContext({ kind: "human", via: "cli" });
    const said: string[] = [];
    const previousContext = process.env[HOST_CONTEXT_VARIABLE];
    const originalLog = console.log;
    process.env[HOST_CONTEXT_VARIABLE] = reveal(caller);
    console.log = (...args: unknown[]) => {
      said.push(args.map(String).join(" "));
    };
    try {
      await cli.commands().run.run!({
        positionals: [],
        values: {
          mode: "commit",
          source: actionSource,
          input: JSON.stringify({
            id: randomUUID(),
            key,
            target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
            input,
          }),
        },
      } as never);
    } catch (error) {
      said.push(error instanceof Error ? error.message : String(error));
    } finally {
      console.log = originalLog;
      if (previousContext === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = previousContext;
      retireContext(caller);
    }
    return said.at(-1) ?? "";
  };
};
const byBrowserTab = async (host: Host): Promise<Sender> => {
  return async (key, input) => {
    const caller = mintContext({ kind: "human", via: "local" });
    try {
      const id = randomUUID();
      const sent = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
          [HOST_CONTEXT_HEADER]: reveal(caller),
        },
        body: JSON.stringify({
          id,
          key,
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input,
        }),
      });
      if (sent.status !== 202 && sent.status !== 200) return sent.text;
      return JSON.stringify(await settle(host.journal.wait(id)));
    } finally {
      retireContext(caller);
    }
  };
};

async function planThenApply(
  sender: (host: Host) => Promise<Sender>,
  mode: "without-id" | "with-id",
) {
  const host = await bootNames();
  try {
    const send = await sender(host);
    const work = await host.work("rooms");
    const planned = await send("sheet.plan", { work });
    const [plan] = await host.receipts("sheet.plan");
    const applied = await send(
      "sheet.apply",
      mode === "with-id" ? { work, previewRef: plan!.id } : { work },
    );
    const [applyReceipt] = await host.receipts("sheet.apply");
    const seen = {
      planNamesItsId: planned.includes(`"id":"${plan!.id}"`) || planned.includes(`"${plan!.id}"`),
      planCells: await host.cellsOf(plan!.id),
      written: host.written(),
      staged: await host.staged(),
      applyState: applyReceipt?.state ?? "refused",
    };
    if (applyReceipt) expect(applyReceipt.previewRef).toBe(plan!.id);
    return { ...seen, applied };
  } finally {
    await host.close();
  }
}

const senders = [
  ["Pea", byPea],
  ["the command line", byCommandLine],
  ["a browser tab", byBrowserTab],
] as const;

test.for(senders)("the answer to a plan by %s names the plan's ID", async ([, sender]) => {
  expect(await planThenApply(sender, "without-id")).toMatchObject({
    planNamesItsId: true,
    planCells: [KITCHEN],
  });
});

test.for(senders)(
  "an apply by %s that names no preview is refused and writes nothing",
  async ([, sender]) => {
    const { applied, written, staged } = await planThenApply(sender, "without-id");
    expect({ written, staged }).toEqual({ written: [], staged: BOTH });
    expect(applied).toMatch(/preview\.missing/);
  },
);

test.for(senders)(
  "an apply by %s that names the plan's previewRef succeeds and writes only the planned cell",
  async ([, sender]) => {
    expect(await planThenApply(sender, "with-id")).toMatchObject({
      planNamesItsId: true,
      planCells: [KITCHEN],
      written: [[KITCHEN]],
      staged: [regionCode(HALL)],
      applyState: "succeeded",
    });
  },
);

const sealFixture = (
  input: Record<string, unknown>,
  caller: { readonly kind: "human"; readonly via: "local" | "cli" } = {
    kind: "human",
    via: "local",
  },
) =>
  computeWriteSeal({
    caller,
    request: { regions: [{ uniqueId: KITCHEN, name: "Kitchen 1" }] },
    input,
    work: { key: bindWork("rooms", DOC_KEY), revision: 1 },
    incarnation: { host: "host-1", target: DOC_KEY },
    documentMark: {
      key: DOC_KEY,
      fence: DOC_FENCE,
      source: DOC_KEY,
      changeRevision: 1,
      connection: "conn-1",
    },
    consumed: [],
    evidence: { refused: [] },
  });

test("computeWriteSeal ignores caller differences and detects real input changes", () => {
  const work = { key: bindWork("rooms", DOC_KEY), revision: 1 };
  const fromLocal = sealFixture({ work }, { kind: "human", via: "local" });
  const fromCli = sealFixture({ work }, { kind: "human", via: "cli" });
  const changed = sealFixture({ work: { ...work, revision: 2 } }, { kind: "human", via: "local" });
  expect(sealDiff(fromLocal, fromCli)).toEqual([]);
  expect(sealDiff(fromLocal, changed)).toEqual(["dependencies"]);
});

test("computeWriteSeal gives the same seal for the same input with and without previewRef", () => {
  const work = { key: bindWork("rooms", DOC_KEY), revision: 1 };
  const withoutRef = sealFixture({ work });
  const withRef = sealFixture({ work, previewRef: "plan-receipt-1" });
  expect(sealDiff(withoutRef, withRef)).toEqual([]);
});

test("a second preview between the two steps of Put back does not change what goes back", async () => {
  const world = fanWorld();
  const host = await bootFans(world);
  try {
    await host.write(120);
    const values = await host.written();
    const back = await host.putBack([values[1]!], async () => {
      world.live.equipment = 0.4;
      await host.documentChanged(3);
      const second = await host.peaActs("fans.plan-put-back", await host.workInput());
      expect(second.state, second.error).toBe("succeeded");
    });
    expect(back).toMatchObject({
      state: "refused",
      error: expect.stringContaining("preview.stale"),
    });
    expect(world.held).toEqual({ equipment: 0.4, "equipment-flow": 120 });
  } finally {
    await host.close();
  }
});

test("Pea gets the refused and committed room targets on the same receipt", async () => {
  const { applied } = await planThenApply(byPea, "with-id");
  expect(JSON.parse(applied)).toMatchObject({
    status: "succeeded",
    result: {
      targets: expect.arrayContaining([
        { path: ["name", regionCode(KITCHEN), "edit"], state: "committed" },
        { path: ["name", regionCode(HALL), "edit"], state: "refused" },
      ]),
    },
  });
});
