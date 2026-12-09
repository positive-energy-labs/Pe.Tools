import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

// Git Bash puts GNU tar first on PATH, which reads `C:` as a remote host; prefer the Windows system tar.
function tarBinary(): string {
  if (process.platform !== "win32") return "tar";
  const system = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return existsSync(system) ? system : "tar";
}

const jdkVersion = "21.0.10+7";
const jdkAssets: Record<string, readonly [asset: string, sha256: string]> = {
  "win32-x64": [
    "x64_windows_hotspot_21.0.10_7.zip",
    "08cae782814f027f8b159d6b68823f0f87422eb475c1a0ea1abc7a4357aaf11f",
  ],
  "linux-x64": [
    "x64_linux_hotspot_21.0.10_7.tar.gz",
    "ea3b9bd464d6dd253e9a7accf59f7ccd2a36e4aa69640b7251e3370caef896a4",
  ],
  "linux-arm64": [
    "aarch64_linux_hotspot_21.0.10_7.tar.gz",
    "357fee29fb0d5c079f6730db98b28942df13a6eed426f6c61cd4ad703ab27b9a",
  ],
  "darwin-x64": [
    "x64_mac_hotspot_21.0.10_7.tar.gz",
    "7484d5d4cdb02fc17a842ab86ddac2524a0365066659c46b2e258c64152379cd",
  ],
  "darwin-arm64": [
    "aarch64_mac_hotspot_21.0.10_7.tar.gz",
    "01ca390455216ca27bdddf8cfad51aaedb4f90e1e23aad9bfd9e90caaa2c5f1b",
  ],
};
const tlcRelease = "1.7.4";
const tlcSha256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function download(url: string, path: string, expected: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body)
    throw new Error(`Download failed (${response.status}) for ${url}`);
  await pipeline(response.body, createWriteStream(path));
  if ((await sha256(path)) !== expected) throw new Error(`SHA-256 mismatch for ${url}`);
}

function publish(source: string, destination: string, ready: string) {
  try {
    renameSync(source, destination);
  } catch (error) {
    // Another invocation can finish publishing the same verified asset first.
    if (!existsSync(ready)) throw error;
  }
}

export async function locateToolchain() {
  const userCache =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
      : process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const cache = resolve(
    process.env.PE_TLA_TOOLCHAIN || join(userCache, "Pe.Tools", "tla-toolchain"),
  );
  const platform = `${process.platform}-${process.arch}`;
  const jdkAsset = jdkAssets[platform];
  if (!jdkAsset) throw new Error(`No pinned JDK for ${platform}`);
  const [asset, jdkSha256] = jdkAsset;
  const jdkName = `jdk-${jdkVersion}`;
  const jdkDir = join(cache, `${jdkName}-${platform}`);
  const javaPath =
    process.platform === "darwin"
      ? "Contents/Home/bin/java"
      : process.platform === "win32"
        ? "bin/java.exe"
        : "bin/java";
  const javaBin =
    process.env.PE_TLA_USE_JAVA_HOME === "1"
      ? join(process.env.JAVA_HOME ?? "", "bin", process.platform === "win32" ? "java.exe" : "java")
      : join(jdkDir, javaPath);
  if (process.env.PE_TLA_USE_JAVA_HOME === "1" && !existsSync(javaBin))
    throw new Error("PE_TLA_USE_JAVA_HOME requires a JDK in JAVA_HOME");
  const javacBin = join(dirname(javaBin), process.platform === "win32" ? "javac.exe" : "javac");
  const tlcJar = join(cache, `tla2tools-${tlcRelease}.jar`);

  mkdirSync(cache, { recursive: true });
  if (!existsSync(javaBin) || !existsSync(tlcJar)) {
    const staging = mkdtempSync(join(cache, "download-"));
    try {
      if (!existsSync(javaBin)) {
        const archive = join(staging, asset);
        await download(
          `https://github.com/adoptium/temurin21-binaries/releases/download/${encodeURIComponent(jdkName)}/OpenJDK21U-jdk_${asset}`,
          archive,
          jdkSha256,
        );
        execFileSync(tarBinary(), ["-xf", archive, "-C", staging], { windowsHide: true });
        if (!existsSync(join(staging, jdkName, javaPath)))
          throw new Error("JDK archive lacks java");
        publish(join(staging, jdkName), jdkDir, javaBin);
      }
      if (!existsSync(tlcJar)) {
        const jar = join(staging, "tla2tools.jar");
        await download(
          `https://github.com/tlaplus/tlaplus/releases/download/v${tlcRelease}/tla2tools.jar`,
          jar,
          tlcSha256,
        );
        publish(jar, tlcJar, tlcJar);
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  if ((await sha256(tlcJar)) !== tlcSha256) throw new Error(`SHA-256 mismatch for ${tlcJar}`);
  return { javaBin, javacBin, tlcJar };
}
