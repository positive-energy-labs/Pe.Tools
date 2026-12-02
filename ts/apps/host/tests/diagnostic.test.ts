import { Effect } from "effect";
import { expect, expectTypeOf } from "vite-plus/test";
import {
  catalogModelForAudit,
  makeEngineDiagnostics,
  setSendAuditSink,
  unknownEvidence,
  type FrameSink,
} from "../src/engine/diagnostic.ts";
import { gatewayHostForAudit } from "@pe/agent-contracts/gateway";
import { LaneId } from "@pe/agent-contracts/pea-session";
import { captureLogs, effectTest } from "./effect-test.ts";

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
    expect(diagnostics.redact(transcript)).toBe(transcript);
  }).pipe(Effect.provide(logs.layer));
});
