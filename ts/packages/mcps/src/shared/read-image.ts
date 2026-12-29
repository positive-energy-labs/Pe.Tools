import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createTool } from "./tool.ts";
import z from "zod";
import * as os from "node:os";

function resolveImagePath(requested: string) {
  const expanded =
    requested === "~" || /^~[\\/]/.test(requested)
      ? path.join(os.homedir(), requested.slice(2))
      : requested;
  return path.resolve(expanded);
}

const imageMediaTypesByExtension: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export const defaultReadImageMaxBytes = 5 * 1024 * 1024;

const readImageInputSchema = z.object({
  filePath: z
    .string()
    .min(1)
    .describe(
      "Absolute path (or one starting with ~) to a .png, .jpg/.jpeg, .webp, or .gif image file anywhere this machine can read, including Desktop, Downloads and project shares.",
    ),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(20 * 1024 * 1024)
    .default(defaultReadImageMaxBytes)
    .describe("Refuse files larger than this many bytes. Defaults to 5MB."),
});

interface ReadImageSuccess {
  text: string;
  mediaType: string;
  byteSize: number;
  data: string;
}

export interface ReadImageFailure {
  text: string;
  isError: true;
}

export type ReadImageResult = ReadImageSuccess | ReadImageFailure;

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

export const readImage = createTool({
  id: "read_image",
  description:
    "View an image file from disk (png/jpeg/webp/gif) so you can actually SEE it. Use when you need to look at exported Revit view images, plan/sheet PNGs, or other visual artifacts referenced by path.",
  inputSchema: readImageInputSchema,
  execute: async (input): Promise<ReadImageResult> => {
    const absolutePath = resolveImagePath(input.filePath);
    const mediaType = imageMediaTypesByExtension[path.extname(absolutePath).toLowerCase()];
    if (!mediaType) {
      return readImageFailure(
        `Unsupported image extension for "${absolutePath}". Supported: .png, .jpg, .jpeg, .webp, .gif.`,
      );
    }

    let byteSize: number;
    try {
      const stats = await fs.stat(absolutePath);
      if (!stats.isFile()) return readImageFailure(`Not a file: "${absolutePath}".`);
      byteSize = stats.size;
    } catch {
      return readImageFailure(`Image not found: "${absolutePath}".`);
    }

    const maxBytes = input.maxBytes ?? defaultReadImageMaxBytes;
    if (byteSize > maxBytes) {
      return readImageFailure(
        `Image is ${byteSize} bytes, over the ${maxBytes}-byte limit. Pass a larger maxBytes if you really need it.`,
      );
    }

    const bytes = await fs.readFile(absolutePath);
    return {
      text: `${absolutePath} (${byteSize} bytes, ${mediaType})`,
      mediaType,
      byteSize,
      data: bytes.toString("base64"),
    };
  },
});

function readImageFailure(text: string): ReadImageFailure {
  return { text, isError: true };
}
