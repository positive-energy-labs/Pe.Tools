import { homeKind, read, stateKind, type StateRoot } from "@pe/host-contracts/kinds";
import { productPathNames } from "@pe/host-contracts/contracts";
import { firmHome } from "@pe/host-contracts/product-paths";
import { z } from "zod";

export function normalizeGateway(value: string) {
  const url = URL.parse(value.trim());
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    return undefined;
  return url.href.replace(/\/+$/, "");
}

export const gatewayOverrideKind = stateKind({
  schema: z.object({
    gateway: z
      .string()
      .refine(
        (value) => value === "" || value === "direct" || normalizeGateway(value) !== undefined,
      ),
  }),
  place: () => "Inference gateway override",
  segments: () => ["agent-inference.json"],
});

export const firmGatewayKind = homeKind({
  schema: z.object({
    gateway: z.string().refine((value) => normalizeGateway(value) !== undefined),
  }),
  place: () => "Firm inference gateway",
  segments: () => [productPathNames.homeSettingsDirectoryName, "agent-inference.json"],
});

export function readGatewaySettings(machine: StateRoot) {
  const override = read(gatewayOverrideKind.in(machine));
  const root = firmHome().root;
  const firm = root ? read(firmGatewayKind.in({ root, tier: "firm", machine })) : undefined;
  if (
    (override.kind !== "ok" && override.kind !== "missing") ||
    (firm && firm.kind !== "ok" && firm.kind !== "missing")
  )
    throw Error("The inference gateway settings could not be read.");
  return {
    override:
      override.kind === "ok"
        ? (normalizeGateway(override.value.gateway) ?? override.value.gateway)
        : "",
    firm: firm?.kind === "ok" ? (normalizeGateway(firm.value.gateway) ?? "") : "",
  };
}
