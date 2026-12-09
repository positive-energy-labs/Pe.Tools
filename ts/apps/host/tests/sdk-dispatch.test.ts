import { expect, test } from "vite-plus/test";
import { bindActionDispatch } from "../src/action-dispatch.ts";
import { StepFailure } from "@pe/host-internal/command-executor";
import { sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { dispatchSdk, namedSdkSession, SDK_REQUEST_ID } from "../src/sdk-dispatch.ts";
import { replay } from "./sdk-replay.ts";
import { withFakeSdkCli } from "./sdk-cli-fixture.ts";

test.each([
  {
    name: "supervisor refusal before any leg",
    argv: ["session", "stop"],
    state: "refused",
    legs: [],
    code: "op.stale-expectation",
    outcome: "refused",
    markers: 0,
  },
  {
    name: "supervisor refusal after an effect leg",
    argv: ["session", "stop"],
    state: "refused",
    legs: [{ name: "stop", status: "ok", detail: null, observedAtUtc: "2026-10-14T05:00:13Z" }],
    code: "op.stale-expectation",
    outcome: "failed",
    status: 409,
    markers: 1,
  },
  {
    name: "supervisor failure",
    argv: ["session", "stop"],
    state: "failed",
    legs: [],
    code: "op.failed",
    outcome: "failed",
    status: 502,
    markers: 1,
  },
  {
    name: "native document refusal",
    argv: ["doc", "save"],
    state: "refused",
    legs: [],
    code: "doc.refused",
    outcome: "refused",
    status: 409,
    markers: 0,
  },
  {
    name: "native failure",
    argv: ["doc", "save"],
    state: "failed",
    legs: [],
    code: "op.failed",
    outcome: "failed",
    status: 502,
    markers: 1,
  },
  {
    name: "native cancellation",
    argv: ["doc", "save"],
    state: "cancelled",
    legs: [],
    code: "op.cancelled",
    outcome: "cancelled",
    status: 499,
    markers: 1,
  },
])(
  "SDK boundary distinguishes $name",
  async ({ argv, state, legs, code, outcome, status, markers }) => {
    const id = crypto.randomUUID();
    let marked = 0;
    const release = bindActionDispatch(id, {
      refusal: () => null,
      validate: async () => null,
      dispatched: async () => {
        marked++;
      },
    });
    try {
      const error = await withFakeSdkCli(
        async (actual) => {
          expect(actual.at(-1)).toBe(id);
          return replay(argv[0] === "session" ? "session-stop" : "doc-save", {
            result:
              argv[0] === "session" ? { state, requestId: id, legs } : { state, requestId: id },
            diagnostics: [{ code, data: null, detail: "SDK outcome", fix: null }],
          });
        },
        () => dispatchSdk({ argv: [...argv, "--request-id", SDK_REQUEST_ID] }, id),
      ).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(StepFailure);
      expect(error).toMatchObject({ outcome, ...(status ? { status } : {}) });
      expect(marked).toBe(markers);
    } finally {
      release();
    }
  },
);

test("lost SDK transport does not invent either dispatch or a no-effect refusal", async () => {
  const id = crypto.randomUUID();
  let marked = 0;
  const release = bindActionDispatch(id, {
    refusal: () => null,
    validate: async () => null,
    dispatched: async () => {
      marked++;
    },
  });
  try {
    await expect(
      withFakeSdkCli(
        async () => {
          throw Error("SDK child completion was lost");
        },
        () => dispatchSdk({ argv: ["session", "start"] }, id),
      ),
    ).rejects.toThrow("SDK child completion was lost");
    expect(marked).toBe(0);
  } finally {
    release();
  }
});

test.each([
  { kind: "cancelled" as const, reason: "rejected by you", status: 499 },
  { kind: "refused" as const, reason: "The cancel option changed", status: 409 },
  { kind: "refused" as const, reason: "Consumed input changed", status: 409 },
])(
  "SDK checkpoint $status blocks the process call before it starts",
  async ({ kind, reason, status }) => {
    const id = crypto.randomUUID();
    let entered = false;
    const release = bindActionDispatch(id, {
      refusal: () => ({ kind, message: reason }),
      validate: async () => ({ kind, message: reason }),
      dispatched: async () => {
        throw Error("Must not mark a planned call");
      },
    });
    try {
      await expect(
        withFakeSdkCli(
          async () => {
            entered = true;
            throw Error("Must not enter the SDK");
          },
          () => dispatchSdk({ argv: ["session", "start"] }, id),
        ),
      ).rejects.toMatchObject({ outcome: "refused", status, message: reason });
      expect(entered).toBe(false);
    } finally {
      release();
    }
  },
);

test("start recovery reads one exact SDK session name and ignores document fences", async () => {
  const valid = JSON.parse(replay("session-list"));
  const [row] = valid.result.sessions;
  valid.result.sessions = [row];
  row.bridge.documents[0].fence = { IncarnationId: "instance", OpenId: "open", KeyEpoch: 0 };
  const read = async (args: readonly string[]) => {
    expect(args).toEqual(sessionListArgv({ id: "acc-r1" }));
    return JSON.stringify(valid);
  };
  await withFakeSdkCli(read, async () => {
    expect(await namedSdkSession("acc-r1")).toMatchObject({
      case: "controlled-active",
      id: "acc-r1",
      process: row.process,
      receipt: { receiptPath: row.receipt.receiptPath },
    });
    valid.result.sessions = [{ ...row, case: "stopped-receipt" }];
    await expect(namedSdkSession("acc-r1")).resolves.toMatchObject({
      case: "stopped-receipt",
      receipt: { receiptPath: row.receipt.receiptPath },
    });
    for (const sessions of [[row, row], [{ ...row, id: "another" }], [{ ...row, process: {} }]]) {
      valid.result.sessions = sessions;
      await expect(namedSdkSession("acc-r1")).rejects.toThrow(
        "The SDK does not name one session 'acc-r1'",
      );
    }
    valid.result = null;
    valid.diagnostics = [
      { code: "session.row-unreadable", data: null, detail: "read failed", fix: null },
    ];
    await expect(namedSdkSession("acc-r1")).rejects.toThrow(
      "The SDK does not name one session 'acc-r1'",
    );
    valid.exitCode = 3;
    valid.diagnostics[0].code = "session.no-match";
    await expect(namedSdkSession("acc-r1")).resolves.toBeNull();
  });
});

// K1c: the readable "already has a session" message answers only a start that expected no session row.
test.each([
  {
    name: "a fresh start beside a live session",
    input: { expectSession: "absent" },
    detail: "expected no session row, but 'dev' exists. Nothing was dispatched.",
    readable: true,
  },
  {
    name: "an adoption start",
    input: {},
    detail: "expected no session row, but 'dev' exists. Nothing was dispatched.",
    readable: false,
  },
  {
    name: "a recorded-session expectation",
    input: { expectSession: "C:/receipts/dev.json" },
    detail: "expected the recorded session, but no matching row exists. Nothing was dispatched.",
    readable: false,
  },
])(
  "a stale start expectation reads plainly only for $name",
  async ({ input, detail, readable }) => {
    const id = crypto.randomUUID();
    const release = bindActionDispatch(id, {
      refusal: () => null,
      validate: async () => null,
      dispatched: async () => {},
    });
    try {
      const error = await withFakeSdkCli(
        () =>
          replay("session-start", {
            result: { state: "refused", requestId: id, legs: [] },
            diagnostics: [{ code: "op.stale-expectation", data: null, detail, fix: null }],
          }),
        () =>
          dispatchSdk(
            {
              ...input,
              argv: [
                "session",
                "start",
                "--year",
                "2025",
                "--request-id",
                SDK_REQUEST_ID,
                "--json",
              ],
            },
            id,
          ),
      ).catch((error: unknown) => error);
      expect(error).toMatchObject({ outcome: "refused" });
      expect((error as Error).message).toBe(
        readable
          ? `Revit 2025 already has a session, so nothing was started. Use that session or stop it first. (op.stale-expectation: ${detail})`
          : `op.stale-expectation: ${detail}`,
      );
    } finally {
      release();
    }
  },
);
