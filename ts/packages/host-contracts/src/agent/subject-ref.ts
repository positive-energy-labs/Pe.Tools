import { documentKeySchema, type DocumentKey } from "./document-key.ts";
export { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { subjectCodec, type SubjectRefCode } from "./subject-code.ts";
export { uniqueIdSchema, subjectRefCodeSchema } from "./subject-code.ts";
export type { SubjectKeyKind, SubjectRefCode, UniqueId } from "./subject-code.ts";

export const documentKeyOf = (text: string): DocumentKey => documentKeySchema.parse(text);
export const { decode, subjectCode, subjectOf } = subjectCodec(documentKeySchema);

/** One family/type spelling for subjects and domain readouts. */
export function familyTypeName(node: { family?: string | null; type?: string | null }): string {
  const family = node.family?.includes("_") && node.type?.trim() ? null : node.family;
  return [...new Set([family, node.type].map((v) => v?.trim()).filter(Boolean))].join(" · ");
}

/** Names come from the current roster, then the subject itself; unknown elements never expose a raw code. */
export function subjectName(
  code: string,
  roster: readonly { id: string; label: string }[] = [],
): string {
  const parsed = decode(code);
  if (!parsed.ok) return "subject";
  const ref = parsed.value;
  const base = subjectCode({ ...ref, sub: undefined });
  const known = roster.find((row) => row.id === base)?.label;
  const name =
    known ??
    (ref.keyKind === "name"
      ? ref.key.length === 2
        ? familyTypeName({ family: ref.key[0], type: ref.key[1] })
        : ref.key.join(" · ")
      : ref.keyKind === "UniqueId"
        ? `element ${ref.key.slice(0, 8)}`
        : ref.key);
  return ref.sub ? `${name} · ${"port" in ref.sub ? `port ${ref.sub.port}` : ref.sub.field}` : name;
}

/** ADR 0035 rule 3: a `parameter` binding keys by UniqueId with no sub and no placement. */
/** A one-name subject set (`name:["<key>"]`) for a route whose subject is one named thing (an op, a Page). */
export const oneName = (key: string) => ({
  kind: "ids" as const,
  ids: key ? [subjectCode({ keyKind: "name", key: [key] })] : [],
});
/** The first name key of a subject set, or "" with none chosen; a non-name ref is not one. */
export const nameOf = (
  value:
    | { readonly kind: "all" }
    | { readonly kind: "ids"; readonly ids: readonly SubjectRefCode[] },
): string => {
  const ref = value.kind === "ids" && value.ids[0] ? subjectOf(value.ids[0]) : null;
  return ref?.keyKind === "name" ? (ref.key[0] ?? "") : "";
};
