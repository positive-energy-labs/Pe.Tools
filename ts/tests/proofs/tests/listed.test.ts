import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, onTestFinished, test } from "vite-plus/test";
import { fakeSdk } from "../../isolated-home/fake-sdk.ts";
import { proofHost, untilListed } from "../src/host.ts";
import { withRevit } from "../src/with-revit.ts";
import { committedOp, openModel, openRevit, revitOf, sessionCensus } from "./simulated-sdk.ts";

const root = mkdtempSync(join(tmpdir(), "pe-listed-"));
const model = join(root, "a.rvt");
writeFileSync(model, "model");
const copy = join(root, "copy.rvt");
const opened = openModel({ path: copy, isDisposableCopy: true });
const session = openRevit(revitOf("l-1", process.pid), [], {
  disposable: true,
  hold: { id: "hold" },
});
const loaded = { identity: "0".repeat(64), assemblies: [] };
const code = { shell: loaded, generation: loaded };
const replies = (documents: (typeof opened)[]) => ({
  replies: {
    "sessions.list": sessionCensus([session]),
    "session.status": { result: session },
    "docs.list": { result: { documents } },
    "seat.dialogs": { result: { pid: process.pid, dialogs: [], elevatedWindowRefused: false } },
    "session.match": {
      result: {
        receipt: {
          session: { ...session, productId: "Pe.Tools" },
          hold: { id: "hold" },
          action: "reuse",
          why: "",
          differences: [],
          phases: {},
          built: code,
          loaded: { code, pinnedGenerations: [] },
          documentsClosed: [],
          evictedLaunchIds: [],
        },
      },
    },
    "session.release": { result: { launchId: "l-1", holdId: "hold", released: true, message: "" } },
    "op:docs.clone": committedOp({
      sourcePath: model,
      targetPath: copy,
      sha256Hex: createHash("sha256").update("model").digest("hex"),
    }),
    "op:docs.open": committedOp(opened),
    "op:docs.close": committedOp({ documentKeyId: opened.key.id, closed: true }),
  },
});
const sdk = fakeSdk(root);
process.env.PATH = sdk.path;
const stateRoot = join(root, "sdk");
const startupDirectory = join(stateRoot, "startup");
const record = { ...session, products: [], startupDirectory, journalPath: "", stateRoot };
for (const folder of ["sessions", "startup"])
  mkdirSync(join(stateRoot, folder), { recursive: true });
writeFileSync(join(stateRoot, "sessions", "l-1.session.json"), JSON.stringify(record));
process.env.PE_SDK_STATE_ROOT = stateRoot;
process.env.APPDATA = join(root, "appdata");

test("a proof starts only when its Host lists the document that Revit opened", async (context) => {
  sdk.say(replies([]));
  const late = expect
    .poll(() => sdk.asked().some((call) => call.includes('"docs.open"')), { timeout: 60_000 })
    .toBe(true)
    .then(() => delay(2_000))
    .then(() => sdk.say(replies([opened])));
  await withRevit({ year: 2026, model }, async ({ host, doc }) => {
    const { sessions } = await host.run("host.topology", {});
    expect(sessions.flatMap((each) => each.openDocuments ?? [])).toMatchObject([{ key: doc.key }]);
  })(context);
  await late;
});

test("a document that the Host does not list in time, or lists with another fence, stops the proof", async () => {
  onTestFinished(() => rmSync(root, { recursive: true }));
  sdk.say(replies([]));
  const instance = await startHostInstance({ web: false });
  onTestFinished(instance.stop);
  const signal = AbortSignal.timeout(60_000);
  const key = documentKeySchema.parse(opened.key.id);
  const fence = { incarnationId: "inc-1", openId: "2", keyEpoch: 0 };
  const wait = (stop = signal) => untilListed(instance, { key, fence }, copy, stop, 2_000);
  const refusal = (lists: string) => ({
    outcome: "infrastructure-error",
    message: `The Host did not list ${copy} in 2 s.\nOpened: ${JSON.stringify({ key, fence })}\nThe Host lists: ${lists}`,
  });
  await expect(wait()).rejects.toMatchObject(refusal("[]"));
  await expect(wait(AbortSignal.abort(Error("stopped")))).rejects.toThrow("stopped");

  sdk.say(replies([opened]));
  const host = proofHost(instance, signal);
  const listed = async () =>
    (await host.run("host.topology", {})).sessions.flatMap((s) => s.openDocuments ?? []);
  await expect.poll(listed, { timeout: 30_000 }).toHaveLength(1);
  const other = { key, fence: { ...fence, openId: "1" }, path: copy };
  await expect(wait()).rejects.toMatchObject(refusal(JSON.stringify([other])));
});
