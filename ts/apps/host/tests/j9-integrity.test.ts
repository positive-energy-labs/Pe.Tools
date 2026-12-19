/**
 * J9 integrity through the host doors: the non-author review's counterexamples (HOLD on
 * `lp/native-host` @ `4449ca0d9`), each asserting what the host must do instead. A loopback host
 * over its own on-disk pe.db, a scripted Revit wire standing in for the native producer, and rows
 * read straight from pe.db. Zero mocks.
 *
 * - CE-1c: adopting an alternative whose Work names a created element (as the host handed it out)
 *   is refused `rehearsal.not-reality`.
 * - CE-1d: a Pod file citing a rehearsal observation ID is not a Revit write; it is not refused.
 * - CE-3: a refused first run pins nothing; another recipe's restoration incident is kept.
 * - CE-4c: an incident's staged picture is never served.
 * - CE-4d: a read-only Page cannot run a rehearsal or write rehearsal rows.
 */
import {
  canonicalTargetKey,
  parameterValuesWork,
  type CanonicalTarget,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { trialIdentity } from "@pe/host-core/rehearsal";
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
  checksPerformed: ["not-opened"],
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
  "CE-1: adoption naming a created element is refused; a Pod note citing an observation is not",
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
    const [handed] = ran.json.createdUniqueIds as string[];
    expect(handed).toBe(trialIdentity(ran.json.run, TRIAL_DUCT));
    const observationId = rehearsalRows(host).find((r) => r.ns === "rehearsal_region")!.value;

    // CE-1c: the alternative may hold it (alternative Work is not live), but adopting it into
    // live Work is refused, and live Work does not move.
    const paramKey = parameterValuesWork(DOC as DocumentKey);
    const target: CanonicalTarget = {
      ownerKind: "element",
      stableTargetId: handed!,
      parameterId: -1002001,
      scope: "instance",
    };
    const revised = await host.http(
      `/pe/alternatives/${alt.id}/work`,
      {
        expectedRevision: 0,
        work: [
          {
            key: paramKey,
            doc: {
              targets: {
                [canonicalTargetKey(target)]: { target, name: "Comments", value: "Adopted" },
              },
            },
          },
        ],
      },
      human,
    );
    expect(revised.status, revised.text).toBe(200);
    const adopted = await host.http(
      `/pe/alternatives/${alt.id}/adopt`,
      { expectedRevision: 1, resolutions: [], views: [] },
      human,
    );
    // The alternatives door reports refusals as invalid requests; the refusal is named inside.
    expect(adopted.status, adopted.text).toBe(409);
    expect(adopted.json.error.message).toContain(
      `'${handed}' is an element a rehearsal created; rehearsal elements never address real writes.`,
    );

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
        method: null,
        state: "refused",
        route: { kind: "refused", reason: "invalid-option-count", detail: "optionCount=0" },
        restoration: unopened,
        systems: [],
        reason: "optionCount=0",
      });
    const first = await call("rehearsal.run", {
      kind: "duct-heal",
      optionCount: 0,
      alternative: pinned,
    });
    expect([first.status, first.json.state]).toEqual([200, "refused"]);
    expect(rehearsalRows(host).filter((r) => r.ns === "rehearsal_pin")).toEqual([]);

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
          checksPerformed: ["rollback-status", "modified-element-geometry"],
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
    // The row is spelled once on the way in; the bare set is its private column beside it.
    expect(JSON.parse(kept!.value)).toMatchObject({
      state: "incident",
      createdUniqueIds: [trialIdentity(incidentRun, TRIAL_DUCT_2)],
    });
    const privateSet = rehearsalRows(host).find(
      (r) => r.ns === "rehearsal_created" && r.key === incidentRun,
    );
    expect(JSON.parse(privateSet!.value)).toEqual({ uniqueIds: [TRIAL_DUCT_2], elementIds: [] });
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
          opened: true,
          revisionBefore: 5,
          revisionAfter: 9,
          opaque: true,
          rollbackSucceeded: true,
          confirmed: false,
          residue: [{ elementId: 99, uniqueId: null, kind: "digest-mismatch", detail: "changed" }],
          checksPerformed: ["rollback-status", "modified-element-geometry"],
        },
      });
    const incident = await call("rehearsal.run", { kind: "duct-heal", alternative: honesty });
    expect([incident.status, incident.json.state]).toEqual([200, "incident"]);
    const picture = await host.get(`/pe/space/scenes/${sha(scenePsc1)}/artifact`, human);
    expect(picture.status).toBe(404);

    // CE-4d: a Page is a read-only caller: refused before Revit sees anything, nothing kept.
    const page = mintContext({ kind: "page", page: "page:@test/demo" });
    const rows = rehearsalRows(host);
    const wire = host.wire.keys().length;
    state.next = (req) => rehearsalOutcome(bound(req, RECIPE_B));
    const pageRun = await call("rehearsal.run", { kind: "duct-heal", alternative: honesty }, page);
    expect([pageRun.status, pageRun.json?.error?.code]).toEqual([403, "rehearsal.read-only"]);
    expect(host.wire.keys().length).toBe(wire);
    expect(rehearsalRows(host)).toEqual(rows);
  }),
  120_000,
);
