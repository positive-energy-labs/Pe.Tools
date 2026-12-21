import {
  actionReceiptSchema,
  bindWork,
  subjectCode,
  touchedSchema,
} from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { ActionJournal, SpaceObservations, writer } from "@pe/host-core";
import { RehearsalOutcomes } from "@pe/host-core/rehearsal";
import { Context, Effect, Option } from "effect";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { connOf } from "../../../products/ducts/domain/src/snapshot.fixture.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { settle } from "./settle.ts";
import { bootSpaceHost, NATIVE_REHEARSAL, peDbGet, type RehearsalAsk } from "./space-host.ts";
import {
  DOC,
  FENCE,
  scenePsc1,
  sha,
  stage,
  trialRegion,
  TRIAL_DUCT,
  TRIAL_ELEMENT,
} from "./space-snapshot-fixtures.ts";

const rollbackError = "The rollback group did not close cleanly.";
const stepFailure = "Recipe interrupted after the level commit.";
// Separate fixture IDs from the earlier confirmation. The Windows proof checks the
// native survivor by both keys. Here the host must retain that pairing through reopen.
const survivor = {
  elementId: 900002,
  uniqueId: "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba2",
  kind: "still-present",
  detail: "A created element survived rollback.",
};
const survivorResidue = [
  { elementId: 0, uniqueId: null, kind: "rollback-failed", detail: rollbackError },
  { elementId: 0, uniqueId: null, kind: "modifiable", detail: "A transaction remained open." },
  {
    elementId: 0,
    uniqueId: null,
    kind: "document-dirty-after-rollback",
    detail: "The document dirty state changed.",
  },
  survivor,
];
const cases = [
  {
    kind: "restoration-uncertain",
    transaction: "incident level",
    created: { elementId: TRIAL_ELEMENT, uniqueId: TRIAL_DUCT },
    reason: rollbackError,
    residue: [
      { elementId: 0, uniqueId: null, kind: "restoration-uncertain", detail: rollbackError },
    ],
  },
  {
    kind: "still-present",
    transaction: "PeSandbox::survivor level",
    created: survivor,
    reason: [...survivorResidue.map((r) => r.detail), stepFailure].join(" "),
    residue: survivorResidue,
  },
];
const target = { kind: "document", key: DOC, fence: FENCE };

test.each(cases)(
  "$kind incident and failed duct rehearsal retain original evidence across host reopen",
  proveIncident,
  60_000,
);

async function proveIncident({
  kind,
  transaction,
  created,
  reason,
  residue,
}: (typeof cases)[number]) {
  const touched = touchedSchema.parse({
    kind: "wrote",
    transactions: [transaction],
    added: 1,
    modified: 0,
    deleted: 0,
  });
  const evidence = {
    state: "incident",
    reason,
    createdElementIds: [created.elementId],
    createdUniqueIds: [created.uniqueId],
    restoration: { opened: true, rollbackSucceeded: false, confirmed: false, residue },
  };
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-incident-"));
  const human = mintContext({ kind: "human", via: "local" });
  const ducts = structuredClone(snapshot);
  ducts.systems[0]!.isWellConnected = true;
  ducts.nodes
    .find((node) => node.kind === "fitting")!
    .connectors.push(
      connOf(3, null, {
        point: [2, 0, 1],
        flowCfm: 0,
        classification: "Supply Air",
        diameterIn: 8,
      }),
    );
  let staged: ReturnType<typeof stage> | undefined;
  const boot = () =>
    bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      effects: (key) =>
        key === "ducts.heal.preview"
          ? { verdict: "failed", code: "RehearsalRestorationIncident", detail: reason, touched }
          : key === NATIVE_REHEARSAL && staged
            ? { verdict: "ok", touched }
            : undefined,
      reply: (key, body) => {
        if (key === "ducts.snapshot.walk" || key === "ducts.snapshot.roster") return ducts;
        if (key !== NATIVE_REHEARSAL) return null;
        const { run, alternative } = body as RehearsalAsk;
        const prior = rehearsalOutcome({
          run,
          alternative,
          recipeSha256: "c".repeat(64),
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [TRIAL_DUCT],
          createdElementIds: [TRIAL_ELEMENT],
        });
        return nativeResponseSchema(NATIVE_REHEARSAL).parse(
          staged
            ? {
                ...prior,
                ...evidence,
                systems: [],
                region: staged.receipt,
                restoration: {
                  ...prior.restoration,
                  ...evidence.restoration,
                  checksPerformed:
                    kind === "still-present" ? prior.restoration.checksPerformed : [],
                },
              }
            : prior,
        );
      },
    });
  let host = await boot();
  const call = (key: string, request: unknown) =>
    host.http("/call", { key, request }, human, { document: DOC });
  try {
    const point = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
    const fork = async (name: string) => {
      const result = await host.http(
        "/pe/alternatives",
        { document: DOC, point: point.json.id, name },
        human,
      );
      expect(result.status, result.text).toBe(200);
      return { id: result.json.alternativeId, revision: 0 };
    };
    const alternative = await fork("Try placement");
    const request = { kind: "placement-commit", placement: { level: "Level 9" }, alternative };
    const confirmed = await host.http(
      "/pe/do",
      { key: "op:rehearsal.run", target, input: request },
      human,
    );
    expect(confirmed.json, confirmed.text).toMatchObject({
      kind: "executed",
      result: { data: { state: "confirmed" } },
    });
    const first = confirmed.json.result.data.run;
    const through = () => settle(Context.get(host.context, SpaceObservations).committedThrough);
    const before = await through();
    staged = stage(host.stateDir, { ...trialRegion(created), scene: scenePsc1 });
    const incident = await call("rehearsal.run", request);
    expect(incident.status, incident.text).toBe(200);
    const returned = nativeResponseSchema(NATIVE_REHEARSAL).parse(incident.json);
    expect(returned).toMatchObject({ ...evidence, alternative, region: null });
    expect(existsSync(staged.folder)).toBe(false);
    const run = returned.run;
    expect(run).not.toEqual(first);
    const fresh = await fork("First attempt");
    staged = stage(host.stateDir, trialRegion(created));
    const only = await call("rehearsal.run", { ...request, alternative: fresh });
    expect(only.status, only.text).toBe(200);
    expect(only.json).toMatchObject({ ...evidence, alternative: fresh, region: null });
    expect(existsSync(staged.folder)).toBe(false);

    // Drive the real duct product's Work preparation, preview and journal settlement.
    const by = await settle(
      writer({
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "local" },
        readOnly: false,
      }).pipe(Effect.provide(host.context)),
    );
    const ductsKey = bindWork("duct-systems", DOC);
    for (const key of [bindWork("fans", DOC), ductsKey]) {
      const start = await host.readRuntime.workspace!.start(key, {}, by, crypto.randomUUID());
      expect(start.ok).toBe(true);
    }
    const route = "/pe/route-state/duct-systems";
    const query = "?target=" + encodeURIComponent(DOC);
    const current = await host.get(route + query, human);
    const write = await host.http(
      route + "/apply" + query,
      {
        expectedRevision: JSON.parse(new TextDecoder().decode(current.bytes)).revision,
        press: crypto.randomUUID(),
        label: "Cap the vacant end",
        patches: [
          {
            path: ["writeIntent", "edit"],
            value: { value: { groups: [subjectCode({ keyKind: "group", key: "g1" })] } },
          },
        ],
      },
      human,
    );
    expect(write.json, write.text).toMatchObject({ ok: true });
    const id = crypto.randomUUID();
    const action = await host.http(
      "/actions",
      {
        id,
        key: "ducts.rehearse-heal",
        target: { ...target, session: "revit-space-session" },
        input: { work: { key: ductsKey, revision: write.json.revision } },
      },
      human,
    );
    expect(action.status, action.text).toBe(202);
    const journal = () => settle(Context.get(host.context, ActionJournal).wait(id));
    const failed = await journal();
    expect(failed, JSON.stringify(failed)).toMatchObject({
      state: "failed",
      error: expect.stringContaining(reason),
    });
    expect(host.wire.keys()).toContain("ducts.heal.preview");

    staged = undefined;
    const { dbPath } = host;
    await host.close();
    const disk = peDbGet<{ value: string }>(
      { dbPath },
      "SELECT value FROM kv WHERE ns='rehearsal_run' AND key=?",
      run,
    );
    host = await boot();
    expect(host.dbPath).toBe(dbPath);
    expect(disk).toBeDefined();
    expect(JSON.parse(disk!.value)).toMatchObject({ ...evidence, run, alternative, region: null });
    expect(await through()).toBe(before);
    expect((await host.get("/pe/space/scenes/" + sha(scenePsc1) + "/artifact", human)).status).toBe(
      404,
    );
    const store = Context.get(host.context, RehearsalOutcomes);
    const row = Option.getOrThrow(await settle(store.get(run)));
    expect(row).toMatchObject({
      ...evidence,
      run,
      alternative,
      claimed: "incident",
      observationId: null,
      region: null,
    });
    expect(await settle(store.ofRevision(fresh))).toMatchObject({
      standing: { ...evidence, run: only.json.run },
      rehearsal: null,
    });
    const revision = await settle(store.ofRevision(alternative));
    expect(revision.runs[0]).toEqual(row);
    expect(revision.rehearsal).toMatchObject({ run: first, state: "confirmed" });
    expect(revision.standing?.run).toBe(first);
    if (kind === "still-present") {
      const reopened = revision.runs[0]!;
      const retained = reopened.restoration.residue.find((r) => r.kind === "still-present");
      expect(retained).toEqual(survivor);
      expect(reopened.createdElementIds).toEqual([retained!.elementId]);
      expect(reopened.createdUniqueIds).toEqual([retained!.uniqueId]);
      expect(reopened.reason).toContain(stepFailure);
      expect(reopened.reason).toContain(rollbackError);
    }
    const compare = await call("decision.compare", {
      document: DOC,
      left: { kind: "alternative", alternativeId: alternative.id, revision: 0 },
      right: { kind: "live" },
    });
    expect(compare.json, compare.text).toMatchObject({
      left: {
        rehearsals: [
          { run, state: "incident", reason, answering: false },
          { run: first, state: "confirmed", answering: true },
        ],
      },
    });
    const timeline = await host.http(
      "/pe/reads/value",
      { read: "shell.timeline", args: { document: DOC } },
      human,
    );
    expect(timeline.json.value.events).toContainEqual(
      expect.objectContaining({
        kind: "alternative-fork",
        target: expect.objectContaining({
          id: alternative.id,
          evidence: expect.arrayContaining([
            expect.objectContaining({
              kind: "rehearsal",
              subject: run,
              state: "incident",
              text: expect.stringContaining(reason),
            }),
            expect.objectContaining({ kind: "rehearsal", subject: first, state: "confirmed" }),
          ]),
        }),
      }),
    );
    expect(host.wire.rehearsals).toHaveLength(0);
    const count = host.wire.count();
    const build = await host.http(
      "/pe/do",
      {
        id: crypto.randomUUID(),
        key: "op:placement.build.apply",
        target,
        input: { action: "convert", rehearsalRunId: run },
      },
      human,
    );
    expect(build.status, build.text).toBe(200);
    expect(build.json).toMatchObject({ kind: "refused", code: "rehearsal.not-confirmed" });
    expect(host.wire.count()).toBe(count);
    const stored = peDbGet<{ receipt_json: string }>(
      host,
      "SELECT receipt_json FROM command WHERE id=? AND state='failed'",
      id,
    );
    const receipt = actionReceiptSchema.parse(JSON.parse(stored!.receipt_json));
    expect(await journal()).toMatchObject({
      state: "failed",
      error: expect.stringContaining(reason),
      steps: receipt.steps,
    });
    expect(receipt).toMatchObject({
      state: "failed",
      error: expect.stringContaining(reason),
      steps: [{ state: "failed", touched }],
    });
    expect(
      peDbGet(
        host,
        "SELECT state FROM op_attempt WHERE command_id=? AND op_key='ducts.heal.preview'",
        id,
      ),
    ).toMatchObject({ state: "failed" });
  } finally {
    await host.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}
