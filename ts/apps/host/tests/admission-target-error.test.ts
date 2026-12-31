import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { readPeError } from "@pe/host-contracts/pe-api";
import { expect, test } from "vite-plus/test";
import {
  admissionTargetMessage,
  parseActionAdmission,
  readTargetMessage,
} from "../src/admission-target-error.ts";
import { mintContext } from "../src/page-identity.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";

test("missing or malformed target produces a single-line actionable error with required or caller inputs", () => {
  for (const [key, expected] of [
    ["family.build", ['{ kind: "session", session', "actions.admit", '"specPath":"<specPath>"']],
    [
      "family.look",
      ["read operation", "operation.call", "open family document", '"outDir":"<outDir>"'],
    ],
    [
      "family.loadTest",
      ["read operation", "operation.call", "open family document", '"outDir":"<outDir>"'],
    ],
    ["work.start", ['{ kind: "host" }', "actions.admit"]],
    ["family.open", ['{ kind: "document", key:', "open project document"]],
    [
      "settings.schema",
      ["read operation", "operation.call", "an open document", '"schemaUrl":"<schemaUrl>"'],
    ],
    ["scripting.execute", ['{ kind: "document", key:', "(open document from find())"]],
  ] as const) {
    let message = "";
    try {
      parseActionAdmission({ id: "a1", key, input: {} });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message, key).not.toBe("");
    expect(message.includes("\n"), `${key}: ${message}`).toBe(false);
    expect(message, key).not.toMatch(/invalid_union|open open document/);
    for (const needle of expected) expect(message, `${key} -> ${needle}`).toContain(needle);
  }
  const schemaRead = readTargetMessage("settings.schema", "document");
  expect(schemaRead).toContain("an open document");
  expect(schemaRead).not.toContain("open open document");
  expect(admissionTargetMessage("host.shell.open")).toContain('{ kind: "host" }');
});

test("live Host refuses missing/wrong target on /actions and /call preserving caller input", async () => {
  const host = await bootHost({
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body ?? "{}") as {
        requestId: string;
        key: string;
      };
      return jsonReply({ requestId, key, verdict: "ok", result: {} });
    },
  });
  try {
    const headers = {
      "content-type": "application/json",
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      [HOST_CONTEXT_HEADER]: reveal(mintContext({ kind: "human", via: "local" })),
    };
    const post = (path: string, body: unknown) =>
      fetch(host.baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });

    const noTarget = await post("/actions", {
      id: crypto.randomUUID(),
      key: "family.build",
      input: { specPath: "C:/tmp/a.json" },
    });
    expect(noTarget.status).toBe(400);
    const noTargetErr = await readPeError(noTarget);
    expect(noTargetErr.message).toContain('{ kind: "session", session');
    expect(noTargetErr.message).toContain('"specPath":"C:/tmp/a.json"');
    expect(noTargetErr.message.includes("\n")).toBe(false);

    const wrongTarget = await post("/actions", {
      id: crypto.randomUUID(),
      key: "family.build",
      target: { kind: "host" },
      input: { specPath: "C:/tmp/a.json" },
    });
    expect(wrongTarget.status).toBeGreaterThanOrEqual(400);
    const wrongTargetErr = await readPeError(wrongTarget);
    expect(wrongTargetErr.message).toContain('{ kind: "session", session');
    expect(wrongTargetErr.message).toContain('"specPath":"C:/tmp/a.json"');

    const readOnAdmit = await post("/actions", {
      id: crypto.randomUUID(),
      key: "family.loadTest",
      target: { kind: "document", key: DOC_KEY },
      input: { outDir: "C:/tmp/out" },
    });
    expect(readOnAdmit.status).toBeGreaterThanOrEqual(400);
    const readOnAdmitErr = await readPeError(readOnAdmit);
    expect(readOnAdmitErr.message).toContain("operation.call");
    expect(readOnAdmitErr.message).toContain("open family document");
    expect(readOnAdmitErr.message).toContain('"outDir":"C:/tmp/out"');

    const callNoDoc = await post("/call", {
      key: "family.loadTest",
      request: { outDir: "C:/tmp/out" },
    });
    expect(callNoDoc.status).toBe(409);
    const callNoDocErr = await readPeError(callNoDoc);
    expect(callNoDocErr.message).toContain("family.loadTest");
    expect(callNoDocErr.message).toContain("open family document");
    expect(callNoDocErr.message).toContain('"outDir":"C:/tmp/out"');
  } finally {
    await host.close();
  }
}, 60_000);
