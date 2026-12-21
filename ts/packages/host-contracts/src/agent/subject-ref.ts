import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
export { documentKeySchema, type DocumentKey } from "./document-key.ts";

declare const subjectRefCode: unique symbol;
export type SubjectRefCode = `${string}:${string}` & { readonly [subjectRefCode]: true };
declare const uniqueId: unique symbol;
export type UniqueId = string & { readonly [uniqueId]: true };
const SUBJECT_KEY_KINDS = [
  "UniqueId",
  "system-name",
  "name",
  "workspace",
  "region",
  "group",
] as const;
export type SubjectKeyKind = (typeof SUBJECT_KEY_KINDS)[number];

const text = z.string().min(1);
export const uniqueIdSchema = z.custom<UniqueId>(
  (v) => typeof v === "string" && v.length > 0 && !/^[+-]?\d+$/.test(v),
  { message: "a UniqueId is a non-empty string and never an ElementId" },
);
export const documentKeyOf = (text: string): DocumentKey => documentKeySchema.parse(text);
const placementSchema = z.strictObject({
  host: documentKeySchema,
  links: z.array(uniqueIdSchema).min(1).readonly(),
});
const subSchema = z.union([
  z.strictObject({ port: z.int().nonnegative() }),
  z.strictObject({ field: text }),
]);
const common = {
  source: documentKeySchema.optional(),
  placement: placementSchema.optional(),
  sub: subSchema.optional(),
};
const subjectRefSchema = z.discriminatedUnion("keyKind", [
  z.strictObject({ ...common, keyKind: z.literal("UniqueId"), key: uniqueIdSchema }),
  z.strictObject({ ...common, keyKind: z.literal("system-name"), key: text }),
  z.strictObject({
    ...common,
    keyKind: z.literal("name"),
    key: z.array(z.string()).min(1).readonly(),
  }),
  z.strictObject({ ...common, keyKind: z.literal("workspace"), key: text }),
  z.strictObject({ ...common, keyKind: z.literal("region"), key: text }),
  z.strictObject({ ...common, keyKind: z.literal("group"), key: text }),
]);
type SubjectRef = z.output<typeof subjectRefSchema>;
export function familyTypeName(node: { family?: string | null; type?: string | null }): string {
  const family = node.family?.includes("_") && node.type?.trim() ? null : node.family;
  return [...new Set([family, node.type].map((v) => v?.trim()).filter(Boolean))].join(" · ");
}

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

type SubjectRefRefusal = {
  readonly ok: false;
  readonly code:
    | "malformed"
    | "unknown-kind"
    | "bad-key"
    | "bad-escape"
    | "bad-source"
    | "bad-placement"
    | "bad-sub"
    | "document-mark";
  readonly reason: string;
};
type SubjectRefResult<T> = { readonly ok: true; readonly value: T } | SubjectRefRefusal;
const refuse = (code: SubjectRefRefusal["code"], reason: string): SubjectRefRefusal => ({
  ok: false,
  code,
  reason,
});
const ok = <T>(value: T): SubjectRefResult<T> => ({ ok: true, value });

const RESERVED = /[%:~@#/]/g;
const esc = (s: string) => s.replace(RESERVED, (c) => `%${c.charCodeAt(0).toString(16)}`);
const CODES = /%(25|3a|7e|40|23|2f)/g;
const unesc = (s: string): string | null =>
  s.replace(CODES, "").includes("%")
    ? null
    : s.replace(CODES, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

const keyText = (ref: SubjectRef): string =>
  ref.keyKind === "name" ? JSON.stringify(ref.key) : ref.key;
const codeOf = (ref: SubjectRef): SubjectRefCode =>
  [
    `${ref.keyKind}:${esc(keyText(ref))}`,
    ref.source === undefined ? "" : `~${esc(ref.source)}`,
    ref.placement === undefined
      ? ""
      : `@${[ref.placement.host, ...ref.placement.links].map(esc).join("/")}`,
    ref.sub === undefined
      ? ""
      : "port" in ref.sub
        ? `#port:${ref.sub.port}`
        : `#field:${esc(ref.sub.field)}`,
  ].join("") as SubjectRefCode;

const codeFor = (path: PropertyKey | undefined): SubjectRefRefusal["code"] =>
  path === "key"
    ? "bad-key"
    : path === "source"
      ? "bad-source"
      : path === "placement"
        ? "bad-placement"
        : path === "sub"
          ? "bad-sub"
          : path === "keyKind"
            ? "unknown-kind"
            : "malformed";
const admit = (raw: unknown): SubjectRefResult<SubjectRef> => {
  if (
    typeof raw === "object" &&
    raw !== null &&
    ("documentMark" in raw ||
      "mark" in raw ||
      typeof (raw as { source?: unknown }).source === "object")
  )
    return refuse("document-mark", "a document mark is observation basis, never identity");
  const parsed = subjectRefSchema.safeParse(raw);
  if (parsed.success) return ok(parsed.data);
  const issue = parsed.error.issues[0]!;
  return refuse(codeFor(issue.path[0]), issue.message);
};

const encode = (ref: SubjectRef): SubjectRefResult<SubjectRefCode> => {
  const admitted = admit(ref);
  return admitted.ok ? ok(codeOf(admitted.value)) : admitted;
};

const SEGMENTS = /^([^~@#]*)(?:~([^~@#]*))?(?:@([^~@#]*))?(?:#([^~@#]*))?$/;
export const decode = (code: string): SubjectRefResult<SubjectRef> => {
  const colon = code.indexOf(":");
  if (colon < 0) return refuse("malformed", "a SubjectRef is `<kind>:<key>`");
  const kind = code.slice(0, colon);
  if (!(SUBJECT_KEY_KINDS as readonly string[]).includes(kind))
    return refuse("unknown-kind", `unknown key kind "${kind}"`);
  const segments = SEGMENTS.exec(code.slice(colon + 1));
  if (!segments)
    return refuse(
      "malformed",
      "segments are key, ~source, @placement, #sub, in that order, once each",
    );
  const [, keyPart = "", sourcePart, placementPart, subPart] = segments;
  const rawKey = unesc(keyPart);
  if (rawKey === null) return refuse("bad-escape", "a key escapes % : ~ @ # / as %xx");
  let key: unknown = rawKey;
  if (kind === "name") {
    try {
      key = JSON.parse(rawKey);
    } catch {
      return refuse("bad-key", "a name key is a canonical JSON tuple");
    }
  }
  const raw: Record<string, unknown> = { keyKind: kind, key };
  if (sourcePart !== undefined) raw.source = unesc(sourcePart);
  if (placementPart !== undefined) {
    const [host, ...links] = placementPart.split("/").map(unesc);
    raw.placement = { host, links };
  }
  if (subPart !== undefined) {
    const tag = subPart.indexOf(":");
    const [name, value] = tag < 0 ? [subPart, ""] : [subPart.slice(0, tag), subPart.slice(tag + 1)];
    if (name === "port" && /^\d+$/.test(value)) raw.sub = { port: Number(value) };
    else if (name === "field") raw.sub = { field: unesc(value) };
    else return refuse("bad-sub", "a sub is `port:<n>` or `field:<name>`, never a free string");
  }
  const admitted = admit(raw);
  if (!admitted.ok) return admitted;
  return codeOf(admitted.value) === code
    ? admitted
    : refuse("malformed", "not the canonical spelling");
};

export const subjectRefCodeSchema = z.string().refine((v) => decode(v).ok, {
  message: "not a canonical SubjectRef code",
}) as unknown as z.ZodType<SubjectRefCode, string>;
export const subjectCode = (ref: SubjectRef): SubjectRefCode => {
  const code = encode(ref);
  if (!code.ok) throw Error(`${code.code}: ${code.reason}`);
  return code.value;
};
export const subjectOf = (code: SubjectRefCode): SubjectRef => {
  const ref = decode(code);
  if (!ref.ok) throw Error(`${ref.code}: ${ref.reason}`);
  return ref.value;
};

export const oneName = (key: string) => ({
  kind: "ids" as const,
  ids: key ? [subjectCode({ keyKind: "name", key: [key] })] : [],
});
export const nameOf = (
  value:
    | { readonly kind: "all" }
    | { readonly kind: "ids"; readonly ids: readonly SubjectRefCode[] },
): string => {
  const ref = value.kind === "ids" && value.ids[0] ? subjectOf(value.ids[0]) : null;
  return ref?.keyKind === "name" ? (ref.key[0] ?? "") : "";
};
