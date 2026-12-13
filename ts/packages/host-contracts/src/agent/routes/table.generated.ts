// Field schemas projected from web route modules. Route registration lives in route-manifest.ts.
import { z } from "zod";
import { listSearchCodec } from "../list-search.ts";
import { sceneViewSchema } from "../scene-view.ts";
import type { Immutable } from "../route-types.ts";
import { subjectSchema, focusSelectionSchema } from "../route-types.ts";
import { codecOf, textCodec } from "../route-field.ts";
const field = <S extends z.ZodType>(schema: S) => ({ schema, agent: "set" as const, codec: codecOf(schema) });
const personField = <S extends z.ZodType>(schema: S) => ({ schema, codec: codecOf(schema) });
export const chatAddress = { fields: {
"threadSearch": { ...personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":{"v":1,"keywords":"","pills":[{"field":"scope","op":"=","value":"all"}]},"description":"JSON {v:1,keywords:string,pills:[{field,op:'=',value}]}. Literal keywords and equality pills. Fields: target, provider, state, unread, scope. Scope values: attention, all, archived.","type":"object","properties":{"v":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"keywords":{"type":"string","maxLength":4000},"pills":{"maxItems":32,"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{"type":"string"}},"required":["field","op","value"]}}},"required":["v","keywords","pills"]}) as z.ZodType<Immutable<{"v": number; "keywords": string; "pills": Array<{"field": string; "op": string; "value": string}>}>>).default({"v":1,"keywords":"","pills":[{"field":"scope","op":"=","value":"all"}]})), codec: listSearchCodec },
"threadSort": { ...personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"","type":"string","enum":["","recent","title"]}) as z.ZodType<Immutable<"" | "recent" | "title">>).default("")), codec: textCodec },
"turn": personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"integer","exclusiveMinimum":0,"maximum":9007199254740991}) as z.ZodType<Immutable<number>>).optional()),
"prompt": { ...personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","maxLength":200}) as z.ZodType<Immutable<string>>).default("")), share: false as const, codec: textCodec },
selected: {...personField(focusSelectionSchema),agent:undefined,document:true as const}
}, module: "chat" };
export const designSystemAddress = { fields: {

selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Use the route fields as declared." }, module: "design-system" };
export const ductLossAddress = { fields: {
"shape": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["round","rect"]}) as z.ZodType<Immutable<"round" | "rect">>).default("round")),
"a": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"number"}) as z.ZodType<Immutable<number>>).default(12)),
"b": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"number"}) as z.ZodType<Immutable<number>>).default(8)),
"cfm": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"number"}) as z.ZodType<Immutable<number>>).default(1000)),
"length": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"number"}) as z.ZodType<Immutable<number>>).default(100)),
"roughness": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"number"}) as z.ZodType<Immutable<number>>).default(0.0003)),
"density": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"number"}) as z.ZodType<Immutable<number>>).default(0.075)),
"face": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["commercial","residential"]}) as z.ZodType<Immutable<"commercial" | "residential">>).default("commercial")),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Use the route fields as declared." }, module: "../../../products/ducts/web/routes/duct-loss" };
export const ductSystemsAddress = { fields: {
"contextRadiusFt": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":10,"type":"number","minimum":0,"maximum":64}) as z.ZodType<Immutable<number>>).default(10)),
"sceneView": field(sceneViewSchema.default({"preset":"all","section":null})),
"viewport": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":null,"anyOf":[{"oneOf":[{"type":"object","properties":{"kind":{"type":"string","const":"scroll"},"top":{"type":"number"},"left":{"type":"number"}},"required":["kind","top","left"]},{"type":"object","properties":{"kind":{"type":"string","const":"plane"},"scale":{"type":"number"},"tx":{"type":"number"},"ty":{"type":"number"}},"required":["kind","scale","tx","ty"]},{"type":"object","properties":{"kind":{"type":"string","const":"orbit"},"projection":{"type":"string","enum":["perspective","parallel"]},"yaw":{"type":"number"},"elev":{"type":"number"},"zoom":{"type":"number"},"pivot":{"type":"array","prefixItems":[{"type":"number"},{"type":"number"},{"type":"number"}]}},"required":["kind","yaw","elev","zoom","pivot"]}]},{"type":"null"}]}) as z.ZodType<Immutable<{"kind": "scroll"; "top": number; "left": number} | {"kind": "plane"; "scale": number; "tx": number; "ty": number} | {"kind": "orbit"; "projection"?: "perspective" | "parallel"; "yaw": number; "elev": number; "zoom": number; "pivot": [number, number, number]} | null>>).default(null)),
"context": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"glass","type":"string","enum":["off","lines","glass"]}) as z.ZodType<Immutable<"off" | "lines" | "glass">>).default("glass")),
"layers": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"default","anyOf":[{"maxItems":64,"type":"array","items":{"type":"string","minLength":1,"maxLength":200}},{"type":"string","const":"default"}]}) as z.ZodType<Immutable<Array<string> | "default">>).default("default")),
"encoding": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"","type":"string","maxLength":200}) as z.ZodType<Immutable<string>>).default("")),
"picture": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"model","type":"string","minLength":1,"maxLength":200}) as z.ZodType<Immutable<string>>).default("model")),
"fan": { ...field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","anyOf":[{"type":"object","properties":{"uniqueId":{"type":"string","minLength":1},"portIndex":{"type":"integer","minimum":0,"maximum":9007199254740991}},"required":["uniqueId","portIndex"]},{"type":"null"}]}) as z.ZodType<Immutable<{"uniqueId": string; "portIndex": number} | null>>).default(null)), document: true as const },
"system": { ...field(subjectSchema(512).default({"kind":"ids","ids":[]})), document: true as const },
"stage": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["network"]}) as z.ZodType<Immutable<"network">>).default("network")),
"systemSearch": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"v":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"keywords":{"type":"string","maxLength":4000},"pills":{"maxItems":32,"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{"type":"string"}},"required":["field","op","value"]}}},"required":["v","keywords","pills"]}) as z.ZodType<Immutable<{"v": number; "keywords": string; "pills": Array<{"field": string; "op": string; "value": string}>}>>).default({"v":1,"keywords":"","pills":[]})),
"systemSort": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["","name","loss"]}) as z.ZodType<Immutable<"" | "name" | "loss">>).default("")),
"treeSearch": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"v":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"keywords":{"type":"string","maxLength":4000},"pills":{"maxItems":32,"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{"type":"string"}},"required":["field","op","value"]}}},"required":["v","keywords","pills"]}) as z.ZodType<Immutable<{"v": number; "keywords": string; "pills": Array<{"field": string; "op": string; "value": string}>}>>).default({"v":1,"keywords":"","pills":[]})),
"treeSort": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["","name"]}) as z.ZodType<Immutable<"" | "name">>).default("")),
"rulingSearch": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"v":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"keywords":{"type":"string","maxLength":4000},"pills":{"maxItems":32,"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{"type":"string"}},"required":["field","op","value"]}}},"required":["v","keywords","pills"]}) as z.ZodType<Immutable<{"v": number; "keywords": string; "pills": Array<{"field": string; "op": string; "value": string}>}>>).default({"v":1,"keywords":"","pills":[]})),
"rulingSort": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["","name","status"]}) as z.ZodType<Immutable<"" | "name" | "status">>).default("")),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Choose system through system, using the module's local identities." }, module: "../../../products/duct-systems/web" };
export const familiesAddress = { fields: {
"readId": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
"focus": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Use the route fields as declared." }, module: "families" };
export const fansAddress = { fields: {
"contextRadiusFt": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":10,"type":"number","minimum":0,"maximum":64}) as z.ZodType<Immutable<number>>).default(10)),
"sceneView": field(sceneViewSchema.default({"preset":"all","section":null})),
"viewport": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":null,"anyOf":[{"oneOf":[{"type":"object","properties":{"kind":{"type":"string","const":"scroll"},"top":{"type":"number"},"left":{"type":"number"}},"required":["kind","top","left"]},{"type":"object","properties":{"kind":{"type":"string","const":"plane"},"scale":{"type":"number"},"tx":{"type":"number"},"ty":{"type":"number"}},"required":["kind","scale","tx","ty"]},{"type":"object","properties":{"kind":{"type":"string","const":"orbit"},"projection":{"type":"string","enum":["perspective","parallel"]},"yaw":{"type":"number"},"elev":{"type":"number"},"zoom":{"type":"number"},"pivot":{"type":"array","prefixItems":[{"type":"number"},{"type":"number"},{"type":"number"}]}},"required":["kind","yaw","elev","zoom","pivot"]}]},{"type":"null"}]}) as z.ZodType<Immutable<{"kind": "scroll"; "top": number; "left": number} | {"kind": "plane"; "scale": number; "tx": number; "ty": number} | {"kind": "orbit"; "projection"?: "perspective" | "parallel"; "yaw": number; "elev": number; "zoom": number; "pivot": [number, number, number]} | null>>).default(null)),
"context": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"glass","type":"string","enum":["off","lines","glass"]}) as z.ZodType<Immutable<"off" | "lines" | "glass">>).default("glass")),
"layers": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"default","anyOf":[{"maxItems":64,"type":"array","items":{"type":"string","minLength":1,"maxLength":200}},{"type":"string","const":"default"}]}) as z.ZodType<Immutable<Array<string> | "default">>).default("default")),
"encoding": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"","type":"string","maxLength":200}) as z.ZodType<Immutable<string>>).default("")),
"picture": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"model","type":"string","minLength":1,"maxLength":200}) as z.ZodType<Immutable<string>>).default("model")),
"fan": { ...field(subjectSchema(9007199254740991).default({"kind":"ids","ids":[]})), document: true as const },
"stage": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["calc"]}) as z.ZodType<Immutable<"calc">>).default("calc")),
"inputSearch": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"v":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"keywords":{"type":"string","maxLength":4000},"pills":{"maxItems":32,"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{"type":"string"}},"required":["field","op","value"]}}},"required":["v","keywords","pills"]}) as z.ZodType<Immutable<{"v": number; "keywords": string; "pills": Array<{"field": string; "op": string; "value": string}>}>>).default({"keywords":"","pills":[],"v":1})),
"inputSort": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["","name"]}) as z.ZodType<Immutable<"" | "name">>).default("")),
"rosterSearch": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"v":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"keywords":{"type":"string","maxLength":4000},"pills":{"maxItems":32,"type":"array","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{"type":"string"}},"required":["field","op","value"]}}},"required":["v","keywords","pills"]}) as z.ZodType<Immutable<{"v": number; "keywords": string; "pills": Array<{"field": string; "op": string; "value": string}>}>>).default({"keywords":"","pills":[],"v":1})),
"rosterSort": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["","name"]}) as z.ZodType<Immutable<"" | "name">>).default("")),
"calcPath": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Choose fan through fan, using the module's local identities." }, module: "../../../products/fans/web" };
export const homeAddress = { fields: {

selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Use the route fields as declared." }, module: "home" };
export const machineControlsAddress = { fields: {
"draft": personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"doc":{"anyOf":[{"type":"string"},{"type":"null"}]},"target":{"anyOf":[{"type":"string"},{"type":"null"}]},"year":{"anyOf":[{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},{"type":"null"}]},"owner":{"type":"string","enum":["you","pea"]},"addins":{"type":"string","enum":["on","off"]},"detach":{"type":"boolean"},"links":{"type":"string","enum":["refuse","allow"]}},"required":["doc","target","year","owner","addins","detach","links"]}) as z.ZodType<Immutable<{"doc": string | null; "target": string | null; "year": number | null; "owner": "you" | "pea"; "addins": "on" | "off"; "detach": boolean; "links": "refuse" | "allow"}>>).default({"doc":null,"target":null,"year":null,"owner":"you","addins":"on","detach":false,"links":"refuse"})),
"table": personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"query":{"type":"string"},"sorts":{"type":"array","items":{"type":"object","properties":{"key":{"type":"string"},"dir":{"type":"string","enum":["asc","desc"]}},"required":["key","dir"]}},"hiddenColumns":{"type":"array","items":{"type":"string"}}},"required":["query","sorts"]}) as z.ZodType<Immutable<{"query": string; "sorts": Array<{"key": string; "dir": "asc" | "desc"}>; "hiddenColumns"?: Array<string>}>>).default({"query":"","sorts":[]})),
selected: {...personField(focusSelectionSchema),agent:undefined,document:true as const}
}, module: "machine/routes/controls" };
export const opsAddress = { fields: {
"actionId": personField((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
"op": personField(subjectSchema(1).default({"kind":"ids","ids":[]})),
selected: {...personField(focusSelectionSchema),agent:undefined,document:true as const}
}, module: "ops" };
export const pageAddress = { fields: {
"query": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"}}) as z.ZodType<Immutable<{} & Record<string, string>>>).default({})),
"fragment": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
"page": field(subjectSchema(1).default({"kind":"ids","ids":[]})),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Choose Page through page, using the module's local identities." }, module: "page" };
export const podsAddress = { fields: {
"runs": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["member","pod"]}) as z.ZodType<Immutable<"member" | "pod">>).default("member")),
"view": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["all","schedules","schedule-capture","families"]}) as z.ZodType<Immutable<"all" | "schedules" | "schedule-capture" | "families">>).default("all")),
"member": field(subjectSchema(1).default({"kind":"ids","ids":[]})),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Choose member through member, using the module's local identities." }, module: "pods" };
export const roomsAddress = { fields: {
"contextRadiusFt": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":10,"type":"number","minimum":0,"maximum":64}) as z.ZodType<Immutable<number>>).default(10)),
"sceneView": field(sceneViewSchema.default({"preset":"all","section":null})),
"viewport": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":null,"anyOf":[{"oneOf":[{"type":"object","properties":{"kind":{"type":"string","const":"scroll"},"top":{"type":"number"},"left":{"type":"number"}},"required":["kind","top","left"]},{"type":"object","properties":{"kind":{"type":"string","const":"plane"},"scale":{"type":"number"},"tx":{"type":"number"},"ty":{"type":"number"}},"required":["kind","scale","tx","ty"]},{"type":"object","properties":{"kind":{"type":"string","const":"orbit"},"projection":{"type":"string","enum":["perspective","parallel"]},"yaw":{"type":"number"},"elev":{"type":"number"},"zoom":{"type":"number"},"pivot":{"type":"array","prefixItems":[{"type":"number"},{"type":"number"},{"type":"number"}]}},"required":["kind","yaw","elev","zoom","pivot"]}]},{"type":"null"}]}) as z.ZodType<Immutable<{"kind": "scroll"; "top": number; "left": number} | {"kind": "plane"; "scale": number; "tx": number; "ty": number} | {"kind": "orbit"; "projection"?: "perspective" | "parallel"; "yaw": number; "elev": number; "zoom": number; "pivot": [number, number, number]} | null>>).default(null)),
"context": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"glass","type":"string","enum":["off","lines","glass"]}) as z.ZodType<Immutable<"off" | "lines" | "glass">>).default("glass")),
"layers": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"default","anyOf":[{"maxItems":64,"type":"array","items":{"type":"string","minLength":1,"maxLength":200}},{"type":"string","const":"default"}]}) as z.ZodType<Immutable<Array<string> | "default">>).default("default")),
"encoding": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"","type":"string","maxLength":200}) as z.ZodType<Immutable<string>>).default("")),
"picture": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","default":"model","type":"string","minLength":1,"maxLength":200}) as z.ZodType<Immutable<string>>).default("model")),
"view": { ...field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")), document: true as const },
"room": { ...field(subjectSchema(9007199254740991).default({"kind":"ids","ids":[]})), document: true as const },
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Choose room through room, using the module's local identities." }, module: "../../../products/rooms/web/routes/rooms" };
export const settingsAddress = { fields: {
"lane": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).optional()),
"section": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","enum":["none","revit","update","share","pea","host","notices","appearance"]}) as z.ZodType<Immutable<"none" | "revit" | "update" | "share" | "pea" | "host" | "notices" | "appearance">>).optional()),
"session": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Use the route fields as declared." }, module: "settings" };
export const takeoffsAddress = { fields: {
"views": { ...field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"array","items":{"type":"string"}}) as z.ZodType<Immutable<Array<string>>>).default([])), document: true as const },
"capture": field((z.fromJSONSchema({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}) as z.ZodType<Immutable<string>>).default("")),
selected: {...field(focusSelectionSchema),agent:undefined,document:true as const}
}, agent: { policy: "Use the route fields as declared." }, module: "../../../products/rooms/web/routes/takeoffs" };
export const versionsAddress = { fields: {

selected: {...personField(focusSelectionSchema),agent:undefined,document:true as const}
}, module: "versions" };
