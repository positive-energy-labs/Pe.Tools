import { OutcomeLine } from "@pe/ui/write";

export const UnrecognizedShape = () => (
  <OutcomeLine
    kind="error"
    text="unrecognized response shape: this curated view cannot narrow the payload; see the raw response below"
  />
);
export type OpViewProps = {
  data: unknown;
  opKey: string;
  request: unknown;
};

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asRecords(value: unknown): Record<string, unknown>[] {
  return asArray(value).flatMap((item) => {
    const record = asRecord(item);
    return record ? [record] : [];
  });
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function text(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value as string | number | boolean);
}

/** The host's issues, one line each; anything above Info wears caution. */
export const Issues = ({ issues }: { issues: unknown }) =>
  asRecords(issues).map((issue, i) => (
    <p
      key={i}
      {...(issue.severity === "Info" ? { className: "text-ink-2" } : { "data-tone": "caution" })}
    >
      {text(issue.severity).toLowerCase()} {text(issue.code)}: {text(issue.message)}
    </p>
  ));
