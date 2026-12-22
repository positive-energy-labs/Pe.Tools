import { hostOpCatalog } from "@pe/host-contracts/catalog";

export const nativeDispatchDeclaration = (key: string) =>
  hostOpCatalog.find((operation) => operation.key === key);
