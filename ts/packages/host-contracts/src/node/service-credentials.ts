import {
  serviceFilePath,
  type ServiceFile as SdkServiceFile,
  type ServiceToken,
} from "@pe/revit-client/pe-service";
import { existsSync } from "node:fs";
import { credentialRegistry, reveal, type Secret } from "../credential-read.ts";

export { normalizeSourceRoot } from "@pe/revit-client/pe-service";
export { rememberServicePort } from "@pe/revit-client/pe-service-host";

export type ServiceFile = Omit<SdkServiceFile, "token"> & { readonly token: Secret };

const credentials = new WeakMap<ServiceToken, Secret>();
export const receiptSlot = (path: string) => `service:${path}`;

export function sdkToken(secret: Secret): ServiceToken {
  const token = () => reveal(secret);
  credentials.set(token, secret);
  return token;
}

export function wrapReceiptToken(value: string, path?: string): ServiceToken {
  if (path === undefined) throw new TypeError("Expected a service receipt path");
  return sdkToken(credentialRegistry.read(receiptSlot(path), () => value));
}

export function project(file: SdkServiceFile): ServiceFile {
  const token = credentials.get(file.token);
  if (token === undefined) throw new TypeError("Expected a registered service credential");
  return { ...file, token };
}

export function releaseMissingReceipt(path: string) {
  if (!existsSync(path)) credentialRegistry.release(receiptSlot(path));
}

export function receipt(
  appBase: string,
  name: string,
  file: SdkServiceFile | null,
): ServiceFile | null {
  if (file) return project(file);
  releaseMissingReceipt(serviceFilePath(appBase, name));
  return null;
}
