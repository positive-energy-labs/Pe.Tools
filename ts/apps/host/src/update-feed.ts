import { productInstallLayout, productPathNames } from "@pe/host-contracts/contracts";
import {
  defaultFirmHome,
  homesConfig,
  insideTestRoot,
  toldHome,
} from "@pe/host-contracts/node/product-paths";
import { productPath } from "@pe/host-contracts/node/windows-path";
import type { UpdaterExecutionOutcome } from "@pe/host-contracts/pe-revit-contract";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

export const releaseFeedNames = {
  folder: "Releases",
  manifest: "releases.json",
  signature: "releases.json.p7s",
  policy: "release-publisher-policy.json",
} as const;

const READ_TIMEOUT_MS = 10_000;
const INSTALLER_TIMEOUT_MS = 20 * 60_000;

export interface UpdatePaths {
  readonly manifestPath: string;
  readonly signaturePath: string;
  readonly policyPath: string;
  readonly trustedGenerationFloor?: number;
}

const policySchema = z.object({ trustedGenerationFloor: z.number().int().positive().optional() });
const manifestSchema = z.object({
  releases: z.array(
    z.object({
      semVer: z.string(),
      artifactRelativePath: z.string().min(1),
      sizeBytes: z.number().int().positive(),
    }),
  ),
});

const missing = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const nothingInstalled = "Nothing was installed.";

export const installedPolicyPath = (installedDir: string) =>
  join(
    dirname(join(installedDir, productInstallLayout["VersionedApp:host"])),
    releaseFeedNames.policy,
  );

export function updateRefusalWords(outcome: UpdaterExecutionOutcome): string {
  const code = outcome.errorCode ?? "";
  const words = (() => {
    if (code.startsWith("CMS_") || code.startsWith("RELEASES_MANIFEST_"))
      return `The release list in the firm folder does not match its signature. Google Drive may still be syncing it. If this lasts, someone changed it. ${nothingInstalled}`;
    switch (code) {
      case "PUBLISHER_POLICY_MISMATCH":
        return `The release list in the firm folder is signed by a publisher this copy of Pe.Tools does not trust. ${nothingInstalled}`;
      case "STALE_SELECTION_GENERATION":
        return `The release list in the firm folder is older than this copy of Pe.Tools accepts. Google Drive may still be syncing, or someone put an old list back. ${nothingInstalled}`;
      case "REVIT_RUNNING":
        return `Revit is using Pe.Tools. Close Revit, then update again. ${nothingInstalled}`;
      case "SIZE_MISMATCH":
      case "SHA256_MISMATCH":
        return `The installer in the firm folder is not the one that was published. ${nothingInstalled}`;
      case "AUTHENTICODE_TRUST_FAILED":
        return `Windows does not trust the signature on the installer in the firm folder. ${nothingInstalled}`;
      default:
        return null;
    }
  })();
  if (!words) return outcome.message ?? "The update check was refused without a reason.";
  return `${words} (${code})`;
}

export function createUpdateFeed(
  installedDir: string,
  timeouts: { readonly read?: number; readonly installer?: number } = {},
) {
  const mirror = join(installedDir, productPathNames.cacheDirectoryName, "updates");
  const policyPath = installedPolicyPath(installedDir);
  const unansweredDrives = new Set<string>();

  const fromDrive = async <T>(path: string, timeoutMs: number, read: () => Promise<T>) => {
    const silent = () =>
      new Error(
        `Google Drive did not hand over ${path}. Check that Google Drive is running and online.`,
      );
    const drive = productPath(path).parse(path).root;
    if (unansweredDrives.has(drive)) throw silent();
    unansweredDrives.add(drive);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = read().finally(() => {
      unansweredDrives.delete(drive);
    });
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(silent()), timeoutMs);
        }),
      ]);
    } catch (error) {
      if (missing(error)) throw error;
      throw silent();
    } finally {
      clearTimeout(timer);
    }
  };
  const readTimeout = timeouts.read ?? READ_TIMEOUT_MS;
  const sizeOf = (path: string) =>
    fromDrive(path, readTimeout, () => stat(path)).then(
      (info) => (info.isFile() ? info.size : null),
      (error) => {
        if (missing(error)) return null;
        throw error;
      },
    );
  const folderExists = (path: string) =>
    fromDrive(path, readTimeout, () => stat(path)).then(
      (info) => info.isDirectory(),
      (error) => {
        if (missing(error)) return false;
        throw error;
      },
    );

  const feedFolder = async () => {
    await homesConfig.refresh();
    const firm = insideTestRoot(toldHome("firm", homesConfig.known)?.path ?? defaultFirmHome);
    if (!(await folderExists(firm))) {
      const drive = productPath(firm).parse(firm).root;
      throw new Error(
        (await folderExists(drive))
          ? `The firm folder ${firm} is not there. Check your access to the shared drive, or choose the folder in Settings › Host › Content homes.`
          : `The firm folder ${firm} is out of reach because this computer has no ${drive}. Start Google Drive and sign in.`,
      );
    }
    return productPath(firm).join(firm, releaseFeedNames.folder);
  };

  const installerFor = async (feed: string, version: string) => {
    const { releases } = manifestSchema.parse(
      JSON.parse(await readFile(join(mirror, releaseFeedNames.manifest), "utf8")),
    );
    const release = releases.find((row) => row.semVer === version);
    if (!release) throw new Error(`The release list names no installer for ${version}.`);
    const local = resolve(mirror, release.artifactRelativePath.replaceAll("\\", "/"));
    const inside = relative(mirror, local);
    if (inside.startsWith("..") || isAbsolute(inside))
      throw new Error(`The release list puts the ${version} installer outside its own folder.`);
    return { local, source: join(feed, inside), sizeBytes: release.sizeBytes };
  };

  return {
    async readList(): Promise<UpdatePaths> {
      let policy: z.infer<typeof policySchema>;
      try {
        policy = policySchema.parse(JSON.parse(await readFile(policyPath, "utf8")));
      } catch (error) {
        if (!missing(error)) throw error;
        throw new Error(
          "This copy of Pe.Tools was built without a release publisher, so it cannot update itself. Install the next version by hand.",
        );
      }
      const feed = await feedFolder();
      const read = async (name: string, absent: string) => {
        const path = join(feed, name);
        try {
          return await fromDrive(path, readTimeout, () => readFile(path));
        } catch (error) {
          throw missing(error) ? new Error(absent) : error;
        }
      };
      const manifest = await read(
        releaseFeedNames.manifest,
        `No Pe.Tools release is published in ${feed} yet.`,
      );
      const signature = await read(
        releaseFeedNames.signature,
        `Google Drive has not finished syncing ${feed}: the release list has no signature yet.`,
      );
      await mkdir(mirror, { recursive: true });
      const paths = {
        manifestPath: join(mirror, releaseFeedNames.manifest),
        signaturePath: join(mirror, releaseFeedNames.signature),
      };
      await writeFile(paths.manifestPath, manifest);
      await writeFile(paths.signaturePath, signature);
      return { ...paths, policyPath, trustedGenerationFloor: policy.trustedGenerationFloor };
    },

    async confirmInstaller(version: string): Promise<void> {
      const feed = await feedFolder();
      const installer = await installerFor(feed, version);
      const size = await sizeOf(installer.source);
      if (size !== installer.sizeBytes)
        throw new Error(
          `Pe.Tools ${version} is published, but Google Drive has not finished syncing its installer to this computer.`,
        );
    },

    async fetchInstaller(version: string): Promise<void> {
      const feed = await feedFolder();
      const { local, source, sizeBytes } = await installerFor(feed, version);
      await rm(join(mirror, "versions"), { recursive: true, force: true });
      await mkdir(dirname(local), { recursive: true });
      const part = `${local}.part`;
      try {
        await fromDrive(source, timeouts.installer ?? INSTALLER_TIMEOUT_MS, () =>
          copyFile(source, part),
        );
      } catch (error) {
        throw missing(error)
          ? new Error(`Google Drive has not finished syncing the ${version} installer.`)
          : error;
      }
      if ((await stat(part)).size !== sizeBytes)
        throw new Error(`The ${version} installer in the firm folder is not the published size.`);
      await rename(part, local);
    },

    forgetInstaller: () => rm(join(mirror, "versions"), { recursive: true, force: true }),
  };
}
