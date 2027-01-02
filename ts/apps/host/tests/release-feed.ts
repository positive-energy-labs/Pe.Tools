import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installedPolicyPath, releaseFeedNames } from "../src/update-feed.ts";

export function writeFeed(firm: string, version: string, installer = "installer bytes") {
  const feed = join(firm, releaseFeedNames.folder);
  const artifactRelativePath = `versions/${version}/Pe.Tools-${version}.msi`;
  const msi = join(feed, artifactRelativePath);
  mkdirSync(dirname(msi), { recursive: true });
  writeFileSync(msi, installer);
  writeFileSync(
    join(feed, releaseFeedNames.manifest),
    JSON.stringify({
      schemaVersion: 1,
      releases: [{ semVer: version, artifactRelativePath, sizeBytes: installer.length }],
    }),
  );
  writeFileSync(join(feed, releaseFeedNames.signature), "cms-signature-bytes");
  return { feed, msi, manifest: join(feed, releaseFeedNames.manifest) };
}

export function writePolicy(installedDir: string, policy: object = {}) {
  const path = installedPolicyPath(installedDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(policy));
  return path;
}

export function throwawayPublisher(directory: string) {
  mkdirSync(directory, { recursive: true });
  const [key, cert] = [join(directory, "key.pem"), join(directory, "cert.pem")];
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  openssl(
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Throwaway"],
    ...["-keyout", key, "-out", cert],
  );
  const thumbprint = openssl("x509", "-in", cert, "-noout", "-fingerprint", "-sha1")
    .split("=")[1]!
    .trim()
    .replaceAll(":", "");
  return {
    policy: {
      expectedSubject: "CN=Throwaway",
      allowedRootThumbprints: [thumbprint],
      allowedIssuerThumbprints: [thumbprint],
      requireTimestamp: false,
    },
    publish(firm: string, version: string, generation: number) {
      const written = writeFeed(firm, version, `installer ${version}`);
      const shared = {
        productId: "Pe.Tools",
        channel: "stable",
        selectionGeneration: generation,
      };
      const bytes = readFileSync(written.msi);
      writeFileSync(
        written.manifest,
        JSON.stringify({
          ...shared,
          schemaVersion: 1,
          currentSemVer: version,
          releases: [
            {
              ...shared,
              architecture: "x64",
              upgradeCode: "{DA2F1078-D093-4D58-B1DE-85A4402E49FF}",
              semVer: version,
              msiProductVersion: version,
              persistedStateMajor: 1,
              artifactRelativePath: `versions/${version}/Pe.Tools-${version}.msi`,
              sizeBytes: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              publishedAtUtc: new Date(generation * 1000).toISOString(),
            },
          ],
        }),
      );
      openssl(
        ...["cms", "-sign", "-binary", "-md", "sha256", "-outform", "DER"],
        ...["-in", written.manifest, "-signer", cert, "-inkey", key],
        ...["-out", join(written.feed, releaseFeedNames.signature)],
      );
      return written;
    },
  };
}
