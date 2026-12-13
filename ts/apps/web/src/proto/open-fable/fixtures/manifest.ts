/**
 * The manifest fixture for variant D: four staged opens a BIM lead might queue before an audit,
 * one of them Pea's. Each exercises a different flag: a cloud keep|discard with no default, an
 * upgrade into a newer Revit, Pea's background copy, and a headless detached open with links missing.
 */
import type { By, OpenAsk } from "../model.ts";

export interface Line {
  readonly id: string;
  readonly ask: OpenAsk;
  readonly by: By;
  readonly done?: string;
}

export const MANIFEST: readonly Line[] = [
  { id: "m1", by: "you", ask: { source: "harbor-mep", into: { kind: "auto" } } },
  { id: "m2", by: "you", ask: { source: "northgate-hvac", into: { kind: "start", year: 2026 } } },
  { id: "m3", by: "pea", ask: { source: "eastfield-mech", into: { kind: "auto" } } },
  {
    id: "m4",
    by: "you",
    ask: {
      source: "riverside-plumb",
      into: { kind: "start", year: 2026 },
      posture: "background",
      detach: true,
    },
  },
];

/** The proposed `open.run` request as JSON Schema, the shape C# would own and generate. */
export const REQUEST_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["source", "into"],
  properties: {
    source: {
      type: "string",
      description: "A local path or an exact cld:// identity. Never a bare title.",
    },
    template: { type: "boolean", description: "source is a .rte or .rft: a new unsaved document." },
    into: {
      description: "A running session, or a new Revit.",
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["session"],
          properties: {
            session: {
              type: "object",
              additionalProperties: false,
              properties: { id: { type: "string" }, pid: { type: "integer" } },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["start"],
          properties: {
            start: {
              type: "object",
              additionalProperties: false,
              required: ["year"],
              properties: {
                year: { enum: [2024, 2025, 2026] },
                posture: { enum: ["foreground", "background"] },
                addins: { enum: ["private", "all"] },
              },
            },
          },
        },
        { type: "null" },
      ],
    },
    window: { enum: ["windowed", "headless"] },
    detach: { type: "boolean", description: "Open detached from central, worksets preserved." },
    upgrade: {
      type: "boolean",
      description: "Open an older file in a newer Revit; nothing is saved.",
    },
    unsynced: {
      enum: ["keep", "discard", null],
      description: "Cloud only. No default when this machine holds unsynced work.",
    },
    links: { enum: ["allow", "refuse"], description: "Missing linked files. Default refuse." },
    wait: {
      oneOf: [
        { const: false },
        {
          type: "object",
          additionalProperties: false,
          properties: { deadlineSeconds: { type: "integer", minimum: 1 } },
        },
      ],
    },
  },
});
