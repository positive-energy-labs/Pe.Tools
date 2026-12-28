import { NodeServices } from "@effect/platform-node";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { LocalOpError } from "@pe/host-internal/local-error";
import { Cause, Effect, Exit } from "effect";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { resolveRhvacTool, rhvacInspectDesktop } from "../src/local/rhvac-runner.ts";
import { settle, settleExit } from "./effect-test.ts";

const REPO = resolve(import.meta.dirname, "../../../..");
const CHECKOUT_MANIFEST = "product.payloads.json";
const INSTALL_MANIFEST = "product.install.json";
const checkoutReader = (root: string) =>
  join(root, ".artifacts/build/Pe.Rhvac.Tool/Debug.R25/Pe.Rhvac.Tool.exe");
const folder = () => mkdtempSync(join(tmpdir(), "pe-rhvac-reader-"));
const put = (path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "reader");
  return path;
};
const find = (roots: Parameters<typeof resolveRhvacTool>[0]) =>
  resolveRhvacTool(roots).pipe(Effect.provide(NodeServices.layer));
async function refusal(roots: Parameters<typeof resolveRhvacTool>[0]) {
  const exit = await settleExit(find(roots));
  if (!Exit.isFailure(exit)) throw Error("The reader was found.");
  const error = Cause.squash(exit.cause);
  if (!(error instanceof LocalOpError)) throw error;
  expect(error.statusCode).toBe(501);
  return error.message;
}

test("An installed host runs the shipped reader as the installed owner, even beside a built checkout", async () => {
  const [installedRoot, sourceRoot] = [folder(), folder()];
  put(checkoutReader(sourceRoot));
  cpSync(join(REPO, CHECKOUT_MANIFEST), join(installedRoot, INSTALL_MANIFEST));
  const executable = put(join(installedRoot, productInstallLayout["VersionedApp:rhvac"]));
  const owner = ["--lane", "installed", "--root", installedRoot];
  expect(await settle(find({ installedRoot, sourceRoot: null }))).toEqual({ executable, owner });
  expect(await settle(find({ installedRoot, sourceRoot }))).toEqual({ executable, owner });
});

test("A damaged install names the file it expected and never falls back to a checkout build", async () => {
  const [installedRoot, sourceRoot] = [folder(), folder()];
  put(checkoutReader(sourceRoot));
  const roots = { installedRoot, sourceRoot };
  const manifest = join(installedRoot, INSTALL_MANIFEST);
  expect(await refusal(roots)).toContain(manifest);
  for (const damaged of [
    "{ not json",
    "null",
    JSON.stringify({ payloads: [] }),
    JSON.stringify({
      payloads: [{ type: "VersionedApp", name: "rhvac", entry: "..\\space\\Other.exe" }],
    }),
  ]) {
    writeFileSync(manifest, damaged);
    expect(await refusal(roots)).toContain(manifest);
  }
  cpSync(join(REPO, CHECKOUT_MANIFEST), manifest);
  expect(await refusal(roots)).toContain(
    join(installedRoot, productInstallLayout["VersionedApp:rhvac"]),
  );
});

test("A checkout host runs the checkout build and names it when it is not built", async () => {
  const sourceRoot = folder();
  const executable = checkoutReader(sourceRoot);
  expect(await refusal({ installedRoot: null, sourceRoot })).toContain(executable);
  put(executable);
  expect(await settle(find({ installedRoot: null, sourceRoot }))).toEqual({
    executable,
    owner: ["--lane", "dev", "--root", sourceRoot],
  });
});

test("The payload is the .NET Framework 4.8 reader that the staging script publishes", () => {
  const manifest = JSON.parse(readFileSync(join(REPO, CHECKOUT_MANIFEST), "utf8")) as {
    payloads: { name: string }[];
  };
  expect(manifest.payloads.find(({ name }) => name === "rhvac")).toEqual({
    type: "VersionedApp",
    name: "rhvac",
    build: "python tools/stage_payload.py rhvac",
    source: ".artifacts/publish/installer/rhvac",
    entry: "Pe.Rhvac.Tool.exe",
  });
  const project = readFileSync(join(REPO, "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj"), "utf8");
  expect(project).toContain("<TargetFramework>net48</TargetFramework>");
});

test.skipIf(process.platform !== "win32")(
  "An install with no checkout reads a load report through the 32-bit Jet driver",
  async () => {
    const root = folder();
    cpSync(join(REPO, CHECKOUT_MANIFEST), join(root, INSTALL_MANIFEST));
    cpSync(dirname(checkoutReader(REPO)), join(root, "apps", "rhvac"), { recursive: true });
    const path = join(root, "sample.r10");
    execFileSync(
      join(process.env.SystemRoot!, "SysWOW64/WindowsPowerShell/v1.0/powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(REPO, "tools/release-sandbox/SampleReport.ps1"),
        "-Path",
        path,
      ],
      { windowsHide: true },
    );
    const roots = { installedRoot: root, sourceRoot: null, rootPath: root };
    const productHome = process.env.PE_TOOLS_PRODUCT_HOME;
    delete process.env.PE_TOOLS_PRODUCT_HOME;
    try {
      const read = await settle(
        rhvacInspectDesktop(roots, { path }).pipe(Effect.provide(NodeServices.layer)),
      );
      expect(read).toMatchObject({
        tables: { Room: { rows: [] }, System: { rows: [{ Number: 1 }] } },
      });
    } finally {
      if (productHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = productHome;
    }
  },
  120_000,
);
