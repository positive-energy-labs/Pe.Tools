import { createTool } from "./tool.ts";

import { z } from "zod";

const ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

const diagramShapes = ["box", "round", "stadium", "circle", "diamond", "cylinder"] as const;
const diagramEdgeStyles = ["solid", "dashed", "thick"] as const;

const idSchema = z
  .string()
  .regex(ID, "must start with a letter and use only letters, digits, _ or -, up to 40 characters");

const diagramSpecSchema = z
  .object({
    title: z
      .string()
      .max(80)
      .optional()
      .describe("A short caption shown above the diagram, e.g. 'AHU-1 supply air'."),
    direction: z
      .enum(["TD", "LR", "BT", "RL"])
      .default("TD")
      .describe("Layout direction: TD top-down (default), LR left-right, BT, RL."),
    nodes: z
      .array(
        z.object({
          id: idSchema.describe(
            "Stable id that edges and groups refer to, e.g. 'AHU1' or 'vav-3'. Not shown.",
          ),
          label: z
            .string()
            .min(1)
            .max(80)
            .describe("Text shown in the node. Any characters; a newline starts a second line."),
          shape: z
            .enum(diagramShapes)
            .default("box")
            .describe(
              "box (default), round, stadium (terminal/start-end), circle, diamond (decision), cylinder (store).",
            ),
        }),
      )
      .min(1)
      .max(200)
      .describe("Every element of the diagram, 1 to 200."),
    edges: z
      .array(
        z.object({
          from: z.string().describe("Id of the node the edge leaves."),
          to: z.string().describe("Id of the node the edge enters."),
          label: z
            .string()
            .max(60)
            .optional()
            .describe("Text on the edge, e.g. an airflow like '1200 cfm'."),
          style: z
            .enum(diagramEdgeStyles)
            .default("solid")
            .describe("solid (default), dashed (secondary or planned), thick (main path)."),
        }),
      )
      .max(400)
      .describe("Directed connections between nodes, 0 to 400."),
    groups: z
      .array(
        z.object({
          id: idSchema.describe("Group id; must not equal any node id."),
          label: z.string().min(1).max(80).describe("Text shown on the group's box."),
          nodes: z.array(z.string()).describe("Ids of the nodes inside this group."),
        }),
      )
      .optional()
      .describe("Boxes around related nodes, e.g. one per main. A node belongs to at most one."),
  })
  .superRefine((spec, ctx) => {
    const nodeAt = new Map<string, number>();
    spec.nodes.forEach((node, index) => {
      if (nodeAt.has(node.id))
        ctx.addIssue({
          code: "custom",
          path: ["nodes", index, "id"],
          message: `duplicate id "${node.id}"`,
        });
      else nodeAt.set(node.id, index);
    });
    const need = (id: string, path: (string | number)[]) => {
      if (!nodeAt.has(id)) ctx.addIssue({ code: "custom", path, message: `no node "${id}"` });
    };
    spec.edges.forEach((edge, index) => {
      need(edge.from, ["edges", index, "from"]);
      need(edge.to, ["edges", index, "to"]);
    });
    const groupIds = new Set<string>();
    const memberOf = new Map<string, string>();
    (spec.groups ?? []).forEach((group, index) => {
      if (groupIds.has(group.id))
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "id"],
          message: `duplicate group id "${group.id}"`,
        });
      groupIds.add(group.id);
      if (nodeAt.has(group.id))
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "id"],
          message: `"${group.id}" is already a node id`,
        });
      group.nodes.forEach((member, at) => {
        const path = ["groups", index, "nodes", at];
        need(member, path);
        const owner = memberOf.get(member);
        if (owner !== undefined)
          ctx.addIssue({
            code: "custom",
            path,
            message: `node "${member}" is already in group "${owner}"`,
          });
        else memberOf.set(member, group.id);
      });
    });
  });

export const diagram = createTool({
  id: "diagram",
  description:
    "DRAW a diagram for the user in the chat: a duct or pipe system, a flow of steps, a hierarchy, a dependency graph. Give nodes (id, label, optional shape), directed edges between node ids (optional label such as an airflow, optional style), and optional groups that box related nodes. The chat draws it under this call. An invalid spec fails with every problem listed by path; fix them all and call again. Returns only counts, never an image.",
  inputSchema: diagramSpecSchema,
  execute: async (spec) => ({
    ok: true as const,
    nodes: spec.nodes.length,
    edges: spec.edges.length,
    groups: spec.groups?.length ?? 0,
  }),
});
