interface WorkCommitCasObject {
  readonly kind: "work-commit";
  readonly schemaVersion: 1;
  readonly subject: string;
  readonly parentSha: string | null;
  readonly author: string;
  readonly committedAt: string;
  readonly payload: unknown;
}

interface Gpk1PackCasObject {
  readonly kind: "gpk1-pack";
  readonly schemaVersion: 1;
  readonly identity: string;
  readonly byteLength: number;
}

interface BranchAnnouncementCasObject {
  readonly kind: "branch-announcement";
  readonly schemaVersion: 1;
  readonly lineId: string;
  readonly branchName: string;
  readonly headSha: string;
  readonly createdAt: string;
  readonly author: string;
}

export type PortableCasObject =
  | WorkCommitCasObject
  | Gpk1PackCasObject
  | BranchAnnouncementCasObject;

/** Deterministic JSON canonicalization with recursively sorted object keys. */
const canonicalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalizeJson(entry);
    }
    return out;
  }
  return value;
};

/** Canonical JSON UTF-8 bytes. */
export const canonicalJsonBytes = (value: unknown): Buffer =>
  Buffer.from(JSON.stringify(canonicalizeJson(value)), "utf8");
