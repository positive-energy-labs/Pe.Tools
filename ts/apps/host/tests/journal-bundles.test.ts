import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { command, type CommandExecutor } from "@pe/host-internal/command-executor";
import { markDispatched } from "../src/action-dispatch.ts";
import { recordBridgeWireReply } from "./bridge-wire-fixture.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { freezeScript, scriptMemberFacts } from "../src/operation-script.ts";
import { settle } from "./effect-test.ts";
import { peDbFixture } from "./storage.ts";

// K2: a captured source bundle is stored once, in the action's output store; pe.db rows carry its
// hash. Every receipt revision is one pe.db row, so growth is per revision by construction.
const human = { kind: "human", via: "local" } as const;
const bundle = () => ({
  files: [
    { path: "pod.json", bytesBase64: Buffer.from('{"id":"pod-k2"}').toString("base64") },
    { path: "src/Run.cs", bytesBase64: randomBytes(173_000).toString("base64") }, // ~231 KB
  ],
});
// The drive5 Pod row (document-profiler, row ea0fab98): 11 members, ~82 KB of base64, run by
// workspace and source path, so the bundle rides `prepared` and the members ride `consumes`.
const podFiles = [
  {
    path: "pod.json",
    bytesBase64: Buffer.from('{"schemaVersion":2,"id":"document-profiler"}').toString("base64"),
  },
  ...[
    "PeScripts.csproj",
    "src/ClosureReceipts.cs",
    "src/MechanicalPlanCensus.cs",
    "src/A.cs",
    "src/B.cs",
    "src/C.cs",
    "src/D.cs",
    "src/E.cs",
    "src/F.cs",
    "src/G.cs",
  ].map((path) => ({ path, bytesBase64: randomBytes(5_500).toString("base64") })),
];
const diagnostics = Array.from({ length: 60 }, (_, i) => ({
  code: `D${i}`,
  message: "x".repeat(150),
}));

async function open(dir: string, executor?: CommandExecutor) {
  const host = Scope.makeUnsafe();
  const journal = Context.get(
    await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), host)),
    ActionJournalService,
  );
  journal.bindCommands({
    // A member reads back as the sha it was admitted with: the Pod did not change.
    probe: async (dependency) => ("expected" in dependency ? dependency.expected : null),
    resolve: () =>
      executor ??
      command(
        {
          says: "Script",
          needs: "nothing",
          effect: "command",
          dirties: [],
          input: z.record(z.string(), z.unknown()),
        },
        z.unknown(),
        {
          bind: async ({ admission }) => ({
            effects: [],
            consumes: admission.input.workspaceKey
              ? scriptMemberFacts("document-profiler", podFiles, admission.input.sourcePath)
              : [],
            prepare: async () => ({
              script: {
                sourceBundle:
                  admission.input.sourceBundle ??
                  (admission.input.workspaceKey ? { files: podFiles } : null),
              },
            }),
          }),
          run: ({ admission }, execution) =>
            execution.step("native", "scripting.execute", admission.input, (id) =>
              Effect.promise(async () => {
                await markDispatched(id, "bridge");
                await recordBridgeWireReply(id, "scripting.execute", {
                  result: { diagnostics },
                  touched: { kind: "none" },
                });
                return { diagnostics };
              }),
            ),
        },
      ),
  });
  return { journal, close: () => settle(Scope.close(host, Exit.void)) };
}

const run = async (
  journal: ActionJournalService["Service"],
  id: string,
  input: Record<string, unknown>,
) => {
  await journal.invoke(
    { id, key: "script", target: { kind: "host" }, input },
    { caller: human, basis: null },
  );
  return journal.wait(id);
};

/** Bytes the journal's latest revisions hold (the `host_fact` publication log is retention-bounded). */
const storedBytes = (dir: string) =>
  (
    peDbFixture(dir)
      .raw.prepare("SELECT coalesce(sum(length(receipt_json)), 0) AS bytes FROM command")
      .get() as { bytes: number }
  ).bytes;
const storedText = (dir: string) =>
  (
    peDbFixture(dir)
      .raw.prepare(
        "SELECT receipt_json AS json FROM command UNION ALL SELECT payload_json FROM host_fact",
      )
      .all() as { json: string }[]
  )
    .map((row) => row.json)
    .join("\n");

async function measure(kind: "plain" | "pod" | "pod-real", runs: number) {
  const dir = await mkdtemp(join(tmpdir(), "pe-k2-bytes-"));
  const { journal, close } = await open(dir);
  const sizes: number[] = [];
  try {
    for (let i = 0; i < runs; i++) {
      const input =
        kind === "pod"
          ? { sourcePath: "src/Run.cs", sourceBundle: bundle() }
          : kind === "pod-real"
            ? { sourcePath: "src/MechanicalPlanCensus.cs", workspaceKey: "document-profiler" }
            : { scriptContent: "var n = 1;\n".repeat(600) };
      expect(await run(journal, `${kind}-${i}`, input)).toMatchObject({ state: "succeeded" });
      sizes.push(storedBytes(dir));
    }
    return { dir, sizes, journal, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test.each([
  ["plain", 60, 80_000],
  ["pod", 30, 200_000],
  ["pod-real", 30, 60_000],
] as const)(
  "%s script runs add a bounded number of stored bytes per run",
  async (kind, runs, perRun) => {
    const m = await measure(kind, runs);
    try {
      expect(m.sizes.at(-1)! / runs).toBeLessThan(perRun);
      // The bundle's bytes live once, in the action's output store, never in a pe.db row.
      if (kind !== "plain") {
        const text = storedText(m.dir);
        expect(text).not.toContain('"bytesBase64"');
        for (const file of kind === "pod-real" ? podFiles : [])
          expect(text).not.toContain(file.bytesBase64);
        const home = join(m.dir, "action-outputs");
        const one = join(home, (await readdir(home))[0]!);
        expect((await readdir(join(one, "bundles"))).length).toBe(1);
        const stepFile = join(one, "steps", (await readdir(join(one, "steps")))[0]!);
        expect(JSON.parse(await readFile(stepFile, "utf8"))).not.toHaveProperty("state");
      }
      // A reload resolves every bundle: readers of the latest revision see the bytes, unchanged.
      await m.close();
      const reopened = await open(m.dir);
      try {
        const rows = await reopened.journal.list();
        expect(rows).toHaveLength(runs);
        if (kind === "pod")
          for (const row of rows) {
            expect((row.input.sourceBundle as { files: unknown[] }).files).toHaveLength(2);
            expect(
              (row.steps[0]!.input as { sourceBundle: { files: unknown[] } }).sourceBundle.files,
            ).toHaveLength(2);
          }
      } finally {
        await reopened.close();
      }
    } finally {
      await m.close().catch(() => {});
      await rm(m.dir, { recursive: true, force: true });
    }
  },
  240_000,
);

test("a receipt whose bundle bytes are gone loads, and keeps only the hash for the reader to refuse", async () => {
  const m = await measure("pod", 1);
  try {
    await m.close();
    const home = join(m.dir, "action-outputs");
    const one = join(home, (await readdir(home))[0]!);
    await rm(join(one, "bundles"), { recursive: true, force: true });
    const reopened = await open(m.dir);
    try {
      const [row] = await reopened.journal.list();
      expect(row!.input.sourceBundle).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      // The script door seals this input before it runs: a bare hash refuses there, and never
      // falls back to the Pod folder.
      await expect(freezeScript(row!.input)).rejects.toThrow(
        "Invalid Pod source bundle file count",
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(m.dir, { recursive: true, force: true });
  }
}, 60_000);

// A caller's own `sourceBundle` value is data, never a path: a refused admission with a hash that
// is not one must not discard the journal at the next start.
test.each([
  ["a path for a hash", { sha256: "a/b" }],
  ["a well-formed hash that names no file", { sha256: "0".repeat(64) }],
])(
  "a receipt carrying %s loads, and every earlier row still lists",
  async (_case, sourceBundle) => {
    const m = await measure("plain", 2);
    try {
      await m.journal
        .invoke(
          {
            id: "odd-hash",
            key: "scripting.execute",
            target: { kind: "host" },
            input: { sourcePath: "src/Run.cs", sourceBundle },
          },
          { caller: human, basis: null },
        )
        .then(() => m.journal.wait("odd-hash"))
        .catch(() => {});
      const before = (await m.journal.list()).map((row) => row.id).sort();
      expect(before).toContain("odd-hash");
      expect((await m.journal.list(undefined, "odd-hash"))[0]).toMatchObject({ state: "failed" });
      await m.close();
      const reopened = await open(m.dir);
      try {
        const rows = await reopened.journal.list();
        expect(rows.map((row) => row.id).sort()).toEqual(before);
        expect(rows.find((row) => row.id === "odd-hash")!.input.sourceBundle).toEqual(sourceBundle);
      } finally {
        await reopened.close();
      }
    } finally {
      await m.close().catch(() => {});
      await rm(m.dir, { recursive: true, force: true });
    }
  },
  60_000,
);
