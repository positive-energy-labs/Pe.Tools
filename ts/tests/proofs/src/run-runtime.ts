import { expect } from "vite-plus/test";
import type { Proof } from "./with-revit.ts";

export const sampleFor = (year: number) =>
  year === 2026
    ? "snowdon-26"
    : `C:/Program Files/Autodesk/Revit ${year}/Samples/Snowdon Towers Sample Site.rvt`;

export async function runRuntime(
  script: Proof["script"],
  year: number,
  record: (event: string, value: unknown) => void,
) {
  const info = await script<string[]>(`Result(new [] {
    revitVersion, app.Application.VersionBuild, typeof(object).Assembly.GetName().Name,
    System.Environment.Version.ToString(),
    System.Diagnostics.FileVersionInfo.GetVersionInfo(typeof(object).Assembly.Location).ProductVersion
  });`);
  record("runtime", info);
  expect(info[0]).toBe(String(year));
  expect(info[2]).toBe(year === 2024 ? "mscorlib" : "System.Private.CoreLib");
}
