import { z } from "zod";

export const packageSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const namespaceIdSchema = z
  .string()
  .regex(packageSlug)
  .refine((id) => id.trim() === id);
const reservedPackageIds = ["pages", "skills", "product"] as const;
export const packageIdSchema = namespaceIdSchema.refine(
  (id) => !reservedPackageIds.some((reserved) => reserved === id),
  "Reserved package namespace",
);

export const packageMemberPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      path.normalize("NFC") === path &&
      !/[\\<>:"|?*%#]/.test(path) &&
      path
        .split("")
        .every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127) &&
      path
        .split("/")
        .every(
          (segment) =>
            segment.length > 0 &&
            segment !== "." &&
            segment !== ".." &&
            segment.trim() === segment &&
            !segment.endsWith(".") &&
            !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
        ),
    "Expected an exact portable package-relative path",
  );
