import { credentialRegistry, type Secret, reveal } from "@pe/host-contracts/credential-read";
import {
  type ServiceFile,
  project,
  receipt,
  receiptSlot,
  releaseMissingReceipt,
  sdkToken,
  wrapReceiptToken,
} from "@pe/host-contracts/node/service-credentials";
import {
  isAuthorizedShutdown,
  discoverService as sdkDiscoverService,
  readServiceFile as sdkReadServiceFile,
  readServiceFileSync as sdkReadServiceFileSync,
  sweepDeadServiceFiles as sdkSweepDeadServiceFiles,
  serviceFilePath,
} from "@pe/revit-client/pe-service";
import {
  type ServiceHostDescriptor as SdkServiceHostDescriptor,
  claimServiceHost as sdkClaimServiceHost,
} from "@pe/revit-client/pe-service-host";
import { randomUUID } from "node:crypto";

export { chooseServicePort } from "@pe/revit-client/pe-service-host";
export { serviceFilePath };

export type ServiceHostDescriptor = Omit<SdkServiceHostDescriptor, "wrapToken" | "onEvict"> & {
  readonly onEvict?: (file: ServiceFile) => void;
};
export interface ServiceHostHandle {
  readonly serviceFile: ServiceFile;
  release(): Promise<void>;
}
type ClaimResult =
  | { readonly claimed: true; readonly handle: ServiceHostHandle }
  | { readonly claimed: false; readonly reason: string; readonly incumbent?: ServiceFile };

export async function readServiceFile(appBase: string, name: string): Promise<ServiceFile | null> {
  return receipt(appBase, name, await sdkReadServiceFile(appBase, name, wrapReceiptToken));
}

export async function discoverService(
  appBase: string,
  name: string,
  options?: { readonly verifyOwner?: boolean },
): Promise<ServiceFile | null> {
  return receipt(
    appBase,
    name,
    await sdkDiscoverService(appBase, name, { ...options, wrapToken: wrapReceiptToken }),
  );
}

export async function sweepDeadServiceFiles(
  ...args: Parameters<typeof sdkSweepDeadServiceFiles>
): Promise<string[]> {
  const swept = await sdkSweepDeadServiceFiles(...args);
  for (const name of swept) releaseMissingReceipt(serviceFilePath(args[0], name));
  return swept;
}

export async function claimServiceHost(
  appBase: string,
  { onEvict, ...descriptor }: ServiceHostDescriptor,
): Promise<ClaimResult> {
  const path = serviceFilePath(appBase, descriptor.name);
  const claimSlot = `service:claim:${randomUUID()}`;
  let prior: Secret | undefined;
  let acquired = false;
  try {
    const result = await sdkClaimServiceHost(appBase, {
      ...descriptor,
      onEvict: onEvict && ((file) => onEvict(project(file))),
      wrapToken(value, sourcePath) {
        if (sourcePath === undefined)
          return sdkToken(credentialRegistry.read(claimSlot, () => value));
        prior = credentialRegistry.read(receiptSlot(sourcePath), () => value);
        return sdkToken(prior);
      },
    });
    if (!result.claimed)
      return { ...result, incumbent: result.incumbent && project(result.incumbent) };

    const { handle } = result;
    const serviceFile = project(handle.serviceFile);
    if (prior) credentialRegistry.release(receiptSlot(path), prior);
    acquired = true;
    return {
      claimed: true,
      handle: {
        serviceFile,
        async release() {
          try {
            await handle.release();
          } finally {
            credentialRegistry.release(claimSlot, serviceFile.token);
            // Reconcile the receipt slot with the SDK's compare-and-delete, including a successor.
            receipt(
              appBase,
              descriptor.name,
              sdkReadServiceFileSync(appBase, descriptor.name, wrapReceiptToken),
            );
          }
        },
      },
    };
  } finally {
    if (!acquired) {
      credentialRegistry.release(claimSlot);
      releaseMissingReceipt(path);
    }
  }
}

export function authorizeShutdownFor(handle: ServiceHostHandle) {
  return (headers: Record<string, string | string[] | undefined>, body: unknown) =>
    isAuthorizedShutdown(headers, body, () => reveal(handle.serviceFile.token));
}
