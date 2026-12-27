import { expect, test } from "vite-plus/test";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import { mintContext } from "../src/page-identity.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { bootRehearsalHost, peDbAll, type RehearsalAsk } from "./space-host.ts";
import {
  DOC,
  FENCE,
  scenePsc1,
  sha,
  stage,
  TRIAL_DUCT,
  trialRegion,
} from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const TRIAL_DUCT_2 = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba2";
const RECIPE_A = sha(new TextEncoder().encode("recipe-a"));
const RECIPE_B = sha(new TextEncoder().encode("recipe-b"));

const rehearsalRows = (host: { dbPath: string }) =>
  peDbAll<{ ns: string; key: string; value: string }>(
    host,
    "SELECT ns, key, value FROM kv WHERE ns LIKE 'rehearsal%' ORDER BY ns, key",
  );

const bound = (req: RehearsalAsk, recipeSha256: string, createdUniqueIds: string[] = []) => ({
  run: req.run,
  recipeSha256,
  alternative: req.alternative,
  documentKey: DOC,
  openingFence: FENCE,
  createdUniqueIds,
});
const unopened = {
  opened: false,
  revisionBefore: 5,
  revisionAfter: 5,
  opaque: false,
  rollbackSucceeded: null,
  confirmed: false,
  residue: [],
  checksPerformed: [],
};

const withHost =
  (run: (booted: Awaited<ReturnType<typeof bootRehearsalHost>>) => Promise<void>) => async () => {
    const booted = await bootRehearsalHost("pe-j9-integrity-");
    try {
      await run(booted);
    } finally {
      await booted.close();
    }
  };

test(
  "CE-1: a Pod note may cite a rehearsal observation",
  withHost(async ({ host, state, alternative, call }) => {
    const alt = await alternative("A");
    const region = stage(host.stateDir, trialRegion());
    state.next = (req) =>
      rehearsalOutcome(bound(req, RECIPE_A, [TRIAL_DUCT]), { region: region.receipt });
    const ran = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: alt,
    });
    expect(ran.status, ran.text).toBe(200);
    const observationId = JSON.parse(
      rehearsalRows(host).find((r) => r.key === ran.json.run)!.value,
    ).observationId;
    expect(observationId).toMatch(/^[a-f0-9]{64}$/);
    const note = await host.http(
      "/actions",
      {
        id: crypto.randomUUID(),
        key: "pod.member.write",
        target: { kind: "host" },
        input: {
          pod: "review-pod",
          path: "notes.md",
          content: `Compare against rehearsal observation ${observationId}`,
        },
      },
      human,
    );
    expect([note.status, note.json.state], note.text).toEqual([202, "running"]);
  }),
  120_000,
);

test(
  "CE-3: a refused first run pins nothing; another recipe's incident is kept, then refused",
  withHost(async ({ host, state, alternative, call }) => {
    const pinned = await alternative("Pin");

    state.next = (req) =>
      rehearsalOutcome(bound(req, RECIPE_A), {
        state: "refused",
        restoration: unopened,
        systems: [],
        reason: "Rehearsal could borrow elements on a workshared document.",
      });
    const before = host.wire.count();
    const first = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: pinned,
    });
    expect(first.json.reason).toContain("workshared");
    expect(host.wire.keys().slice(before)).toEqual(["rehearsal.native-run"]);
    expect([first.status, first.json.state]).toEqual([200, "refused"]);

    state.next = (req) => rehearsalOutcome(bound(req, RECIPE_B));
    const valid = await call("rehearsal.run", {
      kind: "duct-heal",
      optionCount: 1,
      alternative: pinned,
    });
    expect([valid.status, valid.json.state]).toEqual([200, "confirmed"]);

    state.next = (req) =>
      rehearsalOutcome(bound(req, RECIPE_A, [TRIAL_DUCT_2]), {
        state: "incident",
        restoration: {
          opened: true,
          revisionBefore: 5,
          revisionAfter: 9,
          opaque: true,
          rollbackSucceeded: false,
          confirmed: false,
          residue: [
            { elementId: 777, uniqueId: TRIAL_DUCT_2, kind: "rollback-failed", detail: "failed" },
          ],
          checksPerformed: ["rollback-status", "document-dirty-state"],
        },
        reason: "Rollback failed!",
      });
    const incidentRun = crypto.randomUUID();
    const incident = await call("rehearsal.run", {
      kind: "duct-heal",
      run: incidentRun,
      alternative: pinned,
    });
    expect([incident.status, incident.json?.error?.code]).toEqual([
      409,
      "rehearsal.recipe-mismatch",
    ]);
    expect(incident.json.error.message).toContain(`Run ${incidentRun} is kept as incident.`);
    const kept = rehearsalRows(host).find((r) => r.ns === "rehearsal_run" && r.key === incidentRun);
    expect(JSON.parse(kept!.value)).toMatchObject({
      state: "incident",
      createdUniqueIds: [TRIAL_DUCT_2],
    });
  }),
  120_000,
);

test(
  "CE-4: an incident's picture is never served; a read-only Page cannot rehearse",
  withHost(async ({ host, state, alternative, call }) => {
    const honesty = await alternative("Honesty");

    const staged = stage(host.stateDir, { ...trialRegion(), scene: scenePsc1 });
    state.next = (req) =>
      rehearsalOutcome(bound(req, RECIPE_A), {
        region: staged.receipt,
        restoration: {
          ...rehearsalOutcome(bound(req, RECIPE_A)).restoration,
          residue: [{ elementId: 99, uniqueId: null, kind: "still-present", detail: "changed" }],
        },
      });
    const incident = await call("rehearsal.run", { kind: "duct-heal", alternative: honesty });
    expect([incident.status, incident.json.state]).toEqual([200, "incident"]);
    const picture = await host.get(`/pe/space/scenes/${sha(scenePsc1)}/artifact`, human);
    expect(picture.status).toBe(404);

    const page = {
      kind: "page",
      page: "page:@test/demo",
      initiator: { kind: "human", via: "local" },
    } as const;
    const rows = rehearsalRows(host);
    const wire = host.wire.keys().length;
    state.next = (req) => rehearsalOutcome(bound(req, RECIPE_B));
    const pageRun = await host.inProc.fetch({
      requestId: crypto.randomUUID(),
      caller: page,
      readOnly: true,
    })("/call", {
      method: "POST",
      headers: { "content-type": "application/json", [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC },
      body: JSON.stringify({
        key: "rehearsal.run",
        request: { kind: "duct-heal", alternative: honesty },
      }),
    });
    expect(pageRun.status).toBe(403);
    expect(await pageRun.text()).toContain("auth.read-only");
    expect(host.wire.keys().length).toBe(wire);
    expect(rehearsalRows(host)).toEqual(rows);
  }),
  120_000,
);
