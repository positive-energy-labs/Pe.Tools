import * as contracts from "./contract.ts";
import type { ContextOf } from "@pe/web-kernel/route";
import { read, localField, subjectSchema, hostRead } from "@pe/agent-contracts/route";
import { z } from "zod";
import { subjectCode } from "@pe/agent-contracts/subject-ref";
import { route } from "@pe/web-kernel/route";
import { draw } from "@pe/web-kernel/route/draw";

/**
 * A Page is a tool (ADR 0062). The Page is the subject (keyKind `name`, tuple `[slug]`); its document
 * is the Place's `target`, as for every tool, so two Places of one Page can work on two documents.
 */
export const fields = {
  page: localField(subjectSchema(1), { kind: "ids", ids: [] }, "subject", "push"),
};
/** The Page's own URL query and fragment, carried through to its frame. */
export const query = {
  query: localField(z.record(z.string(), z.string()), {}, "query"),
  fragment: localField(z.string(), "", "query"),
};
export const loaded = read(hostRead(contracts.roster));
export type PageContext = ContextOf<typeof fields & typeof query, typeof loaded>;
export const module = route({
  key: "page",
  name: "Page",
  needs: "host",
  optionalTarget: "document",
  focus: null,
  host: "./host.ts",
  directory: {
    label: "Page",
    exposure: "Main",
    group: "Start / open work",
    icon: "PanelsTopLeft",
    runtimeNeed: "Host; a document when the Page declares one",
    summary: "Open a Page on a document",
    aliases: ["pages", "page"],
    listed: false,
    satellites: [],
    surfaces: { web: "full", pwa: "full", tray: false },
  },
  fields,
  query,
  subject: {
    field: "page",
    noun: "Page",
    multiple: false,
    pane: "main",
    read: loaded,
    options: (data) =>
      (data?.pages ?? []).map((p) => ({
        id: subjectCode({ keyKind: "name", key: [p.slug] }),
        label: p.title || p.slug,
      })),
  },
  core: loaded,
  panes: {
    main: {
      title: "Page",
      purpose: "Show a Page on its document",
      body: "fill",
      draw: draw("fill", () => import("./mount"), "PageBody"),
    },
  },
});
