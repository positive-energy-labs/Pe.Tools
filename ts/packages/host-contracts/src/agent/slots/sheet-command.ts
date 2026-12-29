import { z } from "zod";
import type { RevitDetailParameterValues } from "../../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema } from "../../native-schemas.ts";
import { putBackInput } from "../../put-back-input.ts";
import { PARAMETER_VALUES_ROUTE, parameterValuesDocSchema } from "../design-alternatives.ts";
import { workHandleForRoute } from "../command.ts";
import type { Command } from "../command.ts";
import type { ProductCommand } from "../product.ts";
import { ANY_ROUTE, workWriteCommands, writePreviewSchema } from "../write-intent.ts";
import { SHEET_COMMANDS } from "./sheet.ts";

const selection = {
  choice: "request",
  input: z.strictObject({
    settings: z
      .strictObject({
        work: workHandleForRoute("settings"),
        fields: z.array(z.string().startsWith("/")).min(1),
      })
      .optional()
      .describe(
        "Also write these staged settings JSON pointers after Revit confirms the parameters.",
      ),
    targets: z
      .array(z.string().min(1))
      .readonly()
      .optional()
      .describe(
        "Required for parameter writes. Supply each canonical target key once. An empty list writes nothing.",
      ),
  }),
} as const;
const sheetActions = {
  [SHEET_COMMANDS.plan]: {
    native: ["revit.detail.parameter-values"],
    title: "Preview staged parameter writes",
    finds: ["preview", "what would change", "plan the write", "check before writing", "dry run"],
    says: "Plan the staged sheet writes without changing Revit. Pass the route's Work handle { key, revision } as work and any related Work handles as readWorks. The plan reports each write's outcome. Parameter bindings target each row's element by UniqueId and read its current parameter value.",
    needs: "project-document",
    effect: "query",
    ...selection,
    dirties: [],
  },
  [SHEET_COMMANDS.apply]: {
    native: ["revit.detail.parameter-values", "revit.apply.parameter-values"],
    title: "Write staged parameter values to Revit",
    finds: [
      "write values",
      "apply",
      "push to revit",
      "update the model",
      "set parameters",
      "write the cfm",
      "commit the values",
      "fill in",
      "fill in the equipment schedule",
      "from the cut sheet",
      "match the schedule",
      "update the airflow",
      "fix what is off",
      "bump",
      "change the supply",
    ],
    says: "Write the planned sheet values to Revit in one transaction. Apply refuses if a value changed since the plan.",
    needs: "project-document",
    effect: "command",
    ...selection,
    dirties: ["snapshot"],
  },
} as const satisfies Record<string, Command>;
const writes = workWriteCommands(
  ANY_ROUTE,
  SHEET_COMMANDS.apply,
  sheetActions[SHEET_COMMANDS.apply],
  {
    derive: (doc) => ({ doc }),
    preview: { key: SHEET_COMMANDS.plan, definition: sheetActions[SHEET_COMMANDS.plan] },
  },
);

const putBack = {
  native: ["revit.detail.parameter-values", "revit.apply.parameter-values"],
  effect: "command",
  title: "Put back parameter values Pe wrote",
  finds: [
    "undo",
    "put back",
    "put them back",
    "revert",
    "restore",
    "take back",
    "change it back",
    "go back",
    "undo what you did",
    "old values",
    "roll back",
  ],
  says: "Restore the planned parameter values only if Revit still holds what Pe wrote.",
  dirties: ["snapshot"],
  needs: "project-document",
  input: putBackInput,
} as const;

export const sheetCommands = {
  "sheet.written": {
    native: [],
    catalogEffect: "Read",
    effect: "query",
    title: "List parameter values Pe wrote",
    finds: [
      "what did you change",
      "what did pe write",
      "written values",
      "history of writes",
      "can it be undone",
      "what was it before",
      "what have you changed",
      "since last week",
      "is it still there",
    ],
    says: "Read the latest parameters written here. To restore, stage putBack.edit.value in parameter-values Work with values [{ receipt, uniqueId, parameterId }] from the written rows, then run sheet.plan-put-back and sheet.put-back.",
    needs: "project-document",
    input: z.strictObject({}),
    dirties: [],
  } as const,
  ...workWriteCommands(PARAMETER_VALUES_ROUTE, "sheet.put-back", putBack, {
    derive: (doc) => {
      const choice = parameterValuesDocSchema.parse(doc).putBack?.edit?.value;
      if (!choice) throw Error("Stage putBack.edit from sheet.written first.");
      return choice;
    },
    preview: {
      key: "sheet.plan-put-back",
      definition: {
        ...putBack,
        native: ["revit.detail.parameter-values"],
        effect: "query",
        dirties: [],
        title: "Preview putting written values back",
        finds: ["preview restore", "check the undo", "what would go back"],
        says: "Check the selected receipt values against the open model and preview the restore.",
      },
    },
  }),
  ...writes,
  [SHEET_COMMANDS.plan]: {
    ...writes[SHEET_COMMANDS.plan],
    result: writePreviewSchema.extend({
      types: z
        .array(
          nativeResponseDefinitionSchema<RevitDetailParameterValues.Res.ParameterTypeReach>(
            "revit.detail.parameter-values",
            "ParameterTypeReach",
          ),
        )
        .nullish(),
    }),
  },
};

declare module "../handle.ts" {
  interface ProductCommands extends Readonly<typeof sheetCommands> {}
}

export const sheetWritesFor = (
  writes: ProductCommand["writes"] | undefined,
): Readonly<Record<string, ProductCommand["writes"]>> =>
  writes === undefined ? {} : { [SHEET_COMMANDS.plan]: {}, [SHEET_COMMANDS.apply]: writes };
