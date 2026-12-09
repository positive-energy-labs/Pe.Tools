import { createHash } from "node:crypto";

/**
 * Portable and derived object kinds stored in the immutable SHA-256 CAS.
 * Transport-agnostic: stored at `blobs/sha256/<aa>/<sha>` locally today and
 * directly addressable for cloud sync later.
 */
export type CasObjectKind =
  | "work-commit"
  | "element-digest"
  | "gpk1-pack"
  | "branch-announcement"
  | "observation"
  | "recording-blob"
  | "family-record"
  | "capture"
  | "job-result";

export interface WorkCommitCasObject {
  readonly kind: "work-commit";
  readonly schemaVersion: 1;
  readonly subject: string;
  readonly parentSha: string | null;
  readonly author: string;
  readonly committedAt: string;
  readonly payload: unknown;
}

export interface ElementDigestCasObject {
  readonly kind: "element-digest";
  readonly schemaVersion: 1;
  readonly source: string;
  readonly documentKey: string;
  readonly documentVersionGuid: string;
  readonly numberOfSaves: number;
  readonly encoding: "json" | "json.gz";
}

export interface Gpk1PackCasObject {
  readonly kind: "gpk1-pack";
  readonly schemaVersion: 1;
  readonly identity: string;
  readonly byteLength: number;
}

export interface BranchAnnouncementCasObject {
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
  | ElementDigestCasObject
  | Gpk1PackCasObject
  | BranchAnnouncementCasObject;

/** Lowercase 64-character hexadecimal SHA-256 validator. */
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export const isSha256Hex = (value: string): boolean => SHA256_HEX_PATTERN.test(value);

/** Compute lowercase hex SHA-256 of bytes or UTF-8 string. */
export const sha256Hex = (input: Uint8Array | string): string =>
  createHash("sha256").update(input).digest("hex");

/** Deterministic JSON canonicalization with recursively sorted object keys. */
export const canonicalizeJson = (value: unknown): unknown => {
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

/** Canonical JSON UTF-8 string. */
export const canonicalJsonString = (value: unknown): string =>
  JSON.stringify(canonicalizeJson(value));

/** Canonical JSON UTF-8 bytes. */
export const canonicalJsonBytes = (value: unknown): Buffer =>
  Buffer.from(canonicalJsonString(value), "utf8");
