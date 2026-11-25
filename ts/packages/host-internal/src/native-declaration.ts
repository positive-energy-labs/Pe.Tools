import { hostOpCatalog } from "@pe/host-contracts/catalog";

/** Shared generated declaration lookup. Pod read handles load it without the host runtime. */
export const nativeDispatchDeclaration = (key: string) =>
  hostOpCatalog.find((operation) => operation.key === key);
