import type { Picture } from "@pe/agent-contracts/pea-session";
import baseCss from "@pe/kit/base.css?raw";
import { classicRevit } from "../revit/classic";
import revitSource from "../revit/revit.js?raw";
import revitCss from "../revit/revit.css?raw";

const drawingKit = `<style>${baseCss}\n${revitCss}</style><script>${classicRevit(revitSource)}</script>`;
const handleDrawingError = `<script>
addEventListener("error", () => {
  const line = document.createElement("p");
  line.role = "status";
  line.textContent = "This picture could not finish drawing.";
  if (document.body) document.body.prepend(line);
  else addEventListener("DOMContentLoaded", () => document.body.prepend(line), { once: true });
}, { once: true });
</script>`;
const policy = [
  "default-src 'none'",
  "connect-src 'none'",
  "frame-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const attribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

function pictureDocument(html: string, title: string) {
  const document = `<!doctype html><meta charset="utf-8">${handleDrawingError}${drawingKit}${html}`;
  // The parent document's frame-src governs the picture's own navigation. A policy
  // inside the picture alone would block subresources but still let it navigate itself.
  return `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta http-equiv="X-DNS-Prefetch-Control" content="off">
<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
<iframe title="${attribute(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${attribute(document)}"></iframe>`;
}

export function InlinePicture({ title, picture }: { title: string; picture: Picture }) {
  if (picture.status !== "ready")
    return (
      <p className="t-small text-ink-2" role="status">
        {picture.status === "too-large"
          ? "This picture is too large to show in chat."
          : "This picture could not be shown."}
      </p>
    );
  return (
    <iframe
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      className="block w-full border-0"
      height={picture.height}
      srcDoc={pictureDocument(picture.html, title)}
    />
  );
}
