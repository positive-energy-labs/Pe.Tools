import { installedNodeApp } from "@pe/host-contracts/node/service-identity";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function renderPdfPage(opts: { path: string; page?: number; dpi?: number }) {
  const { path, page = 1, dpi = 150 } = opts;
  const app = installedNodeApp();
  const { LiteParse }: typeof import("@llamaindex/liteparse") = app
    ? await import(pathToFileURL(join(app.nativeDirectory, "liteparse.mjs")).href)
    : await import("@llamaindex/liteparse");
  const parser = new LiteParse({
    outputFormat: "json",
    ocrEnabled: false,
    quiet: true,
    dpi,
    targetPages: String(page),
    extractAnnotations: true,
    extractVectorGraphics: true,
    extractScreenshots: true,
  });
  const parsed = await parser.parse(path);
  const pageData = parsed.pages.find((p) => p.pageNum === page) ?? parsed.pages[0];
  if (!pageData) throw new Error(`PDF page ${page} out of range (total ${parsed.totalPages}).`);
  const shot =
    parsed.screenshots?.find((s) => s.pageNum === page) ??
    parsed.screenshots?.[0] ??
    (await parser.screenshot(path, [page]))[0];
  if (!shot) throw new Error(`LiteParse PDFium did not render page ${page} of ${path}.`);
  return {
    png: shot.imageBuffer,
    width: shot.width,
    height: shot.height,
    page,
    annotations: {
      items: (pageData.annotations ?? []).map((a) => ({
        subtype: a.subtype,
        ...(a.rect && { rect: { ...a.rect } }),
        ...(a.title && { author: a.title }),
        ...(a.contents && { contents: a.contents }),
        page,
      })),
      vectorLines: pageData.vectorGraphics?.lines?.length ?? 0,
      vectorShapes: pageData.vectorGraphics?.shapes?.length ?? 0,
    },
  };
}
