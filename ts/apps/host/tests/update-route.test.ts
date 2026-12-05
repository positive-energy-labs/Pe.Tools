import { updateFixture } from "./storage.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { receiptGoldenEnvelope } from "../../../packages/agent-contracts/tests/receipt-fixture.ts";
import { journalAt } from "./effect-test.ts";
import { createReceiptExport, recordUpdateFact } from "../src/receipt-export.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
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
  UpdateLaunchFailure,
  UPDATE_EVIDENCE_MS,
  LATE_HANDOFF_WARNING_MS,
} from "../src/update-reader.ts";
import { HostLifecycle } from "../src/host-lifecycle.ts";
import { updateRoutes } from "../src/update-route.ts";
import { sdkFrame } from "./sdk-replay.ts";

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
  ...sdkFrame,
  nextSteps: [],
  guide: "update",
  related: [],
});
const receipt = (requestId: string, state: UpdateReceipt["state"] = "running"): UpdateReceipt => ({
  requestId,
  state,
  planId: plan.planId,
  readerPath: null,
  receiptPath: "exact.receipt.json",
  reopen: ["C:/saved.rvt"],
  restartYears: [2025],
  stub: null,
  outcome: {
    installation:
      state === "ok" ? "ok" : state === "running" || state === "abandoned" ? "unknown" : "none",
    restoration: "unknown",
    successor: "unknown",
  },
  timings: null,
  timingsStatus: "none",
  legs: [
    {
      name: state === "ok" || state === "unchanged" ? "done" : "handoff",
      argument: null,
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
  const make = (runner = run, options: Partial<Parameters<typeof createUpdateReader>[0]> = {}) =>
    createUpdateReader({
      file: updateFixture(path),
      run: runner,
      installed: true,
      pid: 123,
      manifest: MANIFEST,
      fact: (fact) => facts.push(fact),
      ...options,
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

test.each(["child-exit", "successor-no-receipt", "successor-no-installer-id"])(
  "%s makes the dialog dismissible without settling the request",
  async (scenario) => {
    const f = await fixture();
    let clock = Date.now();
    const now = () => new Date(clock).toISOString();
    const runner: UpdateRunner = async (args, detached) => {
      if (args[1] === "apply" && scenario === "child-exit")
        throw Error("SDK child exited without output");
      return f.run(args, detached);
    };
    try {
      const first = f.make(runner, { now });
      await first.refresh();
      await first.apply(plan.planId);
      if (scenario === "successor-no-receipt") {
        const stored = JSON.parse(await readFile(f.path, "utf8"));
        await writeFile(f.path, JSON.stringify({ ...stored, receipt: null }));
        f.confirm(null);
      }
      const reader = scenario === "child-exit" ? first : f.make(runner, { now });
      await reader.refresh(false);
      clock += UPDATE_EVIDENCE_MS - 1;
      expect(reader.current().lifecycle.state).toBe(
        scenario === "child-exit" ? "preparing" : "host-starting",
      );
      clock++;
      expect(reader.current()).toMatchObject({
        lifecycle: { dialog: "dismissible" },
        showUpdateResult: false,
      });
      await reader.respond(first.current().requestId!, "dismiss");
      expect(reader.current().lifecycle).toMatchObject({ dialog: "dismissed" });
      f.confirm(receipt(first.current().requestId!, "ok"));
      expect((await reader.refresh(false)).lifecycle).toMatchObject({
        state: "result",
        requestId: first.current().requestId,
      });
    } finally {
      await f.close();
    }
  },
);

test.each(["handoff", "abandon"])(
  "an overdue request supports %s with the same shared identity",
  async (action) => {
    const f = await fixture();
    let clock = Date.now();
    let nextPlan = plan.planId;
    const handoff = vi.fn();
    const firstWindow = vi.fn();
    const secondWindow = vi.fn();
    const reader = f.make(
      async (args) => {
        if (args[1] === "check")
          return envelope({
            ...plan,
            planId: nextPlan,
            observedAtUtc: new Date(++clock).toISOString(),
          });
        if (args[1] === "apply") throw Error("SDK child exited without output");
        return f.run(args);
      },
      { now: () => new Date(clock).toISOString(), handoff },
    );
    reader.observe(firstWindow);
    reader.observe(secondWindow);
    try {
      await reader.refresh();
      const first = await reader.apply(nextPlan, "web");
      const requestId = first.requestId!;
      clock += UPDATE_EVIDENCE_MS;
      await expect(reader.apply(crypto.randomUUID())).rejects.toThrow("still being checked");
      await reader.respond(requestId, "dismiss");
      expect(reader.handoffPending()).toBe(false);
      expect(reader.current().lifecycle).toMatchObject({ dialog: "dismissed" });
      if (action === "handoff") {
        f.confirm(receipt(requestId));
        const recovered = await reader.refresh(false);
        expect(recovered.lifecycle).toMatchObject({
          state: "handing-off",
        });
        expect(firstWindow).toHaveBeenLastCalledWith(recovered);
        expect(secondWindow).toHaveBeenLastCalledWith(recovered);
        expect(handoff).toHaveBeenCalledWith(requestId, LATE_HANDOFF_WARNING_MS);
        expect(reader.handoffPending()).toBe(true);
      } else {
        await reader.respond(requestId, "abandon");
        expect(reader.current().lifecycle.state).toBe("idle");
        expect(f.make().resumeHandoff()).toBeNull();
        expect((await f.make().refresh(false)).pausedVersion).toBe("0.8.0");
        nextPlan = crypto.randomUUID();
        await reader.refresh();
        await expect(reader.apply(nextPlan, "automatic")).rejects.toThrow(
          "paused for this version",
        );
        const next = await reader.apply(nextPlan, "web");
        expect(next.requestId).not.toBe(requestId);
        expect(next.pausedVersion).toBe("0.8.0");
        await reader.resumeAutomatic("0.8.0");
        expect(reader.current().pausedVersion).toBeNull();
        await expect(reader.respond(requestId, "abandon")).rejects.toThrow("The update changed");
        expect(handoff).not.toHaveBeenCalled();
      }
    } finally {
      await f.close();
    }
  },
);

test("a terminal failed MSI settles without a successor step and stops polling", async () => {
  const f = await fixture();
  try {
    const initial = (await f.reader.apply(plan.planId)).receipt!;
    const leg = initial.legs[0]!;
    f.confirm({
      ...initial,
      state: "running",
      outcome: { ...initial.outcome, installation: "failed" },
      legs: [...initial.legs, { ...leg, name: "install", status: "failed", exitCode: 1603 }],
    });
    const successor = f.make();
    expect((await successor.refresh(false)).lifecycle).toMatchObject({
      outcome: { status: "pending", evidence: { installation: "failed" } },
    });
    f.confirm({
      ...initial,
      state: "failed",
      outcome: { ...initial.outcome, installation: "failed" },
      legs: [
        ...initial.legs,
        { ...leg, name: "install", status: "failed", exitCode: 1603 },
        { ...leg, name: "restore", status: "incomplete" },
        { ...leg, name: "done", status: "warning" },
      ],
    });
    expect((await successor.refresh(false)).lifecycle).toMatchObject({
      state: "result",
      outcome: {
        status: "failed",
        evidence: { installation: "failed", restart: "not-attempted" },
      },
    });
    const calls = f.calls.length;
    await successor.refresh(false);
    expect(f.calls).toHaveLength(calls);
    expect(f.facts).toMatchObject([{ kind: "settled", state: "failed", exitCode: 1603 }]);
  } finally {
    await f.close();
  }
});

test("a later apply handoff beats an earlier journal download, and a refusal settles", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<string>();
  const reply = Promise.withResolvers<Envelope<unknown>>();
  const handoff = vi.fn();
  const reader = f.make(
    async (args) => {
      if (args[1] === "apply") {
        started.resolve(args[args.indexOf("--request-id") + 1]!);
        return reply.promise;
      }
      return f.run(args);
    },
    { handoff },
  );
  try {
    const waiting = reader.apply(plan.planId);
    const id = await started.promise;
    const running = receipt(id);
    const leg = running.legs[0]!;
    const download: UpdateReceipt = { ...running, legs: [{ ...leg, name: "download" }] };
    f.confirm(download);
    expect((await reader.refresh(false)).lifecycle.state).toBe("preparing");
    reply.resolve(envelope(running, 4));
    expect((await waiting).lifecycle.state).toBe("handing-off");
    expect(handoff).toHaveBeenCalledExactlyOnceWith(id, 0);
    f.confirm(download);
    expect((await reader.refresh(false)).receipt?.legs.at(-1)?.name).toBe("handoff");
    f.confirm({
      ...running,
      state: "failed",
      outcome: { ...running.outcome, installation: "none" },
      legs: [
        ...running.legs,
        {
          ...leg,
          name: "install",
          status: "refused",
          detail: "Processes still running after 120 seconds",
        },
        { ...leg, name: "done", status: "warning" },
      ],
    });
    expect(await reader.refresh(false)).toMatchObject({
      showUpdateResult: true,
      lifecycle: {
        state: "result",
        outcome: {
          status: "failed",
          evidence: {
            kind: "not-attempted",
            reason: "The update gave up because Revit or Pe.Tools processes were running.",
          },
        },
      },
    });
  } finally {
    await f.close();
  }
});

test("a journal handoff is read while the apply reply is still outstanding", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<string>();
  const reply = Promise.withResolvers<Envelope<unknown>>();
  const handoff = vi.fn();
  const reader = f.make(
    async (args) => {
      if (args[1] === "apply") {
        started.resolve(args[args.indexOf("--request-id") + 1]!);
        return reply.promise;
      }
      return f.run(args);
    },
    { handoff },
  );
  try {
    const waiting = reader.apply(plan.planId);
    const id = await started.promise;
    f.confirm(receipt(id));
    expect((await reader.refresh(false)).lifecycle.state).toBe("handing-off");
    expect(handoff).toHaveBeenCalledOnce();
    reply.resolve(envelope(receipt(id), 4));
    expect((await waiting).requestId).toBe(id);
  } finally {
    await f.close();
  }
});

test("an outstanding HTTP apply answers with its own abandoned id and its late result is shown once", async () => {
  const f = await fixture();
  const stamp = receiptGoldenEnvelope.stamp!;
  const journal = journalAt(join(f.dir, "journal.json"), Date.now, () => stamp);
  const sent: unknown[] = [];
  const exporter = createReceiptExport({
    journal,
    root: stateFixture(f.dir),
    stamps: { host: { ...stamp, component: "host" }, web: { ...stamp, component: "web" } },
    send: async (event) => {
      sent.push(event);
    },
  });
  const started = Promise.withResolvers<string>();
  const reply = Promise.withResolvers<Envelope<unknown>>();
  let clock = Date.now();
  let checked = plan;
  let late: UpdateReceipt | null = null;
  const reader = f.make(
    async (args) => {
      if (args[1] === "check")
        return envelope({ ...checked, observedAtUtc: new Date(++clock).toISOString() });
      if (args[0] === "op") {
        if (late && args[2] === late.requestId) return recovered(late);
        throw Error("No evidence yet");
      }
      const id = args[args.indexOf("--request-id") + 1]!;
      if (args[2] === plan.planId) {
        started.resolve(id);
        return reply.promise;
      }
      const pending = receipt(id);
      const leg = pending.legs[0]!;
      return envelope(
        {
          ...pending,
          planId: checked.planId,
          outcome: { ...pending.outcome, installation: "ok", successor: "ok" },
          legs: [
            ...pending.legs,
            { ...leg, name: "install", exitCode: 0 },
            { ...leg, name: "successor" },
          ],
        },
        4,
      );
    },
    { now: () => new Date(clock).toISOString(), fact: (fact) => recordUpdateFact(exporter, fact) },
  );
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
  const post = (body: object) =>
    web.handler(
      new Request("http://host/host/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      Context.empty() as never,
    );
  try {
    await reader.refresh();
    const original = post({ planId: plan.planId, surface: "web" });
    const id = await started.promise;
    clock += 15 * 60_000;
    expect((await post({ requestId: id, action: "abandon" })).ok).toBe(true);
    checked = { ...plan, planId: crypto.randomUUID(), latest: "0.9.0" };
    await reader.refresh();
    const replacement = await reader.apply(checked.planId, "automatic");
    expect(replacement.requestId).not.toBe(id);
    expect(await (await original).json()).toMatchObject({
      accepted: false,
      status: "abandoned",
      requestId: id,
      planId: plan.planId,
    });
    reply.resolve(envelope(receipt(id), 4));
    late = receipt(id, "ok");
    const refreshed = await reader.refresh(false);
    expect(refreshed.lifecycle).toMatchObject({
      requestId: replacement.requestId,
      outcome: { status: "pending", evidence: { installation: "succeeded", restart: "succeeded" } },
    });
    const result = refreshed.previousResults?.[0];
    expect(result).toMatchObject({ result: { requestId: id }, abandoned: true });
    await reader.refresh(false);
    await exporter.close();
    expect(await journal.read({ kinds: ["usage"], requestId: id })).toHaveLength(1);
    expect(sent).toMatchObject([{ event: "update_outcome", properties: { outcome: "succeeded" } }]);
    await reader.respond(id, "shown");
    const restarted = f.make(f.run, { now: () => new Date(clock).toISOString() });
    expect((await restarted.refresh(false)).previousResults?.[0]).toMatchObject({
      abandoned: true,
      result: { requestId: id },
    });
    clock += 120_000;
    expect(reader.current().previousResults).toEqual([]);
    expect(
      (await f.make(f.run, { now: () => new Date(clock).toISOString() }).refresh(false))
        .previousResults,
    ).toEqual([]);
  } finally {
    await exporter.close();
    await web.dispose();
    await f.close();
  }
});

test.each(["failed", "ok"] as const)(
  "a late banner waits for a window after a %s SDK reply with a successor step",
  async (state) => {
    const f = await fixture();
    const journalAt = Date.parse("2026-10-09T00:00:01Z");
    let clock = journalAt + 121_000;
    try {
      const first = await f.reader.apply(plan.planId);
      const running = first.receipt!;
      const leg = running.legs[0]!;
      const completed: UpdateReceipt = {
        ...running,
        state,
        outcome: { ...running.outcome, installation: state, successor: "ok" },
        legs: [
          ...running.legs,
          {
            ...leg,
            name: "install",
            status: state === "failed" ? "failed" : "ok",
            exitCode: state === "failed" ? 1603 : 0,
          },
          { ...leg, name: "relaunch", status: "failed" },
          { ...leg, name: "relaunch", status: "ok" },
          { ...leg, name: "reopen", argument: "C:/saved.rvt", status: "ok" },
          { ...leg, name: "successor", status: "ok" },
          ...(state === "ok" ? [{ ...leg, name: "done", status: "ok" } as const] : []),
        ],
      };
      const successor = f.make(f.run, { now: () => new Date(clock).toISOString() });
      if (state === "ok") {
        f.confirm({ ...completed, state: "running", legs: completed.legs.slice(0, -1) });
        expect((await successor.refresh(false)).lifecycle).toMatchObject({
          outcome: { status: "pending", evidence: { reopening: { verdict: "succeeded" } } },
        });
      }
      f.confirm(completed);
      const result = await successor.refresh(false);
      expect(result).toMatchObject({
        showUpdateResult: true,
        lifecycle: {
          state: "result",
          outcome: {
            status: state === "failed" ? "failed" : "ok",
            evidence: {
              installation: state === "failed" ? "failed" : "succeeded",
              revitStart: "failed",
              reopening: { verdict: "succeeded" },
              restart: "succeeded",
            },
          },
        },
      });
      clock += 120_000;
      expect(successor.current().showUpdateResult).toBe(true);
      await successor.respond(first.requestId!, "shown");
      clock += 119_999;
      expect(successor.current().showUpdateResult).toBe(true);
      clock++;
      expect(successor.current().showUpdateResult).toBe(false);
      const restarted = f.make(f.run, { now: () => new Date(clock).toISOString() });
      expect((await restarted.refresh(false)).showUpdateResult).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test.each(["ok", "warning", "abandoned"] as const)(
  "an early successor stays pending until the SDK reports %s",
  async (completion) => {
    const f = await fixture();
    let clock = Date.now();
    const now = () => new Date(clock).toISOString();
    try {
      const origin = f.make(f.run, { now });
      await origin.refresh();
      const initial = (await origin.apply(plan.planId, "automatic")).receipt!;
      const leg = initial.legs[0]!;
      const ready: UpdateReceipt = {
        ...initial,
        outcome: { ...initial.outcome, installation: "ok", successor: "ok" },
        legs: [
          ...initial.legs,
          { ...leg, name: "install", exitCode: 0 },
          { ...leg, name: "successor" },
        ],
      };
      f.confirm(ready);
      const successor = f.make(f.run, { now });
      expect(await successor.refresh(false)).toMatchObject({
        showUpdateResult: false,
        lifecycle: {
          state: "host-starting",
          dialog: "blocking",
          outcome: {
            status: "pending",
            evidence: {
              installation: "succeeded",
              restart: "succeeded",
              reopening: { verdict: "not-confirmed" },
            },
          },
        },
      });
      expect(successor.automaticPending()).toBe(false);
      clock += UPDATE_EVIDENCE_MS;
      expect((await successor.refresh(false)).lifecycle).toMatchObject({
        state: "host-starting",
        dialog: "dismissible",
        outcome: { status: "pending" },
      });
      expect(f.facts).toEqual([]);
      const reopen: UpdateReceipt["legs"][number] = {
        ...leg,
        name: "reopen",
        argument: "C:/saved.rvt",
        status: completion === "warning" ? "failed" : "ok",
      };
      if (completion !== "abandoned") {
        f.confirm({ ...ready, legs: [...ready.legs, reopen] });
        expect((await successor.refresh(false)).lifecycle).toMatchObject({
          outcome: { status: "pending" },
        });
      }
      f.confirm(
        completion === "abandoned"
          ? { ...ready, state: "abandoned" }
          : {
              ...ready,
              state: "ok",
              legs: [...ready.legs, reopen, { ...leg, name: "done", status: completion }],
            },
      );
      const status = completion === "abandoned" ? "failed" : completion;
      expect(await successor.refresh(false)).toMatchObject({
        showUpdateResult: true,
        lifecycle: {
          state: "result",
          outcome: {
            status,
            evidence: {
              installation: "succeeded",
              restart: "succeeded",
              reopening:
                completion === "warning"
                  ? { verdict: "failed", documents: ["saved.rvt"] }
                  : { verdict: completion === "ok" ? "succeeded" : "not-confirmed" },
            },
          },
        },
      });
      expect(f.facts).toMatchObject([{ kind: "settled", state: status }]);
    } finally {
      await f.close();
    }
  },
);

test("the typed installation outcome takes precedence over the install step", async () => {
  const f = await fixture();
  try {
    const initial = (await f.reader.apply(plan.planId)).receipt!;
    const step = initial.legs[0]!;
    f.confirm({
      ...initial,
      state: "failed",
      outcome: { ...initial.outcome, installation: "failed" },
      legs: [
        ...initial.legs,
        { ...step, name: "install", status: "ok", exitCode: 0 },
        { ...step, name: "done", status: "warning" },
      ],
    });
    expect((await f.make().refresh(false)).lifecycle).toMatchObject({
      state: "result",
      outcome: {
        status: "failed",
        evidence: { installation: "failed", reason: "The installer could not install the update." },
      },
    });
  } finally {
    await f.close();
  }
});

test("installer success retains both document reopen and app restart failures", async () => {
  const f = await fixture();
  const cloudSource = "cld://project/model";
  const observed: UpdatePlan["revits"][number] = {
    kind: "identified",
    pid: 11,
    year: 2025,
    processStartUtc: null,
    answering: true,
    blockers: [],
    custody: "observed",
    documents: [
      {
        openId: "cloud-model",
        title: "Cloud Tower",
        path: null,
        isModified: false,
        persistence: "cloud",
        central: null,
        reopenSource: cloudSource,
      },
    ],
    idle: true,
    modal: null,
    queue: null,
    sessionId: null,
    unknown: false,
  };
  const reader = f.make((args, detached) =>
    args[1] === "check"
      ? Promise.resolve(envelope({ ...plan, revits: [observed] }))
      : f.run(args, detached),
  );
  try {
    await reader.refresh();
    const first = await reader.apply(plan.planId);
    const complete = {
      ...receipt(first.requestId!, "ok"),
      outcome: { installation: "ok", restoration: "incomplete", successor: "failed" } as const,
      reopen: ["C:\\Models\\Tower.rvt", cloudSource],
      legs: ["C:\\Models\\Tower.rvt", cloudSource].map<UpdateReceipt["legs"][number]>((source) => ({
        ...receipt(first.requestId!, "ok").legs[0]!,
        name: "reopen",
        argument: source,
        status: "failed",
      })),
    };
    const done = receipt(first.requestId!, "ok").legs[0]!;
    complete.legs.push(
      { ...done, name: "install", status: "ok" },
      { ...done, name: "successor", status: "failed" },
      { ...done, name: "done", status: "warning" },
    );
    f.confirm(complete);
    expect((await f.make().refresh(false)).lifecycle).toMatchObject({
      state: "result",
      outcome: {
        status: "warning",
        evidence: {
          installation: "succeeded",
          reopening: { verdict: "failed", documents: ["Tower.rvt", "Cloud Tower"] },
          restart: "failed",
        },
      },
    });
  } finally {
    await f.close();
  }
});

test("an unreadable status file stays in place and disables installation", async () => {
  const f = await fixture();
  try {
    await mkdir(f.path);
    expect((await f.reader.refresh()).lifecycle).toMatchObject({ state: "unavailable" });
    await expect(f.reader.apply(plan.planId)).rejects.toThrow("The file was kept.");
    expect(f.calls.some(({ args }) => args[1] === "apply")).toBe(false);
  } finally {
    await f.close();
  }
});

test("a partial Revit closure identifies the sessions in the admitted plan", async () => {
  const f = await fixture();
  const first = { pid: 11, year: 2025 };
  const second = { pid: 12, year: 2026 };
  const sessions = [first, second].map((session) => ({
    kind: "identified",
    ...session,
    processStartUtc: null,
    answering: true,
    blockers: [],
    custody: "observed",
    documents: [],
    idle: true,
    modal: null,
    queue: null,
    sessionId: null,
    unknown: false,
  }));
  const leg = receipt("id").legs[0]!;
  const reader = f.make(async (args) => {
    if (args[1] === "check") return envelope({ ...plan, revits: sessions });
    const requestId = args[args.indexOf("--request-id") + 1]!;
    return envelope(
      {
        ...receipt(requestId, "failed"),
        legs: [
          { ...leg, name: "stop", argument: "11", status: "ok" },
          { ...leg, name: "stop", argument: "12", status: "failed" },
        ],
      },
      1,
    );
  });
  try {
    await reader.refresh();
    expect((await reader.apply(plan.planId, "web")).lifecycle).toMatchObject({
      state: "result",
      outcome: {
        status: "failed",
        evidence: {
          closure: [
            { session: "Revit 2025", verdict: "succeeded" },
            { session: "Revit 2026", verdict: "not-confirmed" },
          ],
        },
      },
    });
  } finally {
    await f.close();
  }
});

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
    const admitted = await post({ planId: plan.planId, surface: "tray" });
    expect(admitted.status).toBe(202);
    const evidence = await admitted.json();
    const saved = JSON.parse(await readFile(f.path, "utf8"));
    expect(saved.source).toBe("tray");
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

test("Recheck publishes a fresh plan without waiting for the Machine census", async () => {
  const f = await fixture();
  const refreshedPlan = { ...plan, planId: crypto.randomUUID() };
  const run = vi
    .fn<UpdateRunner>()
    .mockResolvedValueOnce(envelope(plan))
    .mockResolvedValueOnce(envelope(refreshedPlan));
  const reader = f.make(run);
  const updated = vi.fn();
  const unsubscribe = reader.observe(updated);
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
  try {
    await reader.refresh();
    updated.mockClear();
    const response = await web.handler(
      new Request("http://host/host/update?recheck=1"),
      Context.empty() as never,
    );
    expect((await response.json()).plan.planId).toBe(refreshedPlan.planId);
    expect(updated).toHaveBeenCalledWith(expect.objectContaining({ plan: refreshedPlan }));
  } finally {
    unsubscribe();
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
    expect(disconnected.lifecycle).toMatchObject({ state: "host-starting", version: "0.8.0" });
    expect(disconnected.requestId).toBe(admitted.requestId);
    expect(disconnected.receipt).toEqual(original);
    expect(disconnected.receipt?.state).toBe("running");
    expect(disconnected.receiptLeg.observedAtUtc).toBe(admitted.receiptLeg.observedAtUtc);
    expect(disconnected.receiptLeg.error).toContain("successor not answering");
    const current = receipt(admitted.requestId!, "unchanged");
    f.confirm({
      ...current,
      legs: [{ ...current.legs[0]!, name: "install", status: "none" }, ...current.legs],
    });
    const confirmed = await successor.refresh();
    expect(confirmed.lifecycle).toMatchObject({
      state: "result",
      outcome: { status: "ok", evidence: { kind: "up-to-date" } },
      requestId: admitted.requestId,
      version: "0.8.0",
    });
    expect(confirmed.receipt?.state).toBe("unchanged");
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

test("a saved staged reader supplies progress while the installed CLI is unavailable", async () => {
  const f = await fixture();
  const readerPath = join(f.dir, "staged-reader.exe");
  try {
    const origin = f.make(async (args, detached) => {
      const reply = await f.run(args, detached);
      return { ...reply, result: { ...(reply.result as UpdateReceipt), readerPath } };
    });
    const initial = (await origin.apply(plan.planId)).receipt!;
    const step = initial.legs[0]!;
    const running: UpdateReceipt = {
      ...initial,
      outcome: { ...initial.outcome, installation: "ok" },
      legs: [...initial.legs, { ...step, name: "install", status: "ok", exitCode: 0 }] as const,
    };
    const run = vi.fn<UpdateRunner>(async (_args, _detached, executable) => {
      if (!executable) throw Error("MSI removed the installed CLI");
      expect(executable).toBe(readerPath);
      return recovered(running);
    });
    const successor = f.make(run);
    expect((await successor.refresh(false)).lifecycle).toMatchObject({
      state: "host-starting",
      outcome: { status: "pending", evidence: { installation: "succeeded" } },
    });
    const args = ["op", "result", initial.requestId, "--json"];
    expect(run.mock.calls).toEqual([[args], [args, false, readerPath]]);
    run.mockResolvedValueOnce(
      recovered({
        ...running,
        state: "ok",
        legs: [...running.legs, { ...step, name: "done", status: "ok" }],
      }),
    );
    expect((await successor.refresh(false)).lifecycle).toMatchObject({ state: "result" });
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    await f.close();
  }
});

test("late SDK timings and Pe.Tools startup observations preserve the settled outcome", async () => {
  const f = await fixture();
  try {
    await f.reader.refresh();
    const admitted = await f.reader.apply(plan.planId);
    const id = admitted.requestId!;
    const serviceFile = join(f.dir, "host.json");
    const instanceId = "16cc23d7-4ac3-4889-925d-634cc7eb64fd";
    const timings = {
      phases: [],
      installerActions: [{ name: "InstallFiles", durationMs: 10 }],
      successor: {
        pid: 321,
        processStartUtc: "2026-12-01T00:00:00Z",
        instanceId,
        hostStartedUtc: "2026-12-01T00:00:00Z",
        hostStartedTicks: "1000000",
        frequency: 1000,
        pageRequested: true,
        revitSessions: ["test-revit"],
      },
    };
    f.confirm({ ...receipt(id), timings, timingsStatus: "pending" });
    const reader = f.make(f.run, { serviceFile });
    await reader.refresh(false);
    expect(await reader.timings()).toBeNull();
    const settled = { ...receipt(id, "ok"), timings, timingsStatus: "pending" } as const;
    f.confirm(settled);
    expect((await reader.refresh(false)).receipt).toEqual(settled);
    const terminal = { ...settled, timingsStatus: "published" } as const;
    f.confirm(terminal);
    expect((await reader.timings())?.timings.map((time) => time.status)).toEqual([
      "unobserved",
      "unobserved",
      "unobserved",
    ]);
    await Promise.all([
      writeFile(
        serviceFile + ".321.unpack.json",
        JSON.stringify({
          pid: 321,
          status: "skipped",
          observedAtUtc: "2026-12-01T00:00:00.100Z",
          durationMs: null,
          detail: null,
        }),
      ),
      writeFile(
        serviceFile + `.${instanceId}.renderer.json`,
        JSON.stringify({
          instanceId,
          status: "ready",
          timestamp: "1000450",
          detail: null,
        }),
      ),
      writeFile(
        serviceFile + ".321.revit.json",
        JSON.stringify({
          pid: 321,
          connections: { "test-revit": "2026-12-01T00:00:00.620Z" },
        }),
      ),
    ]);
    expect((await reader.timings())?.timings).toMatchObject([
      { phase: "first-run-unpack", status: "skipped", durationMs: null },
      { phase: "tray-window-ready", status: "measured", durationMs: 450 },
      { phase: "revit-add-in-ready", status: "measured", durationMs: 620 },
    ]);
    expect(reader.current().receipt).toEqual(terminal);
    const lifecycle = await hostLifecycle();
    const cold = f.make(
      async () => {
        throw Error("the feed is unavailable");
      },
      { serviceFile },
    );
    const web = HttpRouter.toWebHandler(
      updateRoutes.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(UpdateReader, cold),
            Layer.succeed(HostLifecycle, lifecycle),
          ),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const response = await web.handler(
        new Request("http://host/host/update?timings=1"),
        Context.empty() as never,
      );
      expect(await response.json()).toMatchObject({
        updateTimings: { requestId: id, installerActions: timings.installerActions },
      });
      expect(cold.current().planLeg.attemptedAtUtc).toBeNull();
      const saved = await readFile(f.path, "utf8");
      await rm(f.path);
      expect(await cold.timings()).toBeNull();
      await expect(readFile(f.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await writeFile(f.path, "unreadable saved update");
      expect(await cold.timings()).toBeNull();
      expect(await readFile(f.path, "utf8")).toBe("unreadable saved update");
      await writeFile(f.path, saved);
      expect((await cold.timings())?.requestId).toBe(id);
    } finally {
      await web.dispose();
    }
  } finally {
    await f.close();
  }
});

test("admission publishes before the SDK runs, and a successor does not repeat handoff", async () => {
  const f = await fixture();
  const exited = vi.fn();
  const phases: string[] = [];
  let finishPreparation!: () => void;
  const preparing = new Promise<void>((resolve) => {
    finishPreparation = resolve;
  });
  const reader = createUpdateReader({
    file: updateFixture(f.path),
    run: async (args, detached) => {
      if (args[1] === "apply") {
        expect(phases).toEqual(["preparing"]);
        expect(reader.current().lifecycle).toMatchObject({
          state: "preparing",
          source: "pwa",
          version: "0.8.0",
          startedAtUtc: expect.any(String),
        });
        await preparing;
      }
      return f.run(args, detached);
    },
    installed: true,
    pid: 123,
    manifest: MANIFEST,
    handoff: exited,
  });
  const stop = reader.observe(({ lifecycle }) => phases.push(lifecycle.state));
  try {
    await reader.refresh();
    phases.length = 0;
    const applying = reader.apply(plan.planId, "pwa");
    await expect(reader.apply("d8125ca6-8a92-4668-a43c-6176d8849f5c", "tray")).rejects.toThrow(
      "Another update is already in progress.",
    );
    finishPreparation();
    await applying;
    reader.stopping();
    expect(phases).toEqual(["preparing", "handing-off", "host-stopping"]);
    expect(exited).toHaveBeenCalledOnce();
    const successor = createUpdateReader({
      file: updateFixture(f.path),
      run: f.run,
      installed: true,
      pid: 124,
      manifest: MANIFEST,
      handoff: exited,
    });
    expect((await successor.refresh(false)).lifecycle).toMatchObject({
      state: "host-starting",
      source: "pwa",
      version: "0.8.0",
    });
    expect(exited).toHaveBeenCalledOnce();
    const requestId = reader.current().requestId!;
    f.confirm(receipt(requestId, "abandoned"));
    expect((await successor.refresh(false)).lifecycle).toMatchObject({
      state: "result",
      outcome: { status: "failed", evidence: { installation: "not-confirmed" } },
      requestId,
    });
  } finally {
    finishPreparation();
    stop();
    await f.close();
  }
});

test("a confirmed failure to launch the updater is durable without a fabricated SDK receipt", async () => {
  const f = await fixture();
  try {
    const reader = f.make(async (args, detached) => {
      if (args[1] === "apply") throw new UpdateLaunchFailure("Tools could not start the updater.");
      return f.run(args, detached);
    });
    await reader.refresh();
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
    const post = (body: object) =>
      web.handler(
        new Request("http://host/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        Context.empty() as never,
      );
    try {
      for (const action of ["dismiss", "abandon"]) {
        const premature = await post({ action, requestId: crypto.randomUUID() });
        expect(premature.status).toBe(409);
        expect(await premature.json()).toEqual({
          error: "The update changed. Check its current status in Settings.",
        });
      }
      const failed = await post({ planId: plan.planId, surface: "web" });
      expect(failed.status).toBe(409);
      expect(await failed.json()).toMatchObject({
        accepted: false,
        status: "failed",
        error: "Tools could not start the updater.",
      });
    } finally {
      await web.dispose();
    }
    const { lifecycle } = await reader.apply(plan.planId, "web");
    expect(lifecycle).toMatchObject({
      state: "result",
      outcome: { status: "failed", evidence: { reason: "Tools could not start the updater." } },
    });
    expect((await f.make().refresh(false)).lifecycle).toEqual(lifecycle);
    expect(f.calls.some(({ args }) => args[0] === "op")).toBe(false);
  } finally {
    await f.close();
  }
});

test.each(["unobserved", "refused"] as const)(
  "the installer leg %s settles as failed after done and across restart",
  async (installStatus) => {
    const f = await fixture();
    const run: UpdateRunner = async (args) => {
      if (args[1] === "check") return envelope(plan);
      const current = receipt(args[args.indexOf("--request-id") + 1]!);
      const base = current.legs[0]!;
      return envelope({
        ...current,
        state: "failed",
        outcome: {
          ...current.outcome,
          installation: installStatus === "refused" ? "none" : "unknown",
        },
        legs: [
          ...current.legs,
          ...(installStatus === "unobserved"
            ? [{ ...base, name: "install", status: "started" }]
            : []),
          { ...base, name: "install", status: installStatus, exitCode: null },
          { ...base, name: "done", status: "warning" },
        ],
      });
    };
    const reader = f.make(run);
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
    try {
      await reader.refresh();
      const reply = await web.handler(
        new Request("http://host/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: plan.planId, surface: "web" }),
        }),
        Context.empty() as never,
      );
      expect(reply.status).toBe(409);
      const reason =
        installStatus === "unobserved"
          ? "Tools could not confirm the installer result."
          : "The update gave up because Revit or Pe.Tools processes were running.";
      expect(await reply.json()).toMatchObject({
        accepted: false,
        status: "failed",
        error: reason,
      });
      expect((await f.make().refresh(false)).lifecycle).toMatchObject({
        state: "result",
        outcome: { status: "failed", evidence: { reason } },
      });
    } finally {
      await web.dispose();
      await f.close();
    }
  },
);

test("the restarted host waits for a terminal receipt after a preparation failure is recorded", async () => {
  const f = await fixture();
  const disconnected: UpdateRunner = async () => {
    throw Error("Updater exited before its terminal reply");
  };
  try {
    const initial = await f.make(disconnected).apply(plan.planId);
    expect(initial.lifecycle.state).toBe("preparing");
    const running = receipt(initial.requestId!);
    const preparationFailure: UpdateReceipt = {
      ...running,
      stub: null,
      outcome: { ...running.outcome, installation: "none" },
      legs: [{ ...running.legs[0]!, name: "failure", status: "failed" } as const],
    };
    f.confirm(preparationFailure);
    const reader = f.make();
    expect((await reader.refresh(false)).lifecycle).toMatchObject({
      state: "host-starting",
      outcome: { status: "pending" },
    });
    f.confirm({ ...preparationFailure, state: "failed" });
    const restarted = await reader.refresh(false);
    const reason = "Pe.Tools could not prepare the update.";
    expect(restarted.lifecycle).toMatchObject({
      state: "result",
      outcome: { status: "failed", evidence: { reason } },
    });
    expect(restarted.showUpdateResult).toBe(true);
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
    try {
      const reply = await web.handler(
        new Request("http://host/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: plan.planId }),
        }),
        Context.empty() as never,
      );
      expect(reply.status).toBe(409);
      expect(await reply.json()).toMatchObject({
        accepted: false,
        status: "failed",
        requestId: initial.requestId,
        error: reason,
      });
    } finally {
      await web.dispose();
    }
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
      "still being checked",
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
    const oldSchema = JSON.parse(await readFile(f.path, "utf8"));
    delete oldSchema.bannerShownAtUtc;
    const bytes = JSON.stringify(oldSchema);
    await writeFile(f.path, bytes);
    for (const start of ["first reader", "next reader"])
      await expect(f.make().apply(plan.planId), start).rejects.toThrow(
        "Check for updates again before applying this plan.",
      );
    expect(await readFile(f.path, "utf8")).toBe(bytes);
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
          diagnostics: [
            { code: "update.plan-stale", data: null, detail: "Revit census changed", fix: null },
          ],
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
          diagnostics: [
            { code: "update.plan-stale", data: null, detail: "census changed", fix: null },
          ],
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
    await reader.refresh();
    const applying = reader.apply(plan.planId, "automatic");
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

test("the same update handler refuses a same-size rewrite and accepts a newly checked plan", async () => {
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
    const before = await stat(f.path);
    const damaged = "{".repeat(before.size);
    await writeFile(f.path, damaged);
    await utimes(f.path, before.atime, before.mtime);
    const after = await stat(f.path);
    expect([after.ino, after.size, after.mtime.getTime()]).toEqual([
      before.ino,
      before.size,
      before.mtime.getTime(),
    ]);
    expect((await send(plan.planId)).status).toBe(409);
    expect(applied).toBe(1);
    expect(await readFile(f.path, "utf8")).toBe(damaged);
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
