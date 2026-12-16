/**
 * The Families reader's reuse branches, in process: the real reader, the real `heavyReadCacheLayer`
 * on `:memory:` SQLite, and a Layer swap of `readNative` that replays a small Revit model and counts
 * phases. It proves the host branch logic only; live Revit proves the verdicts
 * (`dotnet/Pe.Revit.Tests/LibraryBehavior/LoadedFamiliesReadTests.cs`).
 */
import {
  bindWork,
  documentKeySchema,
  type AppliedFilter,
  type FamiliesObservation,
} from "@pe/host-contracts/agent";
import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";
import { FamiliesReader, type FamiliesReaderPorts } from "@pe/families-host";
import {
  HeavyReadCache,
  RevitFleet,
  type FleetDocument,
  type RevitSessionRef,
} from "@pe/host-core";
import { heavyReadCacheLayer } from "@pe/host-core/cache";
import { Context, Effect, Layer, Stream } from "effect";
import { describe, expect } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { adaptiveWork } from "../src/adaptive-work.ts";
import { fleetRosterRow } from "../src/fleet-helpers.ts";
import { makeFamiliesHeavyStore } from "../src/heavy-read-stores.ts";
import { effectTest } from "./effect-test.ts";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Request = RevitMatrixLoadedFamilies.Req.Request;
type Verdict = "Unaffected" | "Counts" | "Authored" | "Unknown";

const DOC = documentKeySchema.parse("doc:families-reuse");
const SOURCE = documentKeySchema.parse("doc:families-reuse-central");
const FENCE = { incarnationId: "inc", openId: "open-1", keyEpoch: 1 };
const WORK = bindWork("families", DOC);
const FILTER: AppliedFilter = {
  categoryNames: ["Air Terminals"],
  familyNames: [],
  placementScope: "AllLoaded",
};
const SESSION: RevitSessionRef = {
  sessionId: "bridge",
  sdkSessionId: "sdk",
  year: 2026,
  buildStamp: null,
  process: { id: 123, startUtcUnixMs: 1000, instanceId: "inc" },
  selector: { lane: null, serviceName: null, sourceRoot: null, installedRoot: null },
};
const CHANGED = "The project changed during the Families read. Read again.";
const RANK: Record<Verdict, number> = { Unaffected: 0, Counts: 1, Authored: 2, Unknown: 3 };

/**
 * The Revit side: an SDK edit log Check judges, two families, the in-session shadow of authored
 * records (`DocShadow`), and the phases the host asked for.
 */
class Model {
  revision = 1;
  readonly edits: { revision: number; verdict: Verdict; familyIds: number[] }[] = [];
  readonly placed = new Map([
    [1, 2],
    [2, 0],
  ]);
  readonly authored = new Map([
    [1, 1],
    [2, 1],
  ]);
  /** Authored records Extract stored; an authored edit evicts its family, an unknown one clears all. */
  readonly shadow = new Set<number>();
  duringExtract: (() => void) | undefined;
  /** What the next final Matrix leaves incomplete, as `LoadedFamiliesMatrixCollector` reports it. */
  incomplete: "samples" | "family" | undefined;

  edit(verdict: Verdict, familyIds: number[] = []) {
    this.revision++;
    this.edits.push({ revision: this.revision, verdict, familyIds });
    if (verdict === "Counts") this.placed.set(1, this.placed.get(1)! + 1);
    if (verdict === "Unknown") this.shadow.clear();
    for (const id of familyIds) {
      this.authored.set(id, this.authored.get(id)! + 1);
      this.shadow.delete(id);
    }
  }

  basis(revision: number) {
    return { key: DOC, source: SOURCE, fence: FENCE, revision };
  }

  authoredSnapshot(familyId: number): RevitMatrixLoadedFamilies.Res.AuthoredFamilySnapshot {
    return {
      familyId,
      familyUniqueId: `uid-${familyId}`,
      familyName: `Family ${familyId}`,
      categoryName: "Air Terminals",
      versionGuid: null,
      typeNames: [`Type v${this.authored.get(familyId)}`],
      authoredParameters: [],
      issues: [],
      isPartial: false,
    };
  }

  respond(input: Request): Matrix {
    switch (input.phase) {
      case "Check": {
        const since = input.since!;
        const edits = this.edits.filter((edit) => edit.revision > since.revision);
        const verdict = edits.reduce<Verdict>(
          (worst, edit) => (RANK[edit.verdict] > RANK[worst] ? edit.verdict : worst),
          "Unaffected",
        );
        return {
          families: [],
          issues: [],
          relevance: {
            verdict,
            familyIds: verdict === "Authored" ? edits.flatMap((edit) => edit.familyIds) : [],
            span: { before: since, after: this.basis(this.revision) },
            reason: verdict === "Unknown" ? "An edit named no elements." : null,
          },
        } as Matrix;
      }
      case "Prepare":
        return {
          families: [],
          authoredSnapshots: [...this.shadow].map((familyId) => this.authoredSnapshot(familyId)),
          issues: [],
          source: {
            families: [1, 2].map((familyId) => ({
              familyId,
              familyUniqueId: `uid-${familyId}`,
              familyName: `Family ${familyId}`,
              categoryName: "Air Terminals",
              typeCount: 1,
              placedInstanceCount: this.placed.get(familyId)!,
              types: [],
            })),
            revitVersion: "2026",
            version: "saved",
            copyPath: null,
            copyRefusal: "Reading unsaved changes in this instance.",
          },
        };
      case "Extract": {
        const during = this.duringExtract;
        this.duringExtract = undefined;
        during?.();
        this.shadow.add(input.familyId!);
        return {
          families: [],
          authoredSnapshots: [this.authoredSnapshot(input.familyId!)],
          issues: [],
          elapsedMs: 1,
        };
      }
      default: {
        // The final Matrix decorates the supplied AuthoredFamilySnapshot records with project values and,
        // like the real collector (`LoadedFamiliesFormulaCollector.Supplement`), carries each record's
        // issues into its FamilySnapshotRecord output.
        const incomplete = this.incomplete;
        this.incomplete = undefined;
        const families = (input.snapshots ?? []).map(({ authoredParameters, ...record }) => ({
          ...record,
          parameters: authoredParameters,
          issues: [
            ...record.issues,
            {
              code: "ProjectValuesCollected",
              severity: "Info" as const,
              message: record.familyName,
            },
            ...(incomplete === "family" && record.familyId === 1
              ? [
                  {
                    code: "ProjectValuesFailed",
                    severity: "Error" as const,
                    message: record.familyName,
                  },
                ]
              : []),
          ],
          isPartial: incomplete === "family" && record.familyId === 1,
          placedInstanceCount: this.placed.get(record.familyId)!,
          scheduleNames: [],
        }));
        return {
          families,
          issues:
            incomplete === "samples"
              ? [
                  {
                    code: "LoadedFamiliesMatrixSamplesTruncated",
                    severity: "Warning",
                    message: "child collections were truncated",
                  },
                ]
              : [],
          page: { totalCount: families.length, returnedCount: families.length, isTruncated: false },
        };
      }
    }
  }
}

const harness = Effect.gen(function* () {
  const model = new Model();
  const phases: string[] = [];
  const row = (): FleetDocument => ({
    sessionId: SESSION.sessionId,
    act: { key: DOC, fence: FENCE },
    title: "Model",
    isActive: true,
    changeRevision: model.revision,
    source: SOURCE,
    connection: "connection-1",
  });
  const fleet = RevitFleet.of({
    roster: Effect.sync(() => ({ sessions: [SESSION], documents: [row()], complete: true })),
    events: Stream.empty,
    dispatch: () => Effect.die(Error("The harness replays native reads through readNative.")),
    opState: () => Effect.die(Error("The harness replays native reads through readNative.")),
    cancel: () => Effect.void,
  });
  const ports: FamiliesReaderPorts = {
    store: makeFamiliesHeavyStore,
    documentRow: fleetRosterRow,
    readNative: (_fleet, _target, _key, input) =>
      Effect.sync(() => {
        phases.push(input.phase ?? "Matrix");
        return model.respond(input);
      }),
    workerDocument: () => Effect.succeed(undefined),
    sdk: () => Effect.fail(Error("The harness starts no Revit.")),
    workerLaunch: { snapshot: false },
    scratch: () => Promise.reject(Error("The harness copies no files.")),
    canStartWorker: () => false,
    schedule: adaptiveWork,
    costs: { read: Effect.succeed(undefined), update: () => Effect.void },
  };
  const mem = createInMemoryTestLayer();
  const context = yield* Layer.build(
    FamiliesReader.layer(Effect.succeed(ports)).pipe(
      Layer.provideMerge(heavyReadCacheLayer),
      Layer.provideMerge(Layer.succeed(RevitFleet, fleet)),
      Layer.provideMerge(mem.layer),
    ),
  );
  const reader = Context.get(context, FamiliesReader);
  const store = makeFamiliesHeavyStore(Context.get(context, HeavyReadCache));
  const read = () =>
    Effect.promise(() => {
      phases.length = 0;
      return reader.read({
        readId: crypto.randomUUID(),
        work: WORK,
        document: DOC,
        selection: { key: DOC, fence: FENCE },
        filter: FILTER,
      });
    });
  const typeOf = (observation: FamiliesObservation, familyId: number) =>
    observation.result.families.find((family) => family.familyId === familyId);
  return { model, phases, read, store, typeOf };
});

const full = { check: 1, prepare: 1, extract: 2, matrix: 1 };

describe("Families reader reuses a prior reading by Revit's relevance verdict", () => {
  effectTest(
    "Unaffected copies the prior reading as a new observation and sends nothing but Check",
    () =>
      Effect.gen(function* () {
        const { model, phases, read, store } = yield* harness;
        const first = yield* read();
        expect(first.progress?.state).toBe("complete");
        expect(first.phases).toEqual(full);
        expect(first.reuse).toBeUndefined();

        model.edit("Unaffected"); // a wall moved
        const second = yield* read();
        expect(phases).toEqual(["Check"]);
        expect(second.phases).toEqual({ check: 1, prepare: 0, extract: 0, matrix: 0 });
        expect(second.reuse).toEqual({
          from: first.id,
          through: { before: model.basis(1), after: model.basis(2) },
          verdict: "Unaffected",
        });
        expect(second.id).not.toBe(first.id);
        expect(second.documentMark).toMatchObject({ changeRevision: 2, source: SOURCE });
        expect(second.result.families).toEqual(first.result.families);
        expect((yield* Effect.promise(() => store.families(first.id))).id).toBe(first.id);
        expect((yield* Effect.promise(() => store.latestFamilies(WORK)))?.id).toBe(second.id);
      }),
  );

  effectTest(
    "Counts reads again from Prepare over the shadow's authored records, never the prior reading's",
    () =>
      Effect.gen(function* () {
        const { model, phases, read, typeOf } = yield* harness;
        const first = yield* read();
        model.edit("Counts"); // an instance of family 1 placed in empty space
        const second = yield* read();
        // mk-j3-1: a recount over the prior reading's records re-added its issues.
        expect(second.result.families.map((family) => family.issues)).toEqual(
          first.result.families.map((family) => family.issues),
        );
        expect(phases).toEqual(["Check", "Prepare", "Matrix", "Check"]);
        expect(second.phases).toEqual({ check: 2, prepare: 1, extract: 0, matrix: 1 });
        expect(second.reuse).toBeUndefined();
        expect(typeOf(first, 1)?.placedInstanceCount).toBe(2);
        expect(typeOf(second, 1)?.placedInstanceCount).toBe(3);
        expect(second.result.families).toEqual(
          first.result.families.map((family) => ({
            ...family,
            placedInstanceCount: model.placed.get(family.familyId),
          })),
        );
      }),
  );

  effectTest("Authored and Unknown read in full and carry no reuse", () =>
    Effect.gen(function* () {
      const { model, read, typeOf } = yield* harness;
      yield* read();
      model.edit("Authored", [2]); // a type parameter of family 2 changed
      const authored = yield* read();
      expect(authored.reuse).toBeUndefined();
      expect(authored.phases).toEqual({ ...full, check: 2, extract: 1 });
      expect(typeOf(authored, 2)?.typeNames).toEqual(["Type v2"]);

      model.edit("Unknown"); // an empty rollback
      const unknown = yield* read();
      expect(unknown.reuse).toBeUndefined();
      expect(unknown.phases).toEqual({ ...full, check: 2 });
      expect(unknown.documentMark?.changeRevision).toBe(3);
    }),
  );

  effectTest("an unrelated edit during a read passes; an authored one refuses", () =>
    Effect.gen(function* () {
      const { model, read, typeOf } = yield* harness;
      model.duringExtract = () => model.edit("Unaffected");
      const tolerated = yield* read();
      expect(tolerated.progress?.state).toBe("complete");
      expect(tolerated.documentMark?.changeRevision).toBe(2);
      expect(typeOf(tolerated, 1)?.typeNames).toEqual(["Type v1"]);

      model.edit("Unknown");
      model.duringExtract = () => model.edit("Authored", [1]);
      const refused = yield* read();
      expect(refused.progress).toMatchObject({ state: "failed", message: CHANGED });
    }),
  );

  for (const incomplete of ["samples", "family"] as const)
    effectTest(`a reading with ${incomplete} incompleteness is read again, never copied`, () =>
      Effect.gen(function* () {
        const { model, phases, read } = yield* harness;
        model.incomplete = incomplete;
        const partial = yield* read();
        expect(partial.progress?.state).toBe("complete");

        model.edit("Unaffected"); // a wall moved
        const second = yield* read();
        expect(second.reuse).toBeUndefined();
        expect(phases).toEqual(["Prepare", "Matrix", "Check"]);
        expect(second.result.families.every((family) => !family.isPartial)).toBe(true);
      }),
    );
});
