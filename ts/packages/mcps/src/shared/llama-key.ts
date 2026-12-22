import { credentialRegistry, type Secret } from "@pe/host-contracts/credential-read";
import { outwardSendsKind } from "@pe/host-contracts/node/outward-sends";
import { firmHome, noFirmHomeText } from "@pe/host-contracts/node/product-paths";
import {
  type KeyRefusal,
  type KeyRole,
  minimumInferenceKeyLength,
  resolveKey,
} from "@pe/host-contracts/node/shared-keys";
import type { OutwardSend } from "@pe/host-contracts/outward-sends";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { randomUUID } from "node:crypto";
import { appendStateLine } from "@pe/host-contracts/node/kinds";

import { stateTree } from "@pe/host-contracts/node/service-identity";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { LLAMA_CLOUD_KEY_VAR, type LlamaSend } from "./llama-parse.ts";

function recordOutwardSend(
  machine: StateRoot,
  send: Omit<OutwardSend, "at" | "payer"> & { payer: Exclude<OutwardSend["payer"], "unknown"> },
): void {
  appendStateLine(
    outwardSendsKind.in(machine).path,
    JSON.stringify({ ...send, at: new Date().toISOString() }),
  );
}

const keyRefusalText = (refused: KeyRefusal, role: KeyRole): string =>
  refused === "no-shared-root"
    ? `No key '${role}': none of your own. ${noFirmHomeText(firmHome())}`
    : refused === "no-shared-key"
      ? `No key '${role}': none of your own, and the firm keys.json has no '${role}'.`
      : refused === "key-too-short"
        ? `The key for '${role}' must be at least ${minimumInferenceKeyLength} characters.`
        : `No key '${role}': the firm keys.json is unreadable or not a flat { role: value } map.`;

type LlamaPayer = "personal-key" | "firm-key";

export const noteLlamaSend =
  (machine: StateRoot, payer: LlamaPayer) =>
  ({ fileName, pages }: LlamaSend): void => {
    try {
      recordOutwardSend(machine, {
        id: randomUUID(),
        service: "LlamaCloud",
        file: fileName,
        pages,
        payer,
      });
    } catch {
      throw new Error(
        "Pea could not write the payer record. The document was not uploaded. Try again.",
      );
    }
  };
export const runtimeMachine = () => stateTree(runtimeRoot());

export function requireLlamaCloudKey(env: NodeJS.ProcessEnv = process.env): {
  value: Secret;
  payer: LlamaPayer;
} {
  const own = credentialRegistry.read(
    "provider:local:llamaparse.api-key",
    () => env[LLAMA_CLOUD_KEY_VAR]?.trim() || undefined,
  );
  if (own) return { value: own, payer: "personal-key" };
  const key = resolveKey(null, "llamaparse.api-key", runtimeMachine());
  if ("refused" in key)
    throw new Error(
      `${keyRefusalText(key.refused, "llamaparse.api-key")} ${LLAMA_CLOUD_KEY_VAR} is not set in the host environment either.`,
    );
  return { value: key.value, payer: "firm-key" };
}
