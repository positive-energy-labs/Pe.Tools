import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { actionReceiptSchema, capabilityActOutcomeSchema } from "@pe/agent-contracts";
import type { Effect as SdkEffect } from "@pe/host-contracts/pe-revit-contract";
import { originalProcess } from "./native-receipt-fixture.ts";
import { bootHost } from "./real-server.ts";
import { replayAnswer } from "./sdk-replay.ts";

const sdk = vi.hoisted(() => vi.fn<(args: readonly string[]) => string>());
vi.mock("../src/session-route.ts", async (original) => {
  const actual = await original<typeof import("../src/session-route.ts")>();
  return {
    ...actual,
    runPeRevitCli: (args: readonly string[]) =>
      process.env.PE_J5_PACKAGED_SDK === "1" &&
      args[0] === "doc" &&
      args[1] === "open" &&
      flag(args, "--deadline") === "1ms"
        ? actual.runPeRevitCli(args)
        : Effect.sync(() => sdk(args)),
  };
});

const sessionId = "j5-portable-fixture";
const workspace = resolve(import.meta.dirname, "../../..");
const flag = (argv: readonly string[], name: string) => argv[argv.indexOf(name) + 1];
const exec = promisify(execFile);

test("Pea surfaces the SDK's open deadline and can open another file on the same Host", async () => {
  const descriptor = "C:/fixture/j5.session.json";
  sdk.mockImplementation((args) => {
    const [family, verb, source] = args;
    if (family === "session" && verb === "list")
      return replayAnswer(args, {
        result: {
          state: "ok",
          sessions: [
            {
              case: "controlled-active",
              id: sessionId,
              process: originalProcess,
              bridge: { bridge: "ready", documents: [] },
              receipt: { receiptPath: descriptor },
            },
          ],
        },
      });
    if (family === "doc" && verb === "open") {
      const requestId = flag(args, "--request-id");
      if (args.includes("--deadline")) {
        const state = flag(args, "--deadline") === "1ms" ? "not-sent" : "sent-effect-unknown";
        return replayAnswer(args, {
          result: { state: "timed-out", requestId },
          effect: { state, name: "doc.open" } satisfies SdkEffect,
          exitCode: 1,
        });
      }
      return replayAnswer(args, { result: { state: "ok", requestId, document: { path: source } } });
    }
    return replayAnswer(args, { result: { state: "ok", documents: [] } });
  });

  const callerEnv = { ...process.env };
  const host = await bootHost();
  const call = async (key: string, input: unknown) => {
    const actionId = crypto.randomUUID();
    const request = join(host.home, actionId + ".json");
    await writeFile(request, JSON.stringify(input));
    const { stdout } = await exec(
      process.execPath,
      [
        "--import",
        "jiti/register",
        "apps/pea/src/main.ts",
        "host",
        "call",
        "--json",
        "--host",
        host.base,
        "--key",
        key,
        "--action-id",
        actionId,
        "--request-file",
        request,
      ],
      { cwd: workspace, env: { ...callerEnv, PE_CONTEXT: host.terminal } },
    );
    const parsed: unknown = JSON.parse(stdout);
    return parsed;
  };
  const open = async (file: string, deadline?: string) => {
    const source = join(host.home, file);
    await writeFile(source, "disposable fixture");
    const reply = capabilityActOutcomeSchema.parse(
      await call("instances.open", { source, into: { session: { id: sessionId } }, deadline }),
    );
    if (reply.kind !== "executed" || reply.result.kind !== "receipt")
      throw Error(JSON.stringify(reply));
    return reply.result.receipt;
  };
  try {
    const elapsed = await open("timed.rvt", "1ms");
    const step = elapsed.steps.at(-1);
    expect(step?.id).toEqual(expect.any(String));
    expect(elapsed, JSON.stringify(elapsed)).toMatchObject({
      key: "instances.open",
      state: "failed",
      status: 504,
      notDispatched: true,
      evidence: {
        result: {
          result: { state: "timed-out", requestId: step?.id },
          effect: { name: "doc.open", state: "not-sent" },
          contract: { sdkVersion: "0.1.0-beta.236" },
        },
      },
    });
    expect(step?.input).toMatchObject({
      argv: expect.arrayContaining([
        "--deadline",
        "1ms",
        "--expect-session",
        descriptor,
        "--expect-doc",
        "absent",
      ]),
    });
    const [readback] = actionReceiptSchema
      .array()
      .parse(await call("http:actions.read", { query: { id: elapsed.id } }));
    expect(readback).toEqual(elapsed);
    if (process.env.PE_J5_PACKAGED_SDK === "1") {
      expect(elapsed).toMatchObject({
        evidence: {
          result: { binary: { informationalVersion: expect.stringContaining("0.1.0-beta.236+") } },
        },
      });
    }

    const recovered = await open("recovery.rvt");
    expect(recovered).toMatchObject({ state: "succeeded", result: { document: { state: "ok" } } });
    expect(
      sdk.mock.calls.find(([args]) => args[1] === "open" && args[2]?.endsWith("recovery.rvt"))?.[0],
    ).not.toContain("--deadline");

    const uncertain = await open("uncertain.rvt", "2ms");
    expect(uncertain).toMatchObject({
      state: "unknown",
      evidence: {
        result: {
          result: { state: "timed-out" },
          effect: { name: "doc.open", state: "sent-effect-unknown" },
        },
      },
    });
    if (process.env.PE_OFFLOAD_DIR)
      await writeFile(
        join(process.env.PE_OFFLOAD_DIR, "j5-public-receipts.json"),
        JSON.stringify({ elapsed, recovered, uncertain }, null, 2),
      );
  } finally {
    await host.close();
  }
}, 45_000);
