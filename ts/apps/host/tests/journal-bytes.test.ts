import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { command, type CommandExecutor } from "@pe/host-internal/command-executor";
import { markDispatched } from "../src/action-dispatch.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { freezeScript, scriptMemberFacts } from "../src/operation-script.ts";
import { settle } from "./effect-test.ts";

// A compaction that dies before its rename: the journal's own write throws, as a crash would.
const crash = vi.hoisted(() => ({
  compaction: false,
  hit: 0,
  beforeOpen: undefined as { path: string; replacement: string } | undefined,
  append: undefined as
    | { path: string; kind: "torn" | "complete"; replacement?: string }
    | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      if (crash.beforeOpen?.path === args[0]) {
        const { path, replacement } = crash.beforeOpen!;
        crash.beforeOpen = undefined;
        await fs.rename(replacement, path);
      }
      const handle = await fs.open(...args);
      if (crash.append?.path !== args[0]) return handle;
      const failure = crash.append!;
      crash.append = undefined;
      const write = handle.write.bind(handle);
      handle.write = async (
        bytes: unknown,
        offset?: unknown,
        length?: unknown,
        position?: unknown,
      ) => {
        if (
          !Buffer.isBuffer(bytes) ||
          typeof offset !== "number" ||
          typeof length !== "number" ||
          typeof position !== "number"
        )
          throw Error("Expected a positional journal append");
        await write(bytes, offset, failure.kind === "complete" ? length : 5, position);
        if (failure.replacement) {
          // Windows refuses overwrite of an open target, but permits moving it out of the way.
          await fs.rename(failure.path, failure.path + ".moved");
          await fs.rename(failure.replacement, failure.path);
        }
        throw Error("append acknowledgement lost");
      };
      return handle;
    },
  };
});

test("a same-size journal replacement rebuilds the action join before appending", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-journal-same-size-"));
  const path = join(dir, "partition-operations.json");
  const replacement = join(dir, "replacement.json");
  const { journal, close } = await open(dir);
  try {
    const key = JSON.stringify(["action", "restored"]);
    const first = crypto.randomUUID();
    const restored = crypto.randomUUID();
    const bytes = (id: string) => '{"version":8}\n' + JSON.stringify({ mapping: [key, id] }) + "\n";
    await writeFile(path, bytes(first));
    await writeFile(replacement, bytes(restored));
    expect((await stat(path)).size).toBe((await stat(replacement)).size);
    crash.beforeOpen = { path, replacement };
    expect((await journal.actionJoin("restored")).actionId).toBe(restored);
    const current = await readFile(path, "utf8");
    expect(current.startsWith(bytes(restored))).toBe(true);
    expect(current).not.toContain(first);
  } finally {
    crash.beforeOpen = undefined;
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
vi.mock("@pe/host-contracts/kinds", async (original) => {
  const kinds = await original<typeof import("@pe/host-contracts/kinds")>();
  return {
    ...kinds,
    updateState: (...args: Parameters<typeof kinds.updateState>) => {
      const [file] = args;
      if (
        crash.compaction &&
        file.path.endsWith("partition-operations.json") &&
        statSync(file.path, { throwIfNoEntry: false })?.size &&
        statSync(file.path).size > 1 << 20
      ) {
        crash.hit++;
        throw Error("crash before rename");
      }
      return kinds.updateState(...args);
    },
  };
});

// K2: journal bytes per run. Shapes follow the drive's script rows (drive2 journal-final) and the
// field's Pod rows (maddo-20261117 issue 2): the bundle rides input, prepared and the step input.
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

test("completion cannot attach an old result to a replacement intent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-completion-swap-"));
  const path = join(dir, "partition-operations.json");
  const replacement = join(dir, "replacement.json");
  let replacementBytes = "";
  const executor = command(
    {
      says: "Swap fixture",
      needs: "nothing",
      effect: "command",
      dirties: [],
      input: z.object({ marker: z.string() }),
    },
    z.unknown(),
    {
      bind: async () => ({ effects: [] }),
      run: ({ admission }) =>
        Effect.promise(async () => {
          const original = await readFile(path, "utf8");
          const action = original
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .find((row) => row.receipt?.body.kind === "action").receipt;
          replacementBytes = original
            .replaceAll(action.join.actionId, crypto.randomUUID())
            .replaceAll('"old"', '"new"');
          expect(Buffer.byteLength(replacementBytes)).toBe(Buffer.byteLength(original));
          await writeFile(replacement, replacementBytes);
          const { atime, mtime } = await stat(path);
          await utimes(replacement, atime, mtime);
          crash.beforeOpen = { path, replacement };
          return admission.input.marker;
        }),
    },
  );
  const { journal, close } = await open(dir, executor);
  const warn = vi.spyOn(console, "warn");
  try {
    const outcome = await run(journal, "completion-swap", { marker: "old" });
    const reopened = await open(dir, executor);
    try {
      expect(await reopened.journal.list(undefined, "completion-swap")).toEqual([
        expect.objectContaining({ input: { marker: "new" } }),
      ]);
      expect(await readFile(path, "utf8")).toBe(replacementBytes);
      expect(outcome).toMatchObject({
        state: "succeeded",
        input: { marker: "old" },
        result: "old",
      });
      expect(warn.mock.calls.filter(([entry]) => entry === "journal-swap-intent-mismatch")).toEqual(
        [["journal-swap-intent-mismatch"]],
      );
    } finally {
      await reopened.close();
    }
  } finally {
    warn.mockRestore();
    crash.beforeOpen = undefined;
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["torn", "complete"] as const)(
  "D3: a %s append that throws cannot change the prefix replayed after another commit",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "pe-append-repair-"));
    const path = join(dir, "partition-operations.json");
    const { journal, close } = await open(dir);
    try {
      const input = { scriptContent: "// é\nreturn 1;" };
      const first = await run(journal, "committed", input);
      expect(first, JSON.stringify(first)).toMatchObject({ state: "succeeded" });
      const prefix = await readFile(path);
      crash.append = { path, kind };
      await expect(run(journal, "unacknowledged", input)).rejects.toThrow(
        "append acknowledgement lost",
      );
      expect(await readFile(path)).toEqual(prefix);
      expect(await journal.list(undefined, "unacknowledged")).toEqual([]);
      expect(await readFile(path)).toEqual(prefix);
      expect(await run(journal, "next", input)).toMatchObject({ state: "succeeded" });
      await close();
      const reopened = await open(dir);
      try {
        expect((await reopened.journal.list()).map(({ id, state }) => [id, state]).sort()).toEqual([
          ["committed", "succeeded"],
          ["next", "succeeded"],
        ]);
        expect((await readFile(path)).subarray(0, prefix.length)).toEqual(prefix);
      } finally {
        await reopened.close();
      }
    } finally {
      crash.append = undefined;
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("a failed append only repairs its open file when a valid replacement wins the path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-append-replacement-"));
  const path = join(dir, "partition-operations.json");
  const replacement = join(dir, "replacement.json");
  const { journal, close } = await open(dir);
  const input = { scriptContent: "return 1;" };
  try {
    await run(journal, "committed", input);
    const prefix = await readFile(path, "utf8");
    const id = crypto.randomUUID();
    const bytes =
      prefix + JSON.stringify({ mapping: [JSON.stringify(["action", "restored"]), id] }) + "\n";
    await writeFile(replacement, bytes);
    crash.append = { path, kind: "complete", replacement };
    await expect(run(journal, "unacknowledged", input)).rejects.toThrow(
      "append acknowledgement lost",
    );
    expect(await readFile(path + ".moved", "utf8")).toBe(prefix);
    expect(await readFile(path, "utf8")).toBe(bytes);
    expect((await journal.actionJoin("restored")).actionId).toBe(id);
    expect((await readFile(path, "utf8")).startsWith(bytes)).toBe(true);
    expect(await journal.list(undefined, "unacknowledged")).toEqual([]);
  } finally {
    crash.append = undefined;
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function measure(kind: "plain" | "pod" | "pod-real", runs: number) {
  const dir = await mkdtemp(join(tmpdir(), "pe-k2-bytes-"));
  const path = join(dir, "partition-operations.json");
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
      sizes.push((await stat(path)).size);
    }
    return { dir, path, sizes, journal, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test.each([
  // Bound: the file never exceeds max(1 MiB, twice its last compacted size) plus one commit, and a
  // run's latest revision is the only part of it the file keeps after a compaction.
  ["plain", 60, 80_000],
  ["pod", 30, 200_000],
  ["pod-real", 30, 60_000],
] as const)(
  "%s script runs add a bounded number of journal bytes per run",
  async (kind, runs, perRun) => {
    const m = await measure(kind, runs);
    try {
      const half = m.sizes[runs / 2 - 1]!,
        last = m.sizes.at(-1)!;
      console.log(
        `K2 ${kind}: ${JSON.stringify({ first: m.sizes[0], half, last, steady: Math.round((last - half) / (runs / 2)), max: Math.max(...m.sizes) })}`,
      );
      expect(last / runs).toBeLessThan(perRun);
      expect(Math.max(...m.sizes)).toBeLessThan(Math.max(1 << 20, 2 * perRun * runs) + perRun * 2);
      // The bundle's bytes live once, in the action's output store, never in the journal line.
      if (kind !== "plain") {
        const text = await readFile(m.path, "utf8");
        expect(text).not.toContain('"bytesBase64"');
        for (const file of kind === "pod-real" ? podFiles : [])
          expect(text).not.toContain(file.bytesBase64);
        // The output store holds them once per action, and the step file carries no stale state.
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
              (row.prepared as { value: { script: { sourceBundle: { files: unknown[] } } } }).value
                .script.sourceBundle.files,
            ).toHaveLength(2);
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

test("a journal written with bundles inline loads unchanged, with no migration", async () => {
  const m = await measure("pod", 1);
  try {
    await m.close();
    const home = join(m.dir, "action-outputs");
    const one = join(home, (await readdir(home))[0]!);
    // Rebuild the old shape: every hash in the file replaced by the bundle it names.
    const name = (await readdir(join(one, "bundles")))[0]!;
    const sha = name.replace(/\.json$/, "");
    const bytes = JSON.parse(await readFile(join(one, "bundles", name), "utf8"));
    const old = (await readFile(m.path, "utf8")).replaceAll(
      JSON.stringify({ sha256: sha }),
      JSON.stringify(bytes),
    );
    await rm(join(one, "bundles"), { recursive: true, force: true });
    await writeFile(m.path, old);
    expect(old).toContain('"bytesBase64"');
    const reopened = await open(m.dir);
    try {
      const [row] = await reopened.journal.list();
      expect(row!.input.sourceBundle).toEqual(bytes);
      // Old rows stay as written until a compaction seals them.
      expect(await readFile(m.path, "utf8")).toBe(old);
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

test("a byte-triggered compaction that dies leaves the appended journal, every row's latest revision readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-k2-crash-"));
  const path = join(dir, "partition-operations.json");
  const { journal, close } = await open(dir);
  crash.compaction = true;
  crash.hit = 0;
  try {
    // Plain runs pass the 1 MiB floor at about the seventh run.
    for (let i = 0; crash.hit === 0 && i < 60; i++)
      await run(journal, `crash-${i}`, { scriptContent: "var n = 1;\n".repeat(600) }).catch(
        () => {},
      );
    expect(crash.hit).toBeGreaterThan(0);
  } finally {
    crash.compaction = false;
    await close();
  }
  try {
    expect((await stat(path)).size).toBeGreaterThan(1 << 20);
    const reopened = await open(dir);
    try {
      const rows = await reopened.journal.list();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.state).not.toBe("running");
      // The next commit compacts for real, and keeps every row.
      await run(reopened.journal, "after-crash", { scriptContent: "return 1;" });
      expect((await stat(path)).size).toBeLessThan(1 << 20);
      expect(await reopened.journal.list()).toHaveLength(rows.length + 1);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

test("obsolete inline member rows stay on disk and do not enter the current journal", async () => {
  const m = await measure("pod-real", 1);
  try {
    await m.close();
    const member = /("kind":"member","probe":\{[^}]*\},"expected":"[0-9a-f]{64}")/g;
    const old = (await readFile(m.path, "utf8")).replace(member, '$1,"bytesBase64":"QUJD"');
    expect(old).toContain('"bytesBase64":"QUJD"');
    await writeFile(m.path, old);
    const reopened = await open(m.dir);
    try {
      expect(await reopened.journal.list()).toEqual([]);
      expect(await readFile(m.path, "utf8")).toBe(old);
      expect(
        await run(reopened.journal, "after-old", { scriptContent: "return 1;" }),
      ).toMatchObject({ state: "succeeded" });
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(m.dir, { recursive: true, force: true });
  }
}, 60_000);
