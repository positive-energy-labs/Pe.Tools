import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vite-plus/test";
import { read } from "@pe/host-contracts/kinds";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { credentialsKind } from "../src/aps-auth.ts";
import fixtures from "../../../packages/host-contracts/tests/fixtures/aps-credentials.fixture.json" with { type: "json" };

test.each(fixtures)("Autodesk credentials: $name", async ({ accepted, bytes, id, secret }) => {
  const dir = await mkdtemp(join(tmpdir(), "pe-aps-credential-"));
  try {
    const file = credentialsKind.in(stateFixture(dir));
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, bytes);
    const result = read(file);
    const fields = result.kind === "ok" ? result.value : undefined;
    expect(Boolean(fields?.apswebclientsecret1)).toBe(accepted);
    if (accepted) expect(fields).toEqual({ apswebclientid1: id, apswebclientsecret1: secret });
    expect(await readFile(file.path, "utf8")).toBe(bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
