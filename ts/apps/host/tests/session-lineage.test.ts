import { Effect } from "effect";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { fakeSdk } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { machineSources } from "../src/machine.ts";
import { settle } from "./effect-test.ts";
import census from "./fixtures/session-census-lineage.json" with { type: "json" };

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function readSessions(result: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "pe-session-lineage-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const sdk = fakeSdk(dir);
  sdk.say({ replies: { "session list": { result } } });
  const config = {
    ...resolveDesktopHostConfig(),
    revitState: {
      kind: "isolated" as const,
      recentsFile: join(dir, "recents.json"),
      sessionFilesRoot: join(dir, "sdk-files"),
      sdkEnv: {
        PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
        PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
        PATH: sdk.path,
      },
    },
  };
  const sources = machineSources({} as never, {} as never, config, {} as never);
  return settle(sources.sessions() as Effect.Effect<readonly unknown[], Error>);
}

test("a Revit that opened a model detached stays in the list, with the lineage the SDK sent", async () => {
  expect(census.sessions[0]!.bridge.lineage).toMatchObject([
    { kind: "detach", fromFence: null },
    { kind: "detach", fromFence: null },
    { kind: "detach", fromFence: null },
    { kind: "detach", fromFence: null },
    { kind: "clone", toFence: null },
  ]);
  expect(await readSessions(census)).toEqual(census.sessions);
});

test("a lineage kind this SDK client does not know reads as unrecognised and loses no Revit", async () => {
  const newer = structuredClone(census);
  const [session] = newer.sessions;
  session!.bridge.lineage[0]!.kind = "a-later-kind";
  const other = { ...structuredClone(census.sessions[0]!), id: "sdk-other" };
  const rows = await readSessions({ ...newer, sessions: [session, other] });
  expect(rows).toMatchObject([
    { id: "sdk-session", bridge: { lineage: [{ kind: "unrecognised" }, {}, {}, {}, {}] } },
    { id: "sdk-other", bridge: { lineage: census.sessions[0]!.bridge.lineage } },
  ]);
});
