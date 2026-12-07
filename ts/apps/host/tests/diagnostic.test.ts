import { stateTree } from "@pe/host-contracts/service-identity";
import { readCredential, releaseCredential, reveal } from "@pe/host-contracts/credential-read";
import { readServiceFile, serviceFilePath } from "@pe/host-contracts/pe-service";
import { Effect, References } from "effect";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { credentialsKind, readApsCredentials } from "../src/aps-auth.ts";
import { expect, expectTypeOf, test } from "vite-plus/test";
import {
  diagnosticLineWriter,
  diagnosticStdioCapture,
  redactDiagnosticLines,
  redactDiagnosticText,
  registerDiagnosticSecrets,
} from "@pe/agent-contracts/diagnostic-redaction";
import {
  catalogModelForAudit,
  makeEngineDiagnostics,
  setSendAuditSink,
  unknownEvidence,
  type FrameSink,
} from "../src/engine/diagnostic.ts";
import { gatewayHostForAudit } from "@pe/agent-contracts/gateway";
import { readingKey } from "@pe/agent-contracts";
import { resourceResponse } from "@pe/runtime";
import { LaneId } from "@pe/agent-contracts/pea-session";
import { captureLogs, effectTest, settle } from "./effect-test.ts";

test.each([false, true])(
  "oversized key marker still masks the body on both streams and in the file (split %s)",
  async (split) => {
    const chunks = [
      "a ".repeat(4200) + "-----BEGIN PRIVATE KEY-----\n",
      "fixture-late-pem-body\n",
      "-----END PRIVATE KEY-----\n",
      "done\n",
    ];
    const dir = await mkdtemp(join(tmpdir(), "pe-late-pem-"));
    try {
      const path = join(dir, "host.log");
      const append = (line: string) => appendFileSync(path, line);
      const stdout = diagnosticStdioCapture(append);
      const stderr = diagnosticStdioCapture(append);
      const input = split
        ? chunks.flatMap((chunk) => [chunk.slice(0, 8408), chunk.slice(8408)])
        : [chunks.join("")];
      for (const stream of [stdout, stderr]) {
        const result = input.map(stream.push).join("");
        expect(result).not.toContain("fixture-late-pem-body");
        expect(result).toContain("[redacted]\ndone\n");
      }
      expect(readFileSync(path, "utf8")).not.toContain("fixture-late-pem-body");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("reading fake APS credentials enrolls the client secret in log redaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-aps-diagnostic-"));
  try {
    const machine = stateFixture(dir);
    const file = credentialsKind.in(machine);
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(
      file.path,
      JSON.stringify({
        ApsWebClientId1: "fixture-client",
        ApsWebClientSecret1: "fake-aps-fixture-0000",
      }),
    );
    await settle(readApsCredentials("aps.auth.token", true, machine));
    expect(redactDiagnosticLines("APS error fake-aps-fixture-0000")).toBe("APS error [redacted]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "private key blocks are masked in fatal, captured and forwarded lines (split %s)",
  (split) => {
    const block = [
      "-----BEGIN RSA PRIVATE KEY-----\n",
      "fixture-private-body\n",
      "-----END RSA PRIVATE KEY-----\n",
    ];
    const captured: string[] = [];
    const tee = diagnosticStdioCapture((line) => captured.push(line));
    const forwarded = (split ? block : [block.join("")]).map(tee.push).join("");
    expect(captured.join("")).toBe("[redacted]\n");
    expect(forwarded).toBe("[redacted]\n");
    expect(redactDiagnosticLines(`Error: ${block.join("")}    at fixture`)).toBe(
      "Error: [redacted]\n    at fixture",
    );
  },
);

test("an unterminated private key flushes masked at the line bound", () => {
  const lines: string[] = [];
  const tee = diagnosticLineWriter((line) => lines.push(line));
  tee.push("-----BEGIN PRIVATE KEY-----\n" + "fixture-private-body\n".repeat(62));
  expect(lines).toEqual([]);
  tee.push("fixture-private-body\nfixture-private-tail\n");
  expect(lines).toEqual(["[redacted]\n"]);
  tee.flush();
  expect(lines).toEqual(["[redacted]\n"]);
});

test("the diagnostic text cap includes the truncation marker", () => {
  const input = "a ".repeat(6000);
  const output = redactDiagnosticText(input);
  expect(output.length).toBeLessThanOrEqual(8192);
  expect(output.endsWith("[truncated]")).toBe(true);
});

effectTest("event, debug and raw log lines mask encoded credentials already in memory", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const known = "aaaaabaaaaabaaaaabaaaa";
    const escaped = 'fixture-escaped"credential';
    const token = "sk-fake-unknown-encoding-marker";
    const percent = [...token].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    const forms = [
      known,
      JSON.stringify(escaped).slice(1, -1),
      percent,
      encodeURIComponent(percent),
      encodeURIComponent(escaped),
      encodeURIComponent(encodeURIComponent(escaped)),
      ...["", "x", "xy"].flatMap((prefix) =>
        ["base64", "base64url"].map((format) =>
          Buffer.from(`${prefix}${known}tail`).toString(format as "base64" | "base64url"),
        ),
      ),
    ];
    const forget = registerDiagnosticSecrets(() => [known, escaped, "abc"]);
    yield* Effect.addFinalizer(() => Effect.sync(forget));
    const diagnostics = makeEngineDiagnostics();
    const line = `Fixture 403 ${forms.join(" ")}`;
    yield* diagnostics.event("provider-diagnostic", { diagnostic: line });
    yield* diagnostics.log(line);
    const output = JSON.stringify(logs.lines);
    const raw = redactDiagnosticLines(`${line}\n    at fixture (source.ts:3:4)`);
    for (const value of forms) {
      expect(output.includes(value)).toBe(false);
      expect(raw.includes(value)).toBe(false);
    }
    expect(output).toContain("Fixture 403");
    expect(output).toContain("settings-debug");
    expect(raw).toContain("\n    at fixture (source.ts:3:4)");
    expect(redactDiagnosticText("abc remains")).toBe("abc remains");
  }).pipe(Effect.provide(logs.layer), Effect.provideService(References.MinimumLogLevel, "Debug"));
});

test("a one MiB adversarial Bearer field is redacted within 50 ms", () => {
  const input = `Bearer${" ".repeat(1024 * 1024 - 7)}x`;
  const start = performance.now();
  const output = redactDiagnosticText(input);
  const duration = performance.now() - start;
  expect(duration).toBeLessThan(50);
  expect(output.endsWith("[truncated]")).toBe(true);
  expect(output.length).toBeLessThan(8_300);
});

test("stdio redaction handles credentials split across writes", () => {
  const lines: string[] = [];
  const tee = diagnosticLineWriter((line) => lines.push(line));
  tee.push("Provider 403 api_key=fixture-");
  expect(lines).toEqual([]);
  tee.push("secret-part\nstack line");
  tee.flush();
  expect(lines).toEqual(["Provider 403 api_key=[redacted]\n", "stack line\n"]);
});

effectTest("each diagnostic writer projects credentials out before writing", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const audit: string[] = [];
    const frames: string[] = [];
    const diagnostics = makeEngineDiagnostics(
      () => [],
      (line) => void audit.push(line),
    );
    type AuditSink = NonNullable<Parameters<typeof setSendAuditSink>[0]>;
    expectTypeOf<string>().not.toExtend<Parameters<AuditSink>[0]>();
    expectTypeOf<string>().not.toExtend<Parameters<FrameSink>[0]>();
    expectTypeOf<{ event: string }>().not.toExtend<Parameters<AuditSink>[0]>();
    expectTypeOf<{ launchArgs: string[] }>().not.toExtend<Parameters<FrameSink>[0]>();

    const knownShape = "npm_FAKEaaaaaaaaaaaaaaaa";
    const entropy = "Az9Qb8Rc7Sd6Te5Uf4Vg3Wh2Xi1Yj0ZkLMN4";
    const pairValue = "fixture-pair-value";
    const classValue = "fixture-class-value";
    const codeValue = "fixture-code-value";
    const versionValue = "fixture-version-value";
    const cookieValue = "fixture-cookie-fragment";
    const launchValue = "fixture-launch-argument";
    const envValue = "fixture-environment-value";
    const markedValue = "fixture-marked-secret-value";
    const fakeId = "fixture-unresolved-id";
    const guid = "cfb273f5-1039-405f-b63a-32444383e8a6";
    const hash = "f3a667fa".repeat(8);
    const runId = `run:thread:${hash}:ordinal:1`;
    const urlModel = "https://catalog.test/fixture-model-path";
    const detail = `Provider returned 403 ${entropy} ${knownShape} api_key=${pairValue} ${guid} ${hash}`;
    yield* diagnostics.event("turn-failed", {
      diagnostic: detail,
      cause: "unclassified",
      failureClass: `credential: ${classValue}`,
      failureCode: JSON.stringify({ password: codeValue }),
      version: `token=${versionValue}`,
      setupId: fakeId,
      runId,
    });
    const model = catalogModelForAudit(urlModel, [{ model: urlModel }]);
    yield* diagnostics.send({
      phase: "attempt",
      billingScope: "whole-turn",
      attemptId: guid,
      sessionId: fakeId,
      messageId: hash,
      dispatchAt: 2,
      requested: {
        setupId: LaneId.make(fakeId),
        engine: "codex",
        routeKind: "gateway",
        payer: "gateway-key",
        model,
      },
      savedSetup: {
        source: "saved-settings",
        observedAt: 1,
        credential: unknownEvidence,
        destination: {
          source: "host-configured",
          kind: "gateway",
          host: gatewayHostForAudit(new URL(`https://${knownShape}.test/private`)),
          payer: "gateway-decides",
        },
      },
    });

    const write = (line: Parameters<FrameSink>[0]) => void frames.push(line);
    diagnostics.recordFrame(
      write,
      JSON.stringify({
        _tag: "Chunk",
        values: [
          {
            diagnostic: detail,
            note: `Cookie: thing=a; id=${cookieValue}`,
            launchArgs: ["--private", launchValue],
            environment: [
              { name: "APP_API_KEY", value: envValue },
              { name: "CUSTOM", value: markedValue, sensitive: true },
            ],
            baseUrl: "https://fixture.test:8443/fixture-model-path?private=fragment",
          },
        ],
      }),
    );
    diagnostics.recordFrame(write, '{"diagnostic":"unterminated');

    const log = JSON.stringify(logs.lines);
    const output = [log, ...audit, ...frames].join("\n");
    for (const fake of [
      knownShape,
      entropy,
      pairValue,
      classValue,
      codeValue,
      versionValue,
      cookieValue,
      launchValue,
      envValue,
      markedValue,
      fakeId,
      "fixture-model-path",
    ]) {
      expect(output.includes(fake)).toBe(false);
    }
    expect(log).toContain("Provider returned 403 [redacted]");
    expect(log).toContain(guid);
    expect(log).toContain(hash);
    expect(log).toContain(runId);
    expect(JSON.parse(audit[0]!.slice(4))).toMatchObject({
      attemptId: guid,
      messageId: hash,
      requested: { model: "other" },
      savedSetup: { destination: { host: "other" } },
    });
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!)).toMatchObject({
      _tag: "Chunk",
      values: [
        {
          diagnostic: expect.stringContaining("Provider returned 403 [redacted]"),
          launchArgs: "[redacted]",
          baseUrl: "https://fixture.test:8443",
        },
      ],
    });
    const transcript = JSON.stringify({ key: null, documentKey: "demo-document", hash });
    expect(diagnostics.signInOutput(transcript)).toBe(transcript);
  }).pipe(Effect.provide(logs.layer));
});

test.each([
  ["unknown cast", "fixture-forged-credential"],
  ["spread", { ...readCredential("fixture:diagnostic.test:0", () => "fixture-issued-credential") }],
  ["parsed JSON", JSON.parse('"fixture-parsed-credential"')],
])("reveal rejects a %s at runtime", (_source, forged) => {
  // Reflect simulates an untyped caller at the sink boundary.
  expect(() => Reflect.apply(reveal, undefined, [forged])).toThrow(TypeError);
});

test("reading a service file masks its shutdown credential in an unlabeled diagnostic", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-service-diagnostic-"));
  try {
    const path = serviceFilePath(dir, "fixture");
    const token = "fixture-service-credential";
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 3,
        instanceId: "fixture-service",
        processStartUtc: "2026-12-01T00:00:00Z",
        pid: 123,
        port: 9876,
        token,
      }),
    );
    const file = await readServiceFile(dir, "fixture");
    if (!file) throw new Error("The fixture service file did not decode.");
    expect(redactDiagnosticLines(`Service error ${token}`)).toBe("Service error [redacted]");
    expect(reveal(file.token)).toBe(token);
    expect(JSON.stringify(file)).not.toContain(token);
    await rm(path);
    expect(await readServiceFile(dir, "fixture")).toBeNull();
    expect(() => reveal(file.token)).toThrow(TypeError);
    expect(currentDiagnosticSecrets().has(token)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
import { currentDiagnosticSecrets } from "@pe/host-contracts/credential-read";
import { resolveKey } from "@pe/host-contracts/shared-keys";
test("rotating the local provider key keeps masking it and revokes the old handle", () => {
  const state = stateTree(join(tmpdir(), "fixture-provider-key"));
  const previous = "fixture-old-provider-rotation";
  const next = "fixture-new-provider-rotation";
  const old = resolveKey(previous, "openai.api-key", state);
  if ("refused" in old) throw new Error("The fixture key was refused");
  expect(currentDiagnosticSecrets().has(previous)).toBe(true);
  expect(resolveKey(next, "openai.api-key", state)).toHaveProperty("value");
  const current = currentDiagnosticSecrets();
  expect(current.has(previous)).toBe(true);
  expect(() => reveal(old.value)).toThrow(TypeError);
  expect(current.has(next)).toBe(true);
});

test("a nine-character admitted provider key is masked in unlabelled text", () => {
  const state = stateTree(join(tmpdir(), "fixture-short-provider-key"));
  const key = "R9v3mZ7qx";
  expect(resolveKey(key, "openai.api-key", state)).toHaveProperty("value");
  expect(redactDiagnosticText(`provider returned ${key}`)).toBe("provider returned [redacted]");
});

test("local web output preserves credential-shaped fields and the log masks them", async () => {
  const secret = "V4q9mT2sx";
  const unregistered = "sk-fixture-unregistered-case";
  readCredential("fixture:output-frame", () => secret);
  readCredential("fixture:protocol-name", () => "snapshot");
  const request = { kind: "machine" } as const;
  const value = {
    title: secret,
    assistant: { text: secret },
    tool: { title: secret, output: secret },
    plan: { steps: [secret] },
    unregistered,
  };
  const safe = "\n9v3mZ7qx";
  const url = new URL("http://fixture/pe/resources");
  url.searchParams.set("keys", JSON.stringify([request]));
  const response = resourceResponse(new Request(url), (_request, publish) => {
    publish({ kind: "snapshot", key: readingKey(request), value: { ...value, safe } });
    return () => {};
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Expected a reading stream");
  const output: string[] = [];
  const writer = diagnosticLineWriter((line) => output.push(line));
  try {
    const frame = new TextDecoder().decode((await reader.read()).value);
    releaseCredential("fixture:protocol-name");
    writer.push(JSON.stringify(value));
    releaseCredential("fixture:output-frame");
    writer.flush();
    expect(JSON.parse(frame.slice("data: ".length))).toMatchObject({
      kind: "snapshot",
      value: { ...value, safe },
    });
    expect(output.join("")).not.toContain(secret);
    expect(output.join("")).not.toContain(unregistered);
    expect(output.join("").match(/\[redacted\]/g)).toHaveLength(6);
  } finally {
    releaseCredential("fixture:output-frame");
    releaseCredential("fixture:protocol-name");
    await reader.cancel();
  }
});

test.each([false, true])(
  "the log writer masks a multiline credential with split writes = %s",
  (split) => {
    const value = "fixture-line-a\nfixture-line-b";
    readCredential("fixture:multiline", () => value);
    const output: string[] = [];
    const writer = diagnosticLineWriter((line) => output.push(line));
    if (split) writer.push("provider returned fixture-line-a\n");
    else writer.push(`provider returned ${value}`);
    releaseCredential("fixture:multiline");
    if (split) writer.push("fixture-line-b");
    writer.flush();
    expect(output.join("")).toBe("provider returned [redacted]\n");
  },
);

test("the log masks a longer multiline credential before its shorter prefix", () => {
  readCredential("fixture:overlap-short", () => "cat-on-table");
  readCredential("fixture:overlap-long", () => "cat-on-table\nlonger-fixture");
  const output: string[] = [];
  const writer = diagnosticLineWriter((line) => output.push(line));
  try {
    writer.push("provider returned cat-on-table\n");
    writer.push("longer-fixture\n");
    writer.flush();
    expect(output.join("")).toBe("provider returned [redacted]\n");
  } finally {
    releaseCredential("fixture:overlap-short");
    releaseCredential("fixture:overlap-long");
  }
});

test("a registered JSON number is masked as a string across log writes", () => {
  readCredential("fixture:log-number", () => "719284657");
  const output: string[] = [];
  const writer = diagnosticLineWriter((line) => output.push(line));
  try {
    writer.push('{"number":719');
    writer.push('284657,"status":"ok"}\n');
    expect(JSON.parse(output.join(""))).toEqual({ number: "[redacted]", status: "ok" });
  } finally {
    releaseCredential("fixture:log-number");
  }
});

test("a registered numeric substring leaves a longer JSON number intact", () => {
  const key = readCredential("fixture:log-number-substring", () => "719284657");
  const output: string[] = [];
  const writer = diagnosticLineWriter((line) => output.push(line));
  try {
    writer.push(
      '{"number":17192846570,"keyNumber":719284657,"apiKey":123456789,"text":"17192846570"}\n',
    );
    expect(JSON.parse(output.join(""))).toEqual({
      number: 17192846570,
      keyNumber: "[redacted]",
      apiKey: "[redacted]",
      text: "1[redacted]0",
    });
  } finally {
    releaseCredential("fixture:log-number-substring", key);
  }
});
