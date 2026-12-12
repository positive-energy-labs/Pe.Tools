import { productInstallLayout, productPathNames } from "@pe/host-contracts/contracts";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { toldHome } from "@pe/host-contracts/node/product-paths";
import { join } from "node:path";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { HostLane } from "@pe/host-contracts/runtime-owner";
import type { HomeFiles } from "@pe/host-internal/home-files";
import { peDbRouteDocumentStore, sharedPeDb } from "@pe/host-internal/sqlite";
import type { HostOffer } from "@pe/host-internal/product";
import { CaptureStore } from "@pe/host-internal/sqlite";
import type { PeaRuntimeCapabilities } from "@pe/runtime";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";

export type { HostLane } from "@pe/host-contracts/runtime-owner";

export type HostOwnership = {
  readonly executablePath: string;
  readonly lane: HostLane;
  readonly processId: number;
  readonly serviceName: string;
  readonly sourceRoot: string | null;
  readonly installedRoot: string | null;
  /** The one state root, computed once from the told owner; host code never re-derives it. */
  readonly rootPath: string;
};

const NO_REVIT_ARGUMENT = "--no-revit";
export const hostCapabilities = resolveHostCapabilities();
export const hostOwnership = resolveHostOwnership();

/** A home override owns the SDK's session registry, endpoint files and recent documents. */
const userHome = toldHome("user");
// The SDK splits PE_SESSION_FILES_ROOT on semicolons without an escaping rule.
if (userHome?.found === "override" && hostOwnership.rootPath.includes(";"))
  throw Error("The isolated home path cannot contain the SDK session-root separator (;).");
const isolatedSessionFilesRoot = join(hostOwnership.rootPath, "sdk", "files");
export const hostRevitState =
  userHome?.found === "override"
    ? {
        kind: "isolated" as const,
        recentsFile: join(userHome.path, "Revit", "recents.json"),
        sessionFilesRoot: isolatedSessionFilesRoot,
        sdkEnv: {
          PE_SESSION_FILES_ROOT: isolatedSessionFilesRoot,
          PE_SESSION_REGISTRY_ROOT: join(hostOwnership.rootPath, "sdk", "registry"),
        },
      }
    : { kind: "machine" as const };
/**
 * The one offer every product body takes. Every site hands a value this makes, so none assembles a
 * subset of its own.
 */
export const hostOffer = <C extends HostOffer["captures"]>(
  captures: C,
  files: HomeFiles["Service"],
): HostOffer & { readonly captures: C } => ({ captures, roots: hostOwnership, files });
/**
 * This host's machine state: the one table of its state paths, and the root every state kind is
 * minted from (`kind.in(hostState(), ...)`; `hostState().home(home)` binds a home to this machine).
 */
export const hostState = () => stateTree(hostOwnership.rootPath);
/** This host's one `pe.db` (ADR 0067): the host process is its only writer. */
export const hostPeDb = () =>
  sharedPeDb(join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db"));
/** Work over `pe.db`: every route's documents and retained undo, Save As in one transaction. */
export const hostWorkStore = () => peDbRouteDocumentStore(hostPeDb);

/** Default `CaptureStore` layer backed by `cache.db` + CAS under the host's state root. */
export const hostCaptureStoreLayer = (
  directory: StateDirectory = hostState().directory("host", hostOwnership.serviceName, "cache"),
  apsCachePath = join(
    hostOwnership.rootPath,
    productPathNames.stateDirectoryName,
    productPathNames.globalDirectoryName,
    "parameters-service-cache.json",
  ),
) => CaptureStore.layer(directory, apsCachePath);

function resolveHostCapabilities(argv: readonly string[] = process.argv): PeaRuntimeCapabilities {
  return { revit: !argv.includes(NO_REVIT_ARGUMENT) };
}

function resolveHostOwnership(): HostOwnership {
  const owner = resolveRuntimeOwner({
    requireConfiguredLane: true,
    app: "host",
    noRevit: !hostCapabilities.revit,
  });
  return {
    // SDK service reuse compares the receipt to the manifest's launch entry. The PID
    // remains the serving Node process, whose lifetime is proven by the SDK owner lock.
    executablePath: owner.installedRoot
      ? join(owner.installedRoot, productInstallLayout["VersionedApp:host"])
      : process.execPath,
    processId: process.pid,
    ...owner,
  };
}
