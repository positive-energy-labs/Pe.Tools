import type { OptionSource } from "@pe/ui/editor";

/**
 * JSON Schema for portable Pe.Tools Schedule Specs (mirrors C#-generated schema conventions
 * with `x-options` completion domains consumed by `@pe/ui/editor`'s `JsonEditor`).
 */
export const SCHEDULE_SPEC_SCHEMA = JSON.stringify(
  {
    type: "object",
    additionalProperties: false,
    required: ["Name", "CategoryName", "Fields"],
    properties: {
      Name: {
        type: "string",
        minLength: 1,
        description: "Revit ViewSchedule name",
      },
      CategoryName: {
        type: "string",
        description: "Revit built-in category name",
        "x-options": { key: "category-names", mode: "Suggestion", allowsCustomValue: true },
      },
      ViewTemplateName: {
        type: "string",
        description: "Revit schedule ViewTemplate applied on create/reconcile",
        "x-options": { key: "view-templates", mode: "Suggestion", allowsCustomValue: true },
      },
      ColumnHeaderVerticalAlignment: {
        type: "string",
        enum: ["Top", "Center", "Bottom"],
        description: "Vertical alignment of column header text",
      },
      IsItemized: {
        type: "boolean",
        description: "Itemize every instance (true) or group by SortGroup keys (false)",
      },
      Fields: {
        type: "array",
        minItems: 1,
        description: "Ordered list of $include fragments and inline schedule fields",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            $include: {
              type: "string",
              description:
                "Reusable field fragment reference (e.g. @firm/schedules/_fields/Header)",
              "x-options": { key: "field-fragments", mode: "Suggestion", allowsCustomValue: true },
            },
            ParameterName: {
              type: "string",
              description: "Revit shared or built-in parameter name",
              "x-options": { key: "parameter-names", mode: "Suggestion", allowsCustomValue: true },
            },
            ColumnHeaderOverride: {
              type: "string",
              description: "Display header text shown in schedule",
            },
            HeaderGroup: {
              type: "string",
              description: "Adjacent fields with identical HeaderGroup render under one band",
              "x-options": { key: "header-groups", mode: "Suggestion", allowsCustomValue: true },
            },
            ColumnWidth: {
              type: "number",
              minimum: 0.02,
              maximum: 1.5,
              description: "Column width in sheet feet (e.g. 0.05 = 0.6 in)",
            },
            IsHidden: {
              type: "boolean",
              description:
                "Hide column in sheet view (commonly used for combined-param formatting)",
            },
            FormatOptions: {
              type: "object",
              additionalProperties: false,
              properties: {
                UnitTypeId: {
                  type: "string",
                  "x-options": { key: "unit-types", mode: "Suggestion", allowsCustomValue: true },
                },
                SymbolTypeId: { type: "string" },
                Accuracy: { type: "number", minimum: 0.0001 },
              },
            },
            CombinedParameters: {
              type: "array",
              items: {
                type: "object",
                required: ["ParameterName"],
                additionalProperties: false,
                properties: {
                  ParameterName: {
                    type: "string",
                    "x-options": {
                      key: "parameter-names",
                      mode: "Suggestion",
                      allowsCustomValue: true,
                    },
                  },
                  Separator: { type: "string" },
                },
              },
            },
          },
        },
      },
      SortGroup: {
        type: "array",
        description: "Revit ScheduleSortGroupField entries",
        items: {
          type: "object",
          required: ["FieldName"],
          additionalProperties: false,
          properties: {
            FieldName: {
              type: "string",
              "x-options": { key: "parameter-names", mode: "Suggestion", allowsCustomValue: true },
            },
            Ascending: { type: "boolean" },
          },
        },
      },
      Filters: {
        type: "array",
        description: "Revit ScheduleFilter rules",
        items: {
          type: "object",
          required: ["FieldName", "FilterType", "Value"],
          additionalProperties: false,
          properties: {
            FieldName: {
              type: "string",
              "x-options": { key: "parameter-names", mode: "Suggestion", allowsCustomValue: true },
            },
            FilterType: {
              type: "string",
              enum: ["Contains", "NotContains", "Equals", "NotEquals", "HasValue"],
            },
            Value: { type: "string" },
          },
        },
      },
    },
  },
  null,
  2,
);

const OPTIONS_BY_KEY: Readonly<Record<string, readonly string[]>> = {
  "category-names": [
    "Mechanical Equipment",
    "Air Terminals",
    "Duct Accessories",
    "Plumbing Fixtures",
    "Electrical Equipment",
    "Pipe Accessories",
  ],
  "view-templates": [
    "Schedule - PE Standard",
    "Schedule - PE Compact",
    "Schedule - Working Audit",
    "Schedule - Submittal Check",
  ],
  "field-fragments": [
    "@firm/schedules/_fields/Header",
    "@firm/schedules/_fields/Fan-Performance",
    "@firm/schedules/_fields/Electrical",
    "@firm/schedules/_fields/HP-Efficiency",
    "@firm/schedules/_fields/Physical-Characteristics",
  ],
  "header-groups": [
    "Fan Performance",
    "Performance",
    "Dimensions",
    "Electrical",
    "HP Efficiency",
    "Physical Characteristics",
  ],
  "unit-types": [
    "Cubic feet per minute",
    "Inches of water (60 °F)",
    "Inches",
    "Square feet",
    "Pounds mass",
    "Volts",
    "Amperes",
    "Horsepower",
    "Degrees Fahrenheit",
    "Gallons per minute",
    "Feet of head",
  ],
  "parameter-names": [
    "PE_G___TagInstance",
    "Count",
    "PE_G___Description",
    "PE_G___Manufacturer",
    "PE_G___Model",
    "PE_G___Location",
    "PE_G___Serves",
    "PE_G___NotesInstance",
    "PE_G___Building",
    "PE_G___RefrigerantType",
    "PE_M_Fan_AirFlowDesign",
    "PE_M_Fan_ExternalStaticPressure",
    "PE_M_Fan_Filter",
    "PE_M_Fan_MotorHP",
    "PE_M_Fan_SoundSones",
    "PE_E_Voltage",
    "PE_E_Phase",
    "PE_E_MCA",
    "PE_E_MOCP",
    "PE_M_Weight",
    "PE_M_Length",
    "PE_M_Width",
    "PE_M_Height",
    "PE_M_HP_HeatingCOP",
    "PE_M_HP_CoolingEER",
    "PE_M_HP_EnteringWaterTemp",
    "PE_M_Grd_AirFlow",
    "PE_M_Grd_ExternalStaticPressure",
    "PE_M_Grd_OpenLength",
    "PE_M_Grd_OpenWidth",
    "PE_M_Grd_DeviceLength",
    "PE_M_Grd_DeviceWidth",
    "PE_M_Grd_NeckLength",
    "PE_M_Grd_NeckWidth",
    "PE_M_Grd_MinFreeArea",
    "PE_M_Pump_FlowGPM",
    "PE_M_Pump_HeadFt",
    "PE_M_Vav_MaxCFM",
    "PE_M_Vav_MinCFM",
    "PE_M_Vav_ReheatMBH",
  ],
};

export const scheduleSpecOptions: OptionSource = (key) => OPTIONS_BY_KEY[key];
