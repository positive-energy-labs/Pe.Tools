import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { bindFile, settingsRouteState, type WorkKey } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { RevitBridge } from "@pe/host-internal/bridge";
import { tierHome } from "@pe/host-internal/settings-files";
import { RouteWorkspace } from "@pe/runtime";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { RevitBridgeDetached } from "../src/bridge.ts";
import { bindCommandRuntime } from "../src/command-registry.ts";
import { bindControl } from "../src/control.ts";
import { hostPeDb } from "../src/host-ownership.ts";
import { homeWriteSource } from "../src/tiered-settings.ts";
import { human } from "./callers.ts";
import { captureStore, journalAt, settle, testOffer, testRegistry } from "./effect-test.ts";
import { removeTestRoot, workStoreFixture } from "./storage.ts";

test("Settings file Work: adopt, drift refusal, Apply with home_write and retirement, Timeline undo", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-settings-file-apply-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", join(root, "firm"));
  const bridgeScope = Scope.makeUnsafe();
  const owner = journalAt(join(root, "journal.jsonl"), Date.now);
  try {
    // `ducts` design friction is a firm setting: its Work is the firm home's tier file.
    mkdirSync(join(root, "firm", "Settings"), { recursive: true });
    const firm = tierHome("firm", null).home!;
    const path = join(firm, "Settings", "ducts.json");
    writeFileSync(path, '{"designFriction":0.07}');
    const key: WorkKey = bindFile({ home: "firm", path: "Settings/ducts.json" });
    const actor = { kind: "human", via: "local" } as const;
    const work = new RouteWorkspace({
      publicationActor: () => actor,
      registrations: [{ spec: settingsRouteState }],
      store: workStoreFixture(join(root, "work")),
    });
    const services = await settle(Layer.buildWithScope(RevitBridgeDetached(), bridgeScope));
    const runs = testRegistry();
    bindControl({ runs });
    bindCommandRuntime(
      owner,
      Context.get(services, RevitBridge),
      testOffer(captureStore(join(root, "captures"))),
      { workspace: work, podsRoot: join(root, "pods") },
      () => Effect.fail(Error("settings.apply owns its writer")),
    );
    const rows = () =>
      hostPeDb()
        .raw.prepare("SELECT sha256, prior_sha256 FROM home_write WHERE path = ?")
        .all(path);
    const view = async () => {
      const current = (await work.view(key, "settings"))!;
      return { ...current, doc: settingsRouteState.schema.parse(current.doc) };
    };
    const errorOf = (receipt: Awaited<ReturnType<typeof owner.wait>>) =>
      "error" in receipt ? receipt.error : undefined;
    let id = 0;
    const invoke = async (command: string, input: Record<string, unknown> = {}) => {
      const admission = {
        id: `settings-${++id}`,
        key: command,
        target: { kind: "host" as const },
        input: { ...input, work: { key, revision: (await view()).revision } },
      };
      await owner.invoke(admission, { caller: human, basis: null });
      return owner.wait(admission.id);
    };
    const stage = async (value: unknown) => {
      const staged = await work.apply(
        key,
        "settings",
        actor,
        [{ path: ["fields", "/designFriction"], value: { edit: { value } } }],
        (await view()).revision,
      );
      if (!staged.ok) throw Error(JSON.stringify(staged));
    };

    // A pinned adopt refuses bytes other than the ones the caller was shown. Null pins an absent
    // file: it adopts while the file is absent and refuses once one exists.
    const changed = "The settings file changed; read it and adopt the current bytes";
    const original = readFileSync(path, "utf8");
    expect(errorOf(await invoke("settings.adopt", { sha256: sha256Hex("other") }))).toContain(
      changed,
    );
    expect(errorOf(await invoke("settings.adopt", { sha256: null }))).toContain(changed);
    rmSync(path);
    expect(errorOf(await invoke("settings.adopt", { sha256: sha256Hex(original) }))).toContain(
      changed,
    );
    const absent = await invoke("settings.adopt", { sha256: null });
    expect(absent.state, errorOf(absent) ?? "").toBe("succeeded");
    expect((await view()).doc.basis).toMatchObject({ rawContent: "{}", sha256: null });
    writeFileSync(path, original);

    // Adopt: the Work records the file's exact bytes and hash as its basis.
    expect((await invoke("settings.adopt")).state).toBe("succeeded");
    expect((await view()).doc.basis).toEqual({
      file: { home: "firm", path: "Settings/ducts.json" },
      rawContent: original,
      sha256: sha256Hex(original),
    });

    // A staged edit, then the file changes outside the Work: Apply refuses and writes nothing.
    await stage(0.09);
    writeFileSync(path, '{"designFriction":0.08}');
    const drifted = readFileSync(path, "utf8");
    const refused = await invoke("settings.apply");
    expect(refused.state).not.toBe("succeeded");
    expect(errorOf(refused)).toContain("changed since its basis was adopted");
    expect(readFileSync(path, "utf8")).toBe(drifted);
    expect(rows()).toEqual([]);
    expect((await view()).doc.fields["/designFriction"]?.edit).toMatchObject({ value: 0.09 });

    // Re-adopting over pending edits needs explicit intent; then a fresh stage applies.
    expect(errorOf(await invoke("settings.adopt"))).toContain("explicitly replace edits");
    expect((await invoke("settings.adopt", { replaceEdits: true })).state).toBe("succeeded");
    await stage(0.09);
    const applied = await invoke("settings.apply");
    expect(applied.state, errorOf(applied) ?? "").toBe("succeeded");
    const landed = readFileSync(path, "utf8");
    expect(JSON.parse(landed)).toMatchObject({ designFriction: 0.09 });
    expect(rows()).toEqual([{ sha256: sha256Hex(landed), prior_sha256: sha256Hex(drifted) }]);
    // The write retired the staged edit and the written bytes are the next basis.
    const after = (await view()).doc;
    expect(after.fields["/designFriction"]?.edit ?? null).toBeNull();
    expect(after.basis).toMatchObject({ rawContent: landed, sha256: sha256Hex(landed) });

    // An edit no declared setting accepts refuses whole; nothing lands.
    const undeclared = await work.apply(
      key,
      "settings",
      actor,
      [{ path: ["fields", "/notASetting"], value: { edit: { value: 1 } } }],
      (await view()).revision,
    );
    if (!undeclared.ok) throw Error(JSON.stringify(undeclared));
    expect(errorOf(await invoke("settings.apply"))).toContain("No declared ducts setting");
    expect(readFileSync(path, "utf8")).toBe(landed);

    // Timeline undo restores the bytes the Apply replaced.
    await homeWriteSource.step({ home: path, sha256: sha256Hex(landed) }, human);
    expect(readFileSync(path, "utf8")).toBe(drifted);
  } finally {
    await owner.close();
    await settle(Scope.close(bridgeScope, Exit.void));
    vi.unstubAllEnvs();
    await removeTestRoot(root);
  }
});
