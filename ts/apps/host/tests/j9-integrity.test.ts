/**
 * J9 integrity through the host doors: the non-author review's counterexamples (HOLD on
 * `lp/native-host` @ `4449ca0d9`), each asserting what the host must do instead. A loopback host
 * over its own on-disk pe.db, a scripted Revit wire standing in for the native producer, and rows
 * read straight from pe.db. Zero mocks.
 *
 * - CE-1d: a Pod file citing a rehearsal observation ID is not a Revit write; it is not refused.
 * - CE-3: a refused first run pins nothing; another recipe's restoration incident is kept.
 * - CE-4c: an incident's staged picture is never served.
 * - CE-4d: a read-only Page cannot run a rehearsal or write rehearsal rows.
 */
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

/** Every rehearsal row pe.db holds, by namespace. */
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

/** Each case on its own rehearsal host, closed after. */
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
    // CE-1d: a Pod note citing the rehearsal observation ID writes a host file, not Revit.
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

    // CE-4c: Revit claimed confirmed, but its restoration left residue: an incident whose staged
    // region and picture are dropped, never kept or served.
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

    // CE-4d: the same Page can read but cannot retain evidence without a Writer.
    const page = { kind: "page", page: "page:@test/demo" } as const;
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
