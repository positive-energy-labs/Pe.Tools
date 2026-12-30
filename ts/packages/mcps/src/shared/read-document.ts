import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import { reveal } from "@pe/host-contracts/credential-read";
import { installedNodeApp } from "@pe/host-contracts/node/service-identity";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import z from "zod";
import { derivedKey } from "./derived-store.ts";

import {
  llamaParser,
  parsedPagesSchema,
  parseStore,
  readDerivedJson,
  type ParsedPages,
} from "./derived-parse.ts";
import { noteLlamaSend, requireLlamaCloudKey, runtimeMachine } from "./llama-key.ts";
import { LLAMA_TIER, parseWithLlamaCloud } from "./llama-parse.ts";
import { officeExtensions, readOfficeText } from "./read-office.ts";

const cropSchema = z
  .object({
    top: z.number().min(0).max(0.95).default(0),
    right: z.number().min(0).max(0.95).default(0),
    bottom: z.number().min(0).max(0.95).default(0),
    left: z.number().min(0).max(0.95).default(0),
  })
  .refine((c) => c.left + c.right < 0.98 && c.top + c.bottom < 0.98, "crop leaves no page");

const inputSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      "Absolute local path to a document: .pdf, an image (.png .jpg .tiff, read by OCR), .xlsx (cell grid with refs) or .docx (text, tables, review comments), read directly. Other office types are not supported. For office files pages, image and crop are ignored.",
    ),
  pages: z
    .string()
    .default("1-5")
    .describe('Pages to read, 1-based: "3", "1-5", "2,7-9". Defaults to the first five.'),
  crop: cropSchema
    .optional()
    .describe(
      "Keep only a page region: the fraction cut away from each side, e.g. {top: 0.55, bottom: 0.2} keeps the band between 55% and 80% of the page height. Applies to the text and the render, and the render is sharper (200 dpi). Not available with parser: llamaparse.",
    ),
  documentKey: documentKeySchema
    .optional()
    .describe(
      "The open model (key from find) this file belongs to. When the file sits inside that model's project folder, the parse is kept in the project home so everyone on the project reuses it; otherwise, or when omitted, it is kept on this machine only.",
    ),
  parser: z
    .enum(["liteparse", "llamaparse"])
    .default("liteparse")
    .describe(
      "Text reader. 'liteparse' (default) reads locally and free. 'llamaparse' is LlamaCloud's read of the same pages (costs credits). The file is sent to LlamaCloud without asking and a notice records the send. The result is kept for later reads. image still renders locally.",
    ),
});

export type ReadDocumentInput = z.input<typeof inputSchema>;

export interface ReadDocumentResult {
  text: string;
  warnings?: Array<{ code: "no-text-layer"; page: number }>;
}

const LITE_PARSER = "liteparse/text/1";

const MAX_TEXT_CHARS = 60_000;

async function loadLiteParse(): Promise<typeof import("@llamaindex/liteparse")> {
  const app = installedNodeApp();
  try {
    return app
      ? await import(pathToFileURL(path.join(app.nativeDirectory, "liteparse.mjs")).href)
      : await import("@llamaindex/liteparse");
  } catch (error) {
    const fix = app
      ? "Repair the installed host payload."
      : "Reinstall the workspace dependencies (vp i) so @llamaindex/liteparse and its platform package are present.";
    throw new Error(
      `readDocument: the LiteParse native binary did not load on ${process.platform}-${process.arch} (${error instanceof Error ? error.message : String(error)}). ${fix}`,
    );
  }
}

export type ProjectHomeOf = (documentKey: DocumentKey) => Promise<string | null>;

async function inside(file: string, folder: string): Promise<boolean> {
  const [real, root] = await Promise.all([
    fs.realpath(file),
    fs.realpath(folder).catch(() => null),
  ]);
  const away = root && path.relative(root, real);
  return !!away && !away.startsWith("..") && !path.isAbsolute(away);
}

const noHost: ProjectHomeOf = () =>
  Promise.reject(Error("readDocument: no host is bound to resolve the document's project home."));

export async function readDocument(
  raw: ReadDocumentInput,
  projectHomeOf: ProjectHomeOf = noHost,
): Promise<ReadDocumentResult> {
  const input = inputSchema.parse(raw);
  const file = path.resolve(input.path);
  const stats = await fs.stat(file).catch(() => undefined);
  if (!stats?.isFile()) throw new Error(`readDocument: not a file: ${file}`);

  const extension = path.extname(file).toLowerCase();
  if (officeExtensions.includes(extension)) {
    const full = readOfficeText(extension, await fs.readFile(file));
    const cut =
      full.length > MAX_TEXT_CHARS
        ? ` Text was cut at ${MAX_TEXT_CHARS} of ${full.length} characters.`
        : "";
    return {
      text: `${file}: ${extension.slice(1)} read from its XML.${cut}

${full.slice(0, MAX_TEXT_CHARS)}`,
    };
  }

  const makeParser = async () => {
    const { LiteParse } = await loadLiteParse();
    return new LiteParse({
      outputFormat: "text",
      ocrEnabled: false,
      quiet: true,
      targetPages: input.pages,
      dpi: input.crop ? 200 : 150,
      ...(input.crop ? { cropBox: input.crop } : {}),
    });
  };

  const bytes = await fs.readFile(file);
  const hosted = input.parser === "llamaparse";
  if (hosted && input.crop)
    throw new Error("readDocument: crop is not available with parser: llamaparse.");
  const home = input.documentKey ? await projectHomeOf(input.documentKey) : null;
  const store = parseStore(home && (await inside(file, path.dirname(home))) ? home : null);
  const key = derivedKey(
    bytes,
    hosted
      ? llamaParser(input.pages)
      : `${LITE_PARSER}/${input.pages}/${input.crop ? JSON.stringify(input.crop) : ""}`,
  );
  let kept: ParsedPages | null = readDerivedJson(store, key, parsedPagesSchema);
  if (!kept) {
    if (hosted) {
      const { value, payer } = requireLlamaCloudKey();
      const result = await parseWithLlamaCloud({
        apiKey: reveal(value),
        recordAttempt: noteLlamaSend(runtimeMachine(), payer),
        file: new File([new Uint8Array(bytes)], path.basename(file)),
        targetPages: input.pages,
        expand: ["markdown"],
      });
      kept = {
        totalPages: null,
        pages: (result.markdown?.pages ?? []).map((page) => ({
          pageNum: page.page_number,
          text: "markdown" in page ? page.markdown : "",
        })),
      };
    } else {
      const parsed = await (await makeParser()).parse(file).catch((error: unknown) => {
        throw new Error(`readDocument: ${error instanceof Error ? error.message : String(error)}`);
      });
      kept = {
        totalPages: parsed.totalPages,
        pages: parsed.pages.map((page) => ({ pageNum: page.pageNum, text: page.text })),
      };
    }
    store.write(key, JSON.stringify(kept));
  }
  const pageTexts = kept.pages;
  const counted = hosted
    ? `parsed by LlamaParse (${LLAMA_TIER}, markdown), sent to LlamaCloud, read`
    : `${kept.totalPages} page(s) in the document, read`;

  const warnings: NonNullable<ReadDocumentResult["warnings"]> = [];
  if (input.parser === "liteparse") {
    for (const page of pageTexts) {
      if (page.text.trim()) continue;
      warnings.push({ code: "no-text-layer", page: page.pageNum });
      page.text =
        "No text layer was extracted from this page or selected crop. Local OCR is disabled to prevent network downloads. Use look to view it, or parser: llamaparse to send it to the hosted reader.";
    }
  }
  const pages = pageTexts.map((page) => page.pageNum);
  let text = pageTexts.map((page) => `--- page ${page.pageNum} ---\n${page.text}`).join("\n\n");
  let truncated = "";
  if (text.length > MAX_TEXT_CHARS) {
    text = text.slice(0, MAX_TEXT_CHARS);
    const lastSeen = [...text.matchAll(/^--- page (\d+) ---$/gm)].at(-1)?.[1];
    const lost = pages.filter((p) => p >= Number(lastSeen ?? 0));
    truncated = ` Text was cut at ${MAX_TEXT_CHARS} characters: pages ${lost.join(", ")} were not fully returned, so nothing on them was searched; read them one page at a time or with a crop.`;
  }
  const header = `${file}: ${counted} ${pages.join(", ") || "none"}${input.crop ? ` cropped ${JSON.stringify(input.crop)}` : ""}.${truncated}`;

  return { text: header + "\n\n" + text, ...(warnings.length ? { warnings } : {}) };
}
