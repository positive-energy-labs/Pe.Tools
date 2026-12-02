import { updateFixture } from "./storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import type { Envelope, UpdatePlan, UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";

import {
  createUpdateReader,
  UpdateReader,
  type UpdateRunner,
  type UpdateFact,
} from "../src/update-reader.ts";
import { HostLifecycle } from "../src/host-lifecycle.ts";
import { updateRoutes } from "../src/update-route.ts";
import { sdkBinary, sdkCommand } from "./sdk-replay.ts";

vi.mock("../src/host-ownership.ts", async (original) => {
  const real = await original<typeof import("../src/host-ownership.ts")>();
  return { ...real, hostOwnership: { ...real.hostOwnership, lane: "installed" } };
});

const plan: UpdatePlan = {
  installedRoot: "C:/installed-Pe.Tools",
  planId: "a64fc2d5-49ee-4ca5-9861-e1a050ae62cb",
  observedAtUtc: "2026-10-09T00:00:00Z",
  product: "Pe.Tools",
  current: "0.7.0",
  latest: "0.8.0",
  available: true,
  feed: "test-feed",
  msi: { name: "Pe.Tools.msi", digest: "sha256:digest", size: 42, url: "https://example.test/msi" },
  quiet: true,
  revits: [],
  blockers: [],
  effects: { close: [], reopen: ["C:/saved.rvt"], restartYears: [2025] },
};
const envelope = (result: unknown, exitCode = 0): Envelope<unknown> => ({
  result,
  exitCode,
  diagnostics: [],
  resolved: null,
  binary: sdkBinary,
  command: sdkCommand,
  nextSteps: [],
  guide: "update",
  related: [],
});
const receipt = (requestId: string, state = "running"): UpdateReceipt => ({
  requestId,
  state,
  planId: plan.planId,
  receiptPath: "exact.receipt.json",
  reopen: ["C:/saved.rvt"],
  restartYears: [2025],
  stub: null,
  legs: [
    {
      name: state === "ok" ? "done" : "handoff",
      status: "ok",
      observedAtUtc: "2026-10-09T00:00:01Z",
      detail: "confirmed leg",
      exitCode: null,
    },
  ],
});
const recovered = (value: UpdateReceipt) =>
  envelope(
    {
      requestId: value.requestId,
      state: value.state,
      receipt: {},
      response: {
        key: "update.apply",
        requestId: value.requestId,
        verdict: value.state,
        result: value,
      },
    },
    value.state === "running" ? 4 : 0,
  );

const MANIFEST = "C:/Users/x/AppData/Local/Positive Energy/Pe.Tools/product.payloads.json";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pe-update-reader-"));
  const path = join(dir, "host-update.json");
  const calls: { args: string[]; detached: boolean }[] = [];
  let confirmed: UpdateReceipt | null = null;
  const run: UpdateRunner = vi.fn(async (args, detached = false) => {
    calls.push({ args, detached });
    if (args[0] === "update" && args[1] === "check") {
      // The installed root resolves from the manifest; without it the SDK says update.not-installed.
      expect(args).toEqual(["update", "check", "--manifest", MANIFEST, "--json"]);
      return envelope(plan);
    }
    if (args[0] === "op") {
      if (!confirmed) throw Error("successor not answering");
      expect(args).toEqual(["op", "result", confirmed.requestId, "--json"]);
      return recovered(confirmed);
    }
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(args).toContain(saved.requestId);
    expect(saved.planId).toBe(plan.planId);
    confirmed = receipt(saved.requestId);
    return envelope(confirmed, 4);
  });
  const facts: UpdateFact[] = [];
  const make = (runner = run) =>
    createUpdateReader({
      file: updateFixture(path),
      run: runner,
      installed: true,
      pid: 123,
      manifest: MANIFEST,
      fact: (fact) => facts.push(fact),
    });
  return {
    dir,
    path,
    calls,
    facts,
    run,
    make,
    reader: make(),
    confirm: (next: UpdateReceipt | null) => {
      confirmed = next;
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

/** The lifecycle service the update routes need; one island for every test in this file. */
const hostLifecycle = () =>
  // effect-edge: island, phase 5
  Effect.runPromise(
    Effect.gen(function* () {
      return {
        latch: yield* Deferred.make<void>(),
        handle: yield* Deferred.make<ServiceHostHandle>(),
      };
    }),
  );

test("GET carries the full validated plan, POST returns persisted request and receipt evidence", async () => {
  const f = await fixture();
  const lifecycle = await hostLifecycle();
  const web = HttpRouter.toWebHandler(
    updateRoutes.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(UpdateReader, f.reader),
          Layer.succeed(HostLifecycle, lifecycle),
        ),
      ),
    ),
    { disableLogger: true },
  );
  const post = (body: unknown) =>
    web.handler(
      new Request("http://host/host/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      Context.empty() as never,
    );
  try {
    const read = await web.handler(
      new Request("http://host/host/update"),
      Context.empty() as never,
    );
    const body = await read.json();
    expect(body.plan).toEqual(plan);
    expect(body.plan.effects.reopen).toEqual(["C:/saved.rvt"]);
    expect((await post({})).status).toBe(400);
    expect((await post({ planId: "not-a-uuid" })).status).toBe(400);
    const admitted = await post({ planId: plan.planId });
    expect(admitted.status).toBe(202);
    const evidence = await admitted.json();
    const saved = JSON.parse(await readFile(f.path, "utf8"));
    expect(evidence).toMatchObject({
      accepted: true,
      planId: plan.planId,
      requestId: saved.requestId,
      receiptPath: "exact.receipt.json",
      receipt: saved.receipt,
    });
    const duplicate = await post({ planId: plan.planId });
    expect((await duplicate.json()).requestId).toBe(saved.requestId);
    expect(f.calls.filter(({ args }) => args[1] === "apply")).toHaveLength(1);
    expect(f.calls.find(({ args }) => args[1] === "apply")).toEqual({
      args: [
        "update",
        "apply",
        plan.planId,
        "--manifest",
        MANIFEST,
        "--request-id",
        saved.requestId,
        "--wait-pid",
        "123",
        "--json",
      ],
      detached: true,
    });
    f.confirm(receipt(saved.requestId, "refused"));
    await f.reader.refresh(false);
    const refusal = await post({ planId: plan.planId });
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({ accepted: false, requestId: saved.requestId });
  } finally {
    await web.dispose();
    await f.close();
  }
});

test("lost acknowledgement recovers exactly the admitted id and never applies twice", async () => {
  const f = await fixture();
  try {
    const lost: UpdateRunner = async (args, detached) => {
      const answer = await f.run(args, detached);
      if (args[1] === "apply") throw Error("ack lost after effects");
      return answer;
    };
    const reader = f.make(lost);
    const [first, second] = await Promise.all([
      reader.apply(plan.planId),
      reader.apply(plan.planId),
    ]);
    expect(first.requestId).toBe(second.requestId);
    expect(first.receipt?.state).toBe("running");
    expect(first.receiptLeg.error).toBeNull();
    expect(f.calls.filter(({ args }) => args[1] === "apply")).toHaveLength(1);
    expect(f.calls.filter(({ args }) => args[0] === "op")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("successor keeps last confirmed handoff through disconnect and confirms completion only by receipt", async () => {
  const f = await fixture();
  try {
    await f.reader.refresh();
    f.facts.length = 0;
    const admitted = await f.reader.apply(plan.planId);
    expect(f.facts).toEqual([]);
    const original = admitted.receipt!;
    f.confirm(null);
    const successor = f.make();
    const disconnected = await successor.refresh();
    expect(disconnected.requestId).toBe(admitted.requestId);
    expect(disconnected.receipt).toEqual(original);
    expect(disconnected.receipt?.state).toBe("running");
    expect(disconnected.receiptLeg.observedAtUtc).toBe(admitted.receiptLeg.observedAtUtc);
    expect(disconnected.receiptLeg.error).toContain("successor not answering");
    f.confirm(receipt(admitted.requestId!, "ok"));
    const confirmed = await successor.refresh();
    expect(confirmed.receipt?.state).toBe("ok");
    expect(confirmed.receipt?.legs.at(-1)?.name).toBe("done");
    await successor.refresh();
    expect(f.facts).toEqual([
      {
        kind: "settled",
        requestId: admitted.requestId,
        state: "ok",
        version: "0.8.0",
        detail: "confirmed leg",
        automatic: false,
        failedLeg: null,
        exitCode: null,
      },
    ]);
    // A new host repeats the fact to close the persist/intake crash window; journal dedupes by id.
    await f.make().refresh();
    expect(f.facts).toHaveLength(2);
    expect(f.facts[1]).toEqual(f.facts[0]);
    await successor.apply(plan.planId);
    expect(f.calls.filter(({ args }) => args[1] === "apply")).toHaveLength(1);
    expect(f.calls.some(({ args }) => args[0] === "op" && args[1] === "list")).toBe(false);
  } finally {
    await f.close();
  }
});

test("a disconnected admission stays pending across restart and blocks a second plan's apply", async () => {
  const f = await fixture();
  try {
    const down: UpdateRunner = async (args) => {
      if (args[1] === "check") return envelope({ ...plan, current: "0.8.0" });
      throw Error("wire disconnected");
    };
    const first = await f.make(down).apply(plan.planId);
    expect(first.requestId).toBeTruthy();
    expect(first.receipt).toBeNull();
    const successor = f.make(down);
    const reading = await successor.refresh();
    expect(reading.plan?.current).toBe("0.8.0");
    expect(reading.receipt).toBeNull();
    expect(reading.requestId).toBe(first.requestId);
    expect(reading.admittedPlanId).toBe(plan.planId);
    await expect(successor.apply("d8125ca6-8a92-4668-a43c-6176d8849f5c")).rejects.toThrow(
      "no confirmed terminal receipt",
    );
    await successor.apply(plan.planId);
    expect(f.calls).toEqual([]);
  } finally {
    await f.close();
  }
});

test("wrong request or plan cannot overwrite a confirmed receipt; a corrupt admission is closed to replay, and a re-sent apply of its plan is refused", async () => {
  const f = await fixture();
  try {
    const admitted = await f.reader.apply(plan.planId);
    const mismatched = f.make(async (args) =>
      args[0] === "op"
        ? recovered({ ...admitted.receipt!, planId: "another-plan" })
        : envelope(plan),
    );
    const invalid = await mismatched.refresh();
    expect(invalid.receipt).toEqual(admitted.receipt);
    expect(invalid.receiptLeg.error).toContain("does not match");
    const wrongRequest = f.make(async (args) =>
      args[0] === "op" ? recovered(receipt("different-request")) : envelope(plan),
    );
    expect((await wrongRequest.refresh()).receiptLeg.error).toContain("different update request");
    // Rejected bytes establish the replay cutoff until a real save. A re-sent apply never reaches the installer.
    await writeFile(f.path, "{}");
    for (const start of ["the start that discards", "the next start"])
      await expect(f.make().apply(plan.planId), start).rejects.toThrow(
        "Check for updates again before applying this plan.",
      );
    expect(await readFile(f.path, "utf8")).toBe("{}");
    expect(f.calls.filter(({ args }) => args[1] === "apply")).toHaveLength(1);
    // A plan this host checks after the discard is a new decision: it is admitted, and its record
    // carries the discard forward.
    const fresh = {
      ...plan,
      planId: crypto.randomUUID(),
      observedAtUtc: new Date(Date.now() + 60_000).toISOString(),
    };
    const applied: string[][] = [];
    const next = f.make(async (args) => {
      if (args[0] === "update" && args[1] === "check") return envelope(fresh);
      if (args[0] === "op") throw Error("successor not answering");
      applied.push(args);
      const saved = JSON.parse(await readFile(f.path, "utf8"));
      return envelope({ ...receipt(saved.requestId), planId: fresh.planId }, 4);
    });
    await next.refresh();
    expect((await next.apply(fresh.planId)).requestId).not.toBe(admitted.requestId);
    expect(applied).toHaveLength(1);
    expect(JSON.parse(await readFile(f.path, "utf8"))).toMatchObject({
      planId: fresh.planId,
      discardedAtUtc: expect.any(String),
    });
  } finally {
    await f.close();
  }
});

test("an authoritative pre-effect refusal survives restart without locking the next plan", async () => {
  const f = await fixture();
  try {
    const refused: UpdateRunner = async (args) => {
      if (args[1] === "check") return envelope(plan);
      if (args[1] === "apply")
        return {
          ...envelope(receipt(args[args.indexOf("--request-id") + 1]!, "refused"), 3),
          diagnostics: [{ code: "update.plan-stale", detail: "Revit census changed", fix: null }],
        };
      throw Error("there was no SDK operation");
    };
    const first = await f.make(refused).apply(plan.planId);
    expect(first.receipt?.state).toBe("refused");
    const next = await f
      .make(async (args) => {
        const requestId = args[args.indexOf("--request-id") + 1]!;
        return envelope(
          { ...receipt(requestId), planId: "d8125ca6-8a92-4668-a43c-6176d8849f5c" },
          4,
        );
      })
      .apply("d8125ca6-8a92-4668-a43c-6176d8849f5c");
    expect(next.requestId).not.toBe(first.requestId);
  } finally {
    await f.close();
  }
});

test("lost acknowledgement recovers a terminal refusal even when op result includes its diagnostic", async () => {
  const f = await fixture();
  try {
    let id = "";
    const runner: UpdateRunner = async (args) => {
      if (args[1] === "apply") {
        id = args[args.indexOf("--request-id") + 1]!;
        throw Error("ack lost");
      }
      if (args[0] === "op")
        return {
          ...recovered(receipt(id, "refused")),
          exitCode: 3,
          diagnostics: [{ code: "update.plan-stale", detail: "census changed", fix: null }],
        };
      return envelope(plan);
    };
    const result = await f.make(runner).apply(plan.planId);
    expect(result.receipt?.state).toBe("refused");
    expect(result.receiptLeg.error).toBeNull();
    expect((await f.make(runner).refresh(false)).receipt?.state).toBe("refused");
  } finally {
    await f.close();
  }
});

test("automatic admission excludes new Pea work through download and handoff, terminal refusal releases it", async () => {
  const f = await fixture();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reader = f.make(async (args, detached) => {
      if (args[1] === "apply") await gate;
      return f.run(args, detached);
    });
    const applying = reader.apply(plan.planId, true);
    expect(reader.automaticPending()).toBe(true);
    release();
    const admitted = await applying;
    expect(reader.automaticPending()).toBe(true);
    f.confirm(receipt(admitted.requestId!, "refused"));
    await reader.refresh(false);
    expect(reader.automaticPending()).toBe(false);
  } finally {
    await f.close();
  }
});

test("U-02/U-04: a lost acknowledgement is unknown, and late recovery of a running handoff exits once", async () => {
  const f = await fixture();
  const handoff = vi.fn();
  let answering = false;
  let saved: UpdateReceipt | null = null;
  const run: UpdateRunner = vi.fn(async (args) => {
    if (args[0] === "update" && args[1] === "apply") {
      saved = receipt(JSON.parse(await readFile(f.path, "utf8")).requestId);
      throw Error("acknowledgement lost");
    }
    if (!answering || !saved) throw Error("not answering");
    return recovered(saved);
  });
  const reader = createUpdateReader({
    file: updateFixture(f.path),
    run,
    installed: true,
    pid: 123,
    manifest: MANIFEST,
    handoff,
  });
  try {
    const first = await reader.apply(plan.planId);
    expect(first.requestId).not.toBeNull();
    expect(first.receipt).toBeNull();
    expect(handoff).not.toHaveBeenCalled();
    answering = true;
    await reader.refresh(false);
    await reader.refresh(false);
    expect(handoff).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

// ADR 0039 per-request witness: a corrupt admission used to reject every apply and mark every
// read with an error, for as long as the file stayed.
test.each(["{}", "{ this is not JSON"])(
  "a rejected admission %s stays on disk and re-sent apply returns 409",
  async (corrupt) => {
    const f = await fixture();
    await writeFile(f.path, corrupt);
    const lifecycle = await hostLifecycle();
    const web = HttpRouter.toWebHandler(
      updateRoutes.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(UpdateReader, f.make()),
            Layer.succeed(HostLifecycle, lifecycle),
          ),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const read = await web.handler(
        new Request("http://host/host/update"),
        Context.empty() as never,
      );
      expect(read.status, await read.clone().text()).toBe(200);
      expect(await read.json()).toMatchObject({ receipt: null, receiptLeg: { error: null } });
      const admitted = await web.handler(
        new Request("http://host/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: plan.planId }),
        }),
        Context.empty() as never,
      );
      // The replay guard at the door: a plan checked before the discard is a typed 409 with the
      // reason, and no apply is dispatched.
      const said = await admitted.text();
      expect(admitted.status, said).toBe(409);
      expect(said).toContain("Check for updates again before applying this plan.");
      expect(f.calls.filter(({ args }) => args[1] === "apply")).toHaveLength(0);
      expect(await readFile(f.path, "utf8")).toBe(corrupt);
    } finally {
      await web.dispose();
      await f.close();
    }
  },
);

test("the same update handler refuses a replay after disk damage and accepts a newly checked plan", async () => {
  const f = await fixture();
  let offered = plan;
  let applied = 0;
  const reader = f.make(async (args) => {
    if (args[1] === "check") return envelope(offered);
    expect(args[1]).toBe("apply");
    const saved = JSON.parse(await readFile(f.path, "utf8"));
    applied++;
    return envelope({ ...receipt(saved.requestId), planId: saved.planId });
  });
  const web = HttpRouter.toWebHandler(
    updateRoutes.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(UpdateReader, reader),
          Layer.succeed(HostLifecycle, await hostLifecycle()),
        ),
      ),
    ),
    { disableLogger: true },
  );
  const send = (id: string) =>
    web.handler(
      new Request("http://host/host/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ planId: id }),
      }),
      Context.empty() as never,
    );
  try {
    expect((await send(plan.planId)).status).toBe(202);
    await writeFile(f.path, "{torn");
    expect((await send(plan.planId)).status).toBe(409);
    expect(applied).toBe(1);
    expect(await readFile(f.path, "utf8")).toBe("{torn");
    offered = {
      ...plan,
      planId: crypto.randomUUID(),
      observedAtUtc: new Date(Date.now() + 1000).toISOString(),
    };
    expect(
      (await web.handler(new Request("http://host/host/update"), Context.empty() as never)).status,
    ).toBe(200);
    expect((await send(offered.planId)).status).toBe(202);
    expect(applied).toBe(2);
  } finally {
    await web.dispose();
    await f.close();
  }
});
