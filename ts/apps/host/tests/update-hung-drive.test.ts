import { Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { MachineOwner, type MachineSources } from "../src/machine.ts";
import { createUpdateFeed, installedKeysPath } from "../src/update-feed.ts";
import { effectTest } from "./effect-test.ts";
import { writeFeed, writeKeys } from "./release-feed.ts";

const MINUTE = 60_000;
const settled = Effect.promise(() => new Promise((done) => setTimeout(done, 5)));

effectTest(
  "a Drive that never answers is asked again after 2, 4, 8 and 16 minutes, then every half hour, and a good answer resets that",
  () =>
    Effect.gen(function* () {
      const asked: number[] = [];
      let now = 0;
      let answers = false;
      const none = () => Effect.succeed([]);
      const layer = MachineOwner.layer({
        host: () => Effect.succeed({} as never),
        peers: none,
        sessions: none,
        documents: none,
        holdings: none,
        attachments: none,
        years: none,
        update: {
          current: () => ({}) as never,
          refresh: (checkFeed: boolean) => {
            if (checkFeed) asked.push(now / MINUTE);
            return checkFeed && !answers
              ? new Promise<never>(() => {})
              : Promise.resolve({ planLeg: { error: null } } as never);
          },
          observe: () => () => {},
        } as never,
      } satisfies MachineSources);
      const scope = yield* Scope.make();
      const owner = Context.get(yield* Layer.build(layer).pipe(Scope.provide(scope)), MachineOwner);
      yield* owner.start(() => () => {}).pipe(Scope.provide(scope));
      const pass = Effect.fnUntraced(function* (minutes: number) {
        for (let step = 0; step < minutes * 4; step++) {
          yield* settled;
          yield* TestClock.adjust("15 seconds");
          now += MINUTE / 4;
        }
        yield* settled;
      });
      yield* pass(95);
      const gaps = (times: readonly number[]) =>
        times.slice(1).map((at, index) => Math.round(at - times[index]!));
      expect(gaps(asked)).toEqual([2, 4, 8, 16, 30, 30]);

      answers = true;
      yield* pass(30);
      answers = false;
      asked.splice(0);
      yield* pass(35);
      expect(gaps(asked)).toEqual([2, 4]);
      yield* Scope.close(scope, Exit.void);
    }),
  60_000,
);

const began = process.cwd();
const shared = process.env.PE_TOOLS_SHARED_ROOT;
afterEach(() => {
  process.chdir(began);
  if (shared === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
  else process.env.PE_TOOLS_SHARED_ROOT = shared;
});

test.skipIf(process.platform === "win32")(
  "choosing a firm folder on another drive works while the first drive hangs",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-update-drives-"));
    writeKeys(dir);
    process.chdir(dir);
    writeFeed("source", "0.7.43");
    const driveFile = (drive: string, name: string) => join(`${drive}:\\firm\\Releases`, name);
    for (const drive of ["Q", "R"]) {
      mkdirSync(`${drive}:\\firm`);
      mkdirSync(`${drive}:\\firm\\Releases`);
    }
    const hung = driveFile("Q", "releases.json");
    execFileSync("mkfifo", [hung]);
    for (const name of ["releases.json", "releases.json.p7s"])
      copyFileSync(join("source/Releases", name), driveFile("R", name));

    const feed = createUpdateFeed(dir, { read: 200 });
    process.env.PE_TOOLS_SHARED_ROOT = "Q:\\firm";
    await expect(feed.readList()).rejects.toThrow("Google Drive did not hand over Q:");
    process.env.PE_TOOLS_SHARED_ROOT = "R:\\firm";
    await expect(feed.readList()).resolves.toMatchObject({ keysPath: installedKeysPath(dir) });
    process.env.PE_TOOLS_SHARED_ROOT = "Q:\\firm";
    await expect(feed.readList()).rejects.toThrow("Google Drive did not hand over Q:");
    writeFileSync(hung, "{}");
  },
);
