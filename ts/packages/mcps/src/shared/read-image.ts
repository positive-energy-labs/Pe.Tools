interface ShownPictures {
  text: string;
  images: ReadonlyArray<{ data: string; mediaType: string }>;
}

export function picturesOf(result: unknown): ShownPictures | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const record = result as { isError?: unknown; text?: unknown; images?: unknown };
  if (record.isError === true || typeof record.text !== "string") return undefined;
  const picture = (value: unknown): value is { data: string; mediaType: string } =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as { data?: unknown }).data === "string" &&
    String((value as { mediaType?: unknown }).mediaType).startsWith("image/");
  if (picture(record)) return { text: record.text, images: [record] };
  return Array.isArray(record.images) && record.images.every(picture)
    ? { text: record.text, images: record.images }
    : undefined;
}
