import { fixtureDocumentKey } from "../../packages/agent-contracts/tests/document-fixture.ts";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  stateRoot,
  stateScope,
  stateTree,
} from "../../packages/host-contracts/src/service-identity.ts";

export const CONVERSATION_THREADS = {
  office: "cac00000-0000-4000-8000-000000000001",
  empty: "cac00000-0000-4000-8000-000000000002",
  unsaved: "cac00000-0000-4000-8000-000000000003",
};
export const OFFICE_ADDRESS = "C:/Models/Office.rvt";
export const UNSAVED_REF = fixtureDocumentKey("closed-session/unsaved-open");

export async function workEvidence(home: string) {
  const dir = stateTree(stateRoot("dev", resolve(home), home)).work;
  return Promise.all(
    (await readdir(dir))
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map(async (file) => {
        const bytes = await readFile(join(dir, file));
        return {
          file,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
          record: JSON.parse(bytes.toString("utf8")),
        };
      }),
  );
}

/** Run before starting the host. Creates real canonical owner files, never a browser store. */
export async function seedConversationWork(homeInput: string, artifactInput: string) {
  const home = resolve(homeInput);
  const artifactDir = resolve(artifactInput);
  if ((await readdir(home).catch(() => [])).length)
    throw Error("PRECONDITION: seed requires an empty isolated product home");
  process.env.PE_TOOLS_PRODUCT_HOME = home;
  process.env.PE_LANE = "dev";
  // Initialize the contract barrel before its consumers; parallel jiti import initialization
  // can expose a half-initialized route catalog through its consumer cycle.
  const { address, bindWork, workKey } =
    await import("../../packages/agent-contracts/src/index.ts");
  const { RouteWorkspace } = await import("../../packages/runtime/src/route-workspace.ts");
  const { createRouteRegistrations } = await import("../../packages/mcps/src/pea/routes.ts");
  const { constructorWorkRegistrations, admittedBuiltinsLayer } =
    await import("../../apps/host/src/admitted-builtins.ts");
  const { fileRouteDocumentStore } = await import("../../apps/host/src/route-document-store.ts");
  const { homeDirs } = await import("../../packages/host-contracts/src/product-paths.ts");
  const { productPathNames } =
    await import("../../packages/host-contracts/src/contracts/product.ts");
  const machine = stateTree(stateRoot("dev", home, home));
  // Authored Pages use the user home, first in the canonical home order; Page state is separate.
  const [pagesRoot] = homeDirs(productPathNames.pagesDirectoryName);
  if (!pagesRoot) throw Error("Seed requires a user Pages home");
  for (const slug of ["chadds-duct-readiness", "chadds-duct-detail"]) {
    const page = join(pagesRoot, slug);
    await mkdir(page, { recursive: true });
    await writeFile(
      join(page, "index.html"),
      `<!doctype html><html><title>${slug}</title><body><h1>${slug}</h1><p>Retained Page proof</p></body></html>`,
    );
  }
  await mkdir(artifactDir, { recursive: true });
  const scope = bindWork("fans", fixtureDocumentKey(OFFICE_ADDRESS));
  const unsavedScope = bindWork("fans", UNSAVED_REF);
  const workspace = new RouteWorkspace({
    registrations: constructorWorkRegistrations(createRouteRegistrations()),
    store: fileRouteDocumentStore(stateScope(machine, machine.work)),
  });
  // Seed through the same admitted builtin enrollment as the HTTP host, not the legacy registry.
  const { Effect, Layer } = await import("effect");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(admittedBuiltinsLayer(workspace));
        yield* Effect.promise(async () => {
          for (const [actor, revision, patches] of [
            [
              "human",
              0,
              [
                {
                  path: ["flows", "UniqueId:fixture-1001", "edit"],
                  value: { value: 100 },
                },
                {
                  path: ["flows", "UniqueId:fixture-1002", "edit"],
                  value: { value: 200 },
                },
              ],
            ],
            [
              "pea",
              1,
              [
                {
                  path: ["flows", "UniqueId:fixture-1002", "edit"],
                  value: { value: 220 },
                },
                {
                  path: ["flows", "UniqueId:fixture-1003", "edit"],
                  value: { value: 300 },
                },
              ],
            ],
          ] as const) {
            for (const key of [scope, unsavedScope]) {
              const result = await workspace.apply(
                key,
                "fans",
                actor === "human"
                  ? { kind: "human", via: "local" }
                  : { kind: "pea", thread: CONVERSATION_THREADS.office },
                patches.map((patch) => ({ ...patch, path: [...patch.path] })),
                revision,
              );
              if (!result.ok) throw Error(`Seed Work refused: ${JSON.stringify(result)}`);
            }
          }
          const census = await workspace.instances();
          if (census.works.length !== 2 || census.works.some((work) => work.unfinished !== 3))
            throw Error(
              "Seed did not produce two real Works with three unique unfinished cells each",
            );
        });
      }),
    ),
  );
  const retainedPage = "15";
  const at = new Date().toISOString();
  const officePlace = {
    id: "cac00000-0000-4000-8000-000000000011",
    route: "fans",
    document: fixtureDocumentKey(OFFICE_ADDRESS),
    work: null,
    fields: { contextRadiusFt: retainedPage },
    at,
  };
  const takeoffsPlace = {
    ...officePlace,
    id: "cac00000-0000-4000-8000-000000000012",
    route: "takeoffs",
    fields: {},
  };
  const unsavedPlace = {
    ...officePlace,
    id: "cac00000-0000-4000-8000-000000000013",
    document: UNSAVED_REF,
    fields: {},
  };
  const { placesKind } = await import("../../apps/host/src/places.ts");
  // Model the records left after the documents closed. An opener cannot target a closed document.
  await writeFile(
    placesKind.in(machine).path,
    JSON.stringify(
      placesKind.schema.parse({
        format: 2,
        places: [officePlace, takeoffsPlace, unsavedPlace],
        selected: null,
        lineage: {},
        lineageThrough: {},
        saveAs: [],
      }),
    ),
  );
  const { seedT3Sessions, retiredFixtureThread } = await import("./t3-sessions.ts");
  const { views, providerEnv } = await seedT3Sessions(home, [
    {
      id: CONVERSATION_THREADS.office,
      title: "Size the office",
      prompt: "Inspect the retained elements",
    },
    { id: CONVERSATION_THREADS.empty, title: "Conversation without Work" },
    { id: CONVERSATION_THREADS.unsaved, title: "Inspect unsaved design" },
    ...(process.env.PE_LANES_REVIEW_SHOTS
      ? [{ id: retiredFixtureThread, title: "Earlier Codex chat", retired: true }]
      : []),
  ]);
  const office = views.find(({ ref }) => ref === CONVERSATION_THREADS.office);
  const run = office?.runs.find(({ phase }) => phase === "completed");
  if (!run) throw Error("The seeded Office session did not complete.");
  const { rememberPlace } = await import("../../apps/host/src/thread-work-context.ts");
  const offices = rememberPlace(
    rememberPlace(
      {
        documents: [
          {
            id: "office-document",
            name: "Office model",
            address: address(OFFICE_ADDRESS),
            key: fixtureDocumentKey(OFFICE_ADDRESS),
          },
        ],
        works: [],
      },
      "fans",
      officePlace,
    ),
    "takeoffs",
    takeoffsPlace,
  );
  const unsaved = rememberPlace(
    {
      documents: [
        {
          id: "unsaved-document",
          name: "Unsaved design",
          address: null,
          key: UNSAVED_REF,
        },
      ],
      works: [],
    },
    "fans",
    unsavedPlace,
  );
  await writeFile(
    join(machine.state, "thread-work.json"),
    JSON.stringify({
      [CONVERSATION_THREADS.office]: offices,
      [CONVERSATION_THREADS.unsaved]: unsaved,
    }),
  );
  const fixture = {
    version: 1,
    productHome: home,
    threads: CONVERSATION_THREADS,
    namesTurn: run.ref.turn,
    workId: workKey(scope),
    workUrl: `/fans?place=${officePlace.id}`,
    takeoffsUrl: `/takeoffs?place=${takeoffsPlace.id}`,
    retainedPage,
    unsavedWorkId: workKey(unsavedScope),
    address: OFFICE_ADDRESS,
    unfinished: 3,
    evidence: await workEvidence(home),
  };
  await writeFile(join(artifactDir, "seed.json"), JSON.stringify(fixture, null, 2));
  return { ...fixture, providerEnv };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.env.PE_TOOLS_PRODUCT_HOME || !process.env.CONVERSATION_WORK_ARTIFACT_DIR)
    throw Error("Set PE_TOOLS_PRODUCT_HOME and CONVERSATION_WORK_ARTIFACT_DIR explicitly");
  console.log(
    JSON.stringify(
      await seedConversationWork(
        process.env.PE_TOOLS_PRODUCT_HOME,
        process.env.CONVERSATION_WORK_ARTIFACT_DIR,
      ),
    ),
  );
}
