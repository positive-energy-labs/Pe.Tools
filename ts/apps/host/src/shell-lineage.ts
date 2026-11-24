import type { DocumentKey, PlacesFile } from "@pe/agent-contracts";

export type FieldOrder = Readonly<Record<string, Readonly<Record<string, number>>>>;

export function placeUrl(link: string) {
  if (!link.startsWith("/") || link.startsWith("//")) return null;
  const url = URL.parse(link, "https://place.invalid");
  return url?.origin === "https://place.invalid" ? url : null;
}

export function moveTab(link: string, from: DocumentKey, to: DocumentKey) {
  const url = placeUrl(link);
  if (url?.searchParams.get("target") !== from) return link;
  const params = url.search
    .slice(1)
    .split("&")
    .map((part) =>
      new URLSearchParams(part).has("target") ? "target=" + encodeURIComponent(to) : part,
    );
  return url.pathname + "?" + params.join("&") + url.hash;
}

// Merge the retired key's fields into its successor by per-field write stamp, bump the
// successor's revision, and delete the source (TraceShellReadings MoveFields mirrors this).
export function moveFields(
  fields: PlacesFile["fields"],
  order: FieldOrder,
  from: DocumentKey,
  to: DocumentKey,
) {
  const slots = new Map(Object.entries(fields));
  const source = slots.get(from);
  if (!source) return { fields, order };
  const stamps = new Map(Object.entries(order));
  const sourceStamps = new Map(Object.entries(stamps.get(from) ?? {}));
  const destinationStamps = new Map(Object.entries(stamps.get(to) ?? {}));
  const destination = slots.get(to);
  const merged = new Map(Object.entries(destination?.value ?? {}));
  for (const [field, fieldValue] of Object.entries(source.value)) {
    const written = sourceStamps.get(field) ?? 0;
    if (merged.has(field) && written <= (destinationStamps.get(field) ?? 0)) continue;
    merged.set(field, fieldValue);
    destinationStamps.set(field, written);
  }
  slots.delete(from);
  stamps.delete(from);
  slots.set(
    to,
    destination
      ? { revision: destination.revision + 1, value: Object.fromEntries(merged) }
      : source,
  );
  stamps.set(to, Object.fromEntries(destinationStamps));
  return { fields: Object.fromEntries(slots), order: Object.fromEntries(stamps) };
}
