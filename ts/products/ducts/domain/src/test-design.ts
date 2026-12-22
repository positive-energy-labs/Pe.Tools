import { ductsDocumentSchema, type DuctsRouteDocument } from "@pe/ducts-contract/system-work";
import { fansDocumentSchema, type FansRouteDocument } from "@pe/ducts-contract/fans/fans";

const fanSegment = (key: string) => key !== "writeIntent" && key in fansDocumentSchema.shape;

export function designOf(
  raw: Record<string, unknown> = {},
): DuctsRouteDocument & Omit<FansRouteDocument, "writeIntent"> {
  const part = (fans: boolean) =>
    Object.fromEntries(Object.entries(raw).filter(([key]) => fanSegment(key) === fans));
  return { ...fansDocumentSchema.parse(part(true)), ...ductsDocumentSchema.parse(part(false)) };
}
