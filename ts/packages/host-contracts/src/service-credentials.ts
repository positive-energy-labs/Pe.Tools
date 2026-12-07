import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  discoverService as sdkDiscoverService,
  discoverServiceSync as sdkDiscoverServiceSync,
  isAuthorizedShutdown,
  readServiceFile as sdkReadServiceFile,
  readServiceFileSync as sdkReadServiceFileSync,
  serviceFilePath,
  sweepDeadServiceFiles as sdkSweepDeadServiceFiles,
  type ServiceFile as SdkServiceFile,
  type ServiceToken,
} from "@pe/revit-client/pe-service";
import {
  claimServiceHost as sdkClaimServiceHost,
  type ServiceHostDescriptor as SdkServiceHostDescriptor,
} from "@pe/revit-client/pe-service-host";
import { readCredential, releaseCredential, reveal, type Secret } from "./credential-read.ts";

export {
  createServiceFile,
  normalizeSourceRoot,
  serviceFilePath,
  writeServiceFile,
} from "@pe/revit-client/pe-service";
export { chooseServicePort, rememberServicePort } from "@pe/revit-client/pe-service-host";

export type ServiceFile = Omit<SdkServiceFile, "token"> & { readonly token: Secret };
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

const credentials = new WeakMap<ServiceToken, Secret>();
const receiptSlot = (path: string) => `service:${path}`;

function sdkToken(secret: Secret): ServiceToken {
  const token = () => reveal(secret);
  credentials.set(token, secret);
  return token;
}

function wrapReceiptToken(value: string, path?: string): ServiceToken {
  if (path === undefined) throw new TypeError("Expected a service receipt path");
  return sdkToken(readCredential(receiptSlot(path), () => value));
}

function project(file: SdkServiceFile): ServiceFile {
  const token = credentials.get(file.token);
  if (token === undefined) throw new TypeError("Expected a registered service credential");
  return { ...file, token };
}

function releaseMissingReceipt(path: string) {
  if (!existsSync(path)) releaseCredential(receiptSlot(path));
}

function receipt(appBase: string, name: string, file: SdkServiceFile | null): ServiceFile | null {
  if (file) return project(file);
  releaseMissingReceipt(serviceFilePath(appBase, name));
  return null;
}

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

export function discoverServiceSync(appBase: string, name: string): ServiceFile | null {
  return receipt(appBase, name, sdkDiscoverServiceSync(appBase, name, wrapReceiptToken));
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
        if (sourcePath === undefined) return sdkToken(readCredential(claimSlot, () => value));
        prior = readCredential(receiptSlot(sourcePath), () => value);
        return sdkToken(prior);
      },
    });
    if (!result.claimed)
      return { ...result, incumbent: result.incumbent && project(result.incumbent) };

    const { handle } = result;
    const serviceFile = project(handle.serviceFile);
    if (prior) releaseCredential(receiptSlot(path), prior);
    acquired = true;
    return {
      claimed: true,
      handle: {
        serviceFile,
        async release() {
          try {
            await handle.release();
          } finally {
            releaseCredential(claimSlot, serviceFile.token);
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
      releaseCredential(claimSlot);
      releaseMissingReceipt(path);
    }
  }
}

export function authorizeShutdownFor(handle: ServiceHostHandle) {
  return (headers: Record<string, string | string[] | undefined>, body: unknown) =>
    isAuthorizedShutdown(headers, body, () => reveal(handle.serviceFile.token));
}
