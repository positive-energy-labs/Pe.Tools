import { type CatalogAxes, type CatalogLink } from "./catalog.ts";
import { commandTable } from "./command-axes.ts";
import { effects } from "./command-handle.ts";
import { actionAdmissionSchema, actionControls } from "./semantic-actions.ts";

import { z } from "zod";
import type { RevitMatrixLoadedFamilies } from "../../generated/host-ops.generated.ts";
import { apertureSaveSchema, apertureStatusSchema } from "../aperture.ts";
import {
  shareCodeRequestSchema,
  shareCodeSchema,
  shareRevokeRequestSchema,
  shareRevokeSchema,
  shareStatusSchema,
  shareToggleSchema,
} from "../share.ts";
import { homesPatchSchema, homesStatusSchema } from "../homes-config.ts";
import { hostDescriptorSchema } from "../host-descriptor.ts";
import { nativeResponseDefinitionSchema } from "../native-schemas.ts";
import {
  definePeRouteApi,
  pageCaptureRequestSchema,
  pageCaptureResultSchema,
  pagePublicationResultSchema,
  pagePublicationSchema,
  pageSeenSchema,
  route,
  threadPresenceSchema,
  type PeApi,
} from "../pe-api.ts";
import { readingPublicationSchema } from "./reads/pods.ts";
import {
  actionReceiptSchema,
  actionStatusSchema,
  type ActionReceipt,
  type ActionStatus,
} from "./action-receipts.ts";
import { buildReceiptSchema } from "../build-receipt.ts";
import { blobRefSchema, blobUploadSchema } from "./blob-ref.ts";
import {
  capabilityActOutcomeSchema,
  capabilityActRequestSchema,
  type CapabilityActOutcome,
} from "./capability-act.ts";
import {
  capabilityCatalogSchema,
  capabilityFindQuerySchema,
  capabilitySearchSchema,
  type CapabilityCatalog,
  type CapabilitySearch,
} from "./capability.ts";
import { captureListSchema } from "./capture.ts";
import {
  adoptedSchema,
  alternativeAdoptRequestSchema,
  alternativeForkRequestSchema,
  alternativeListSchema,
  alternativeViewSchema,
  alternativeWorkRequestSchema,
  targetsResolveRequestSchema,
  targetsResolveResultSchema,
} from "./design-alternatives.ts";
import { citationPlaceSchema, CITATIONS_PATH } from "./decision.ts";
import { familiesObservationSchema, familiesObservationSummarySchema } from "./families.ts";
import { parsedDocViewSchema } from "./grounded-doc.ts";
import { placesReadingSchema } from "./places.ts";
import { pluginStatusSchema } from "./plugin.ts";
import { receiptBodySchema } from "./receipts.ts";
import { cellEditRequestSchema } from "./cell-edit.ts";
import { workWriteSchema } from "./route-state.ts";
import { routeViewOpenSchema, routeViewSetSchema } from "./route-view.ts";
import { activityObserveSchema, activityObservedSchema } from "./shell-activity.ts";
import {
  automationsConfigureRequestSchema,
  automationsConfigureResultSchema,
  automationsListSchema,
  peaRunRequestSchema,
  peaRunResultSchema,
} from "./pod-automations.ts";
import { shellActResultSchema, shellActSchema } from "./shell-state.ts";
import { spacePinInputSchema, spacePinReadSchema, spacePinSchema } from "./space-pin.ts";
import { composerDocumentsResponseSchema } from "./documents.ts";
import { threadWorkSnapshotSchema } from "./thread-work.ts";
import {
  turnElementNamesObservationSchema,
  turnElementNamesRequestSchema,
} from "./turn-element-names.ts";
import { statelessReadAnswer, statelessReadRequest } from "./value.ts";
import { workStepRequestSchema } from "./work-timeline.ts";

const familyRecordSchema =
  nativeResponseDefinitionSchema<RevitMatrixLoadedFamilies.Res.FamilySnapshotRecord>(
    "revit.matrix.loaded-families",
    "FamilySnapshotRecord",
  );
const familiesPartsSchema = z.object({
  reading: familiesObservationSchema,
  records: z.array(z.string()).nullable(),
});

const none = z.undefined().optional();
const object = z.record(z.string(), z.unknown());
const ok = z.object({ ok: z.boolean() }).passthrough();
type ActionReceiptOutput = z.ZodType<ActionReceipt>;
type ActionListOutput = z.ZodType<(ActionReceipt | ActionStatus)[]>;
type CapabilityActOutput = z.ZodType<CapabilityActOutcome>;
type CapabilityListOutput = z.ZodType<CapabilityCatalog | CapabilitySearch>;

const actionReceipt: ActionReceiptOutput = actionReceiptSchema;
const actionList: ActionListOutput = z.array(z.union([actionReceiptSchema, actionStatusSchema]));
const capabilityActOutcome: CapabilityActOutput = capabilityActOutcomeSchema;
const capabilityList: CapabilityListOutput = z.union([
  capabilityCatalogSchema,
  capabilitySearchSchema,
]);
const actionControlInputSchema: z.ZodObject<{ id: z.ZodString }> =
  actionControls["action.cancel"].input;
type DiagnosticBodySchema = Extract<
  (typeof receiptBodySchema.options)[number],
  { shape: { kind: z.ZodLiteral<"diagnostic"> } }
>;
const diagnosticBodySchema = receiptBodySchema.options.find(
  (schema): schema is DiagnosticBodySchema => schema.shape.kind.value === "diagnostic",
)!;
const feedbackSchema = z.strictObject({
  comment: z.string().trim().min(1).max(8000),
  url: z.string().max(2048),
  selector: z.string().max(2048).nullable(),
  component: z.string().max(200).nullable(),
  components: z.array(z.string().max(200)).max(64),
  html: z.string().max(4000),
  rect: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  viewport: z.strictObject({ width: z.number(), height: z.number(), dpr: z.number() }),
  picture: z
    .string()
    .startsWith("data:image/")
    .max(256 * 1024)
    .nullable(),
  picture_error: z.string().max(500).nullable(),
});
const agentFeedbackSchema = z.strictObject({
  surface: z.string().trim().min(1).max(300),
  expected: z.string().trim().min(1).max(2000),
  observed: z.string().trim().min(1).max(4000),
  workaround: z.string().trim().min(1).max(2000).optional(),
  refs: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
});
const feedbackReceiptSchema = z.discriminatedUnion("delivery", [
  z.strictObject({ feedbackId: z.uuid(), delivery: z.literal("accepted") }),
  z.strictObject({
    feedbackId: z.uuid(),
    delivery: z.enum(["failed", "uncertain"]),
    error: z.string(),
  }),
]);
const diagnosticsSchema = z.strictObject({
  browserSessionId: z.uuid(),
  at: z.iso.datetime(),
  body: diagnosticBodySchema,
});

type DoorDependencies = { reads: readonly string[]; commands: readonly string[] };
type DoorPolicy = CatalogAxes & {
  uses: CatalogLink["uses"] | ((dependencies: DoorDependencies) => CatalogLink["uses"]);
};
type DoorDiscovery = { description: string; input?: z.ZodType; namedReads?: true };
type DoorOptions = {
  format?: ReturnType<typeof route>["format"];
  query?: z.ZodType;
  discovery?: DoorDiscovery;
};

type HttpDoor<P extends string, B extends z.ZodType, O extends z.ZodType> = ReturnType<
  typeof route<P, B, O>
> & { policy: DoorPolicy; discovery: DoorDiscovery | undefined };

function door(owner: ReturnType<typeof route>["owner"]) {
  return <const P extends string, B extends z.ZodType, O extends z.ZodType>(
    method: ReturnType<typeof route>["method"],
    path: P,
    body: B,
    output: O,
    policy: DoorPolicy,
    { format, query, discovery }: DoorOptions = {},
  ): HttpDoor<P, B, O> => {
    const transport = route(method, path, body, output, owner, format);
    return {
      ...transport,
      policy,
      discovery,
      input: query
        ? transport.input.refine(({ query: raw }) => query.safeParse(raw).success, {
            path: ["query"],
            message: "Invalid query parameters",
          })
        : transport.input,
    };
  };
}

function axes(
  subject: CatalogAxes["subject"],
  effect: CatalogAxes["effect"],
  cost: CatalogAxes["cost"],
  uses: DoorPolicy["uses"] = [],
  touches: CatalogAxes["touches"] = ["Metadata"],
): DoorPolicy {
  return { subject, cardinality: "One", touches, effect, cost, uses };
}
const metadataRead = axes("None", "Read", "Cheap");
const metadataWrite = axes("None", "SessionWrite", "Cheap");
const sessionRead = axes("Session", "Read", "Bounded");
const sessionWrite = axes("Session", "SessionWrite", "Cheap");
const modelGateway = (uses: DoorPolicy["uses"]) =>
  axes("Session", "ModelWrite", "Mutation", uses, ["Metadata", "Topology", "Geometry"]);

const pe = door("pe");
const gateway = door("gateway");
const pages = door("pages");
const plugins = door("plugins");
const history = door("history");

export const httpRoutes = {
  "places.get": pe("GET", "/pe/places", none, placesReadingSchema, metadataRead),
  "places.put": pe("PUT", "/pe/places", shellActSchema, shellActResultSchema, metadataWrite),
  "homes.get": pe("GET", "/pe/homes", none, homesStatusSchema, metadataRead),
  "homes.put": pe("PUT", "/pe/homes", homesPatchSchema, homesStatusSchema, metadataWrite),
  "aperture.get": pe("GET", "/pe/aperture", none, apertureStatusSchema, metadataRead),
  "aperture.put": pe(
    "PUT",
    "/pe/aperture",
    apertureSaveSchema,
    apertureStatusSchema,
    metadataWrite,
  ),
  "share.get": pe("GET", "/pe/share", none, shareStatusSchema, metadataRead),
  "share.put": pe("PUT", "/pe/share", shareToggleSchema, shareStatusSchema, metadataWrite),
  "share.create-code": pe(
    "POST",
    "/pe/share/code",
    shareCodeRequestSchema,
    shareCodeSchema,
    metadataWrite,
  ),
  "share.revoke": pe(
    "POST",
    "/pe/share/revoke",
    shareRevokeRequestSchema,
    shareRevokeSchema,
    metadataWrite,
  ),
  "families.readings": gateway(
    "GET",
    "/families/readings",
    none,
    z.union([
      familiesPartsSchema,
      familyRecordSchema,
      z.array(familiesObservationSummarySchema),
      familiesObservationSchema.nullable(),
    ]),
    metadataRead,
  ),
  "family.readings": gateway(
    "POST",
    "/family/readings",
    object,
    z.unknown(),
    routedCommandAxes("family.readings"),
  ),
  "schedules.readings": gateway(
    "POST",
    "/schedules/readings",
    object,
    z.unknown(),
    routedCommandAxes("schedules.readings"),
  ),
  "captures.list": gateway("GET", "/captures", none, captureListSchema, metadataRead, {
    discovery: {
      description:
        "Every picture Pe has kept on this computer, newest first: Revit view captures, Revit window captures and Page captures, taken by you, the person or a page. Each row says when it was taken (at), by whom (origin), the document and view, the elements it was cropped to (focus) and its url; read_image shows it. Use it to find a picture from earlier, such as the view before an edit, or what a view looked like at a time the person names.",
      input: z.strictObject({}),
    },
  }),
  "notices.presence": pe(
    "POST",
    "/pe/notices/presence/:caller",
    threadPresenceSchema,
    ok,
    sessionWrite,
  ),
  "features.get": pe("GET", "/pe/features", none, hostDescriptorSchema, metadataRead),
  "operation.call": gateway(
    "POST",
    "/call",
    z.object({ key: z.string().min(1), request: z.unknown().optional() }),
    z.unknown(),
    modelGateway(({ reads }) => [...reads, "scripting.execute"]),
  ),
  "blobs.put": gateway(
    "POST",
    "/actions/blobs",
    blobUploadSchema,
    blobRefSchema,
    axes("None", "SessionWrite", "Bounded"),
    {
      discovery: {
        description:
          "Retain uploaded bytes before command admission. Send fileName and base64, then use the returned immutable BlobRef as command input.",
      },
    },
  ),
  "actions.admit": gateway(
    "POST",
    "/actions",
    actionAdmissionSchema,
    actionReceipt,
    modelGateway(({ commands }) => commands),
  ),
  "actions.read": gateway("GET", "/actions", none, actionList, sessionRead),
  "action.cancel": gateway("POST", "/actions/cancel", actionControlInputSchema, actionReceipt, {
    ...commandTable["action.cancel"].axes,
    uses: [],
  }),
  "plugins.list": plugins("GET", "/pe/plugins", none, z.array(pluginStatusSchema), metadataRead),
  "plugin.update": plugins(
    "PUT",
    "/pe/plugins/:id",
    z.strictObject({ enabled: z.boolean() }),
    z.array(pluginStatusSchema),
    axes("None", "SessionWrite", "Mutation"),
  ),
  "thread-work.get": pe("GET", "/pe/thread-work", none, threadWorkSnapshotSchema, sessionRead),
  "documents.list": pe("GET", "/pe/documents", none, composerDocumentsResponseSchema, sessionRead),
  "pages.capture": pe(
    "POST",
    "/pe/pages/capture",
    pageCaptureRequestSchema,
    pageCaptureResultSchema,
    axes("None", "SessionWrite", "Expensive"),
  ),
  "turn.element-names": pe(
    "POST",
    "/pe/turn-element-names",
    turnElementNamesRequestSchema,
    turnElementNamesObservationSchema,
    axes("Elements", "SessionWrite", "Bounded", ["revit.detail.elements"]),
  ),
  "capabilities.find": pe(
    "GET",
    "/pe/capabilities",
    none,
    capabilityList,
    axes("Session", "SessionWrite", "Expensive", ["host.ops.catalog", "revit.read.commands.list"]),
    { query: capabilityFindQuerySchema },
  ),
  "capabilities.act": pe(
    "POST",
    "/pe/do",
    capabilityActRequestSchema,
    capabilityActOutcome,
    axes("Document", "ModelWrite", "Expensive", ["revit.apply.command.execute"]),
  ),
  "contributions.read": pe(
    "GET",
    "/pe/contributions",
    none,
    object,
    axes("None", "SessionWrite", "Expensive"),
  ),
  "family.spec": pe(
    "GET",
    "/pe/family-spec",
    none,
    z.union([z.object({ path: z.string() }), parsedDocViewSchema]),
    metadataRead,
    { format: "asset" },
  ),
  "feedback.submit": pe(
    "POST",
    "/pe/feedback",
    feedbackSchema,
    feedbackReceiptSchema,
    axes("None", "SessionWrite", "Bounded"),
  ),
  "agent-feedback.submit": pe(
    "POST",
    "/pe/agent-feedback",
    agentFeedbackSchema,
    z.strictObject({ feedbackId: z.uuid() }),
    axes("Session", "SessionWrite", "Bounded"),
  ),
  "diagnostics.submit": pe(
    "POST",
    "/pe/diagnostics",
    diagnosticsSchema,
    z.object({ accepted: z.boolean() }),
    axes("None", "SessionWrite", "Bounded"),
  ),
  "work.list": pe("GET", "/pe/route-state", none, z.array(object), metadataRead),
  "work.get": pe(
    "GET",
    "/pe/route-state/:route",
    none,
    object,
    axes("Document", "Read", "Bounded"),
  ),
  "work.apply": pe(
    "POST",
    "/pe/route-state/:route/apply",
    workWriteSchema,
    object,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "cells.edit": pe(
    "POST",
    "/pe/cells/edit",
    cellEditRequestSchema,
    object,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "work.history": pe(
    "POST",
    "/pe/route-state/:route/history",
    workStepRequestSchema,
    object,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "reads.value": pe(
    "POST",
    "/pe/reads/value",
    statelessReadRequest,
    statelessReadAnswer,
    axes("None", "Read", "Bounded"),
    {
      discovery: {
        description:
          "Read a registered host value. Pass {read, args} as pe_read input and use result.value.",
        namedReads: true,
      },
    },
  ),
  "activity.observe": pe(
    "POST",
    "/pe/activity/observed",
    activityObserveSchema,
    activityObservedSchema,
    metadataWrite,
  ),
  "pea.run": pe("POST", "/pe/pea/run", peaRunRequestSchema, peaRunResultSchema, metadataWrite),
  "automations.list": pe(
    "GET",
    "/pe/automations",
    none,
    automationsListSchema,
    axes("None", "Read", "Bounded"),
  ),
  "automations.configure": pe(
    "POST",
    "/pe/automations/configure",
    automationsConfigureRequestSchema,
    automationsConfigureResultSchema,
    metadataWrite,
  ),
  "readings.publish": pe(
    "POST",
    "/pe/readings",
    readingPublicationSchema,
    z.object({ ok: z.boolean(), error: z.string().optional() }),
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "space.pin": pe(
    "POST",
    "/pe/space/pins",
    spacePinInputSchema,
    spacePinSchema,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "space.pin-read": pe(
    "GET",
    "/pe/space/pins/:id",
    none,
    spacePinReadSchema,
    axes("Document", "Read", "Bounded"),
  ),
  "builds.list": history(
    "GET",
    "/pe/builds",
    none,
    z.array(buildReceiptSchema),
    axes("Document", "Read", "Bounded"),
  ),
  "builds.get": history(
    "GET",
    "/pe/builds/:id",
    none,
    buildReceiptSchema,
    axes("Document", "Read", "Bounded"),
  ),
  "alternatives.list": history(
    "GET",
    "/pe/alternatives",
    none,
    alternativeListSchema,
    axes("Document", "Read", "Bounded"),
  ),
  "alternatives.get": history(
    "GET",
    "/pe/alternatives/:id",
    none,
    alternativeViewSchema,
    axes("Document", "Read", "Bounded"),
  ),
  "alternatives.fork": history(
    "POST",
    "/pe/alternatives",
    alternativeForkRequestSchema,
    alternativeViewSchema,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "alternatives.work": history(
    "POST",
    "/pe/alternatives/:id/work",
    alternativeWorkRequestSchema,
    alternativeViewSchema,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "alternatives.adopt": history(
    "POST",
    "/pe/alternatives/:id/adopt",
    alternativeAdoptRequestSchema,
    adoptedSchema,
    axes("Document", "SessionWrite", "Bounded"),
  ),
  "targets.resolve": history(
    "POST",
    "/pe/targets/resolve",
    targetsResolveRequestSchema,
    targetsResolveResultSchema,
    axes("Document", "Read", "Bounded"),
  ),
  "decisions.citation": pe(
    "GET",
    `${CITATIONS_PATH}/:sha256`,
    none,
    z.unknown(),
    axes("None", "Read", "Bounded"),
    { format: "asset", query: citationPlaceSchema },
  ),
  "space.scene-artifact": pe(
    "GET",
    "/pe/space/scenes/:id/artifact",
    none,
    z.unknown(),
    axes("None", "Read", "Bounded", [], ["Geometry"]),
    { format: "asset" },
  ),
  "view.get": pe("GET", "/pe/route-view/:route", none, object, axes("Session", "Read", "Cheap")),
  "view.open": pe("POST", "/pe/route-view/:route/open", routeViewOpenSchema, object, sessionWrite),
  "view.set": pe("POST", "/pe/route-view/:route/set", routeViewSetSchema, object, sessionWrite),
  "page.publish": pages(
    "POST",
    "/pe/pages/publish",
    pagePublicationSchema,
    pagePublicationResultSchema,
    axes("None", "SessionWrite", "Mutation"),
  ),
  "page.seen": pages(
    "POST",
    "/pe/pages/seen",
    pageSeenSchema,
    z.strictObject({ accepted: z.literal(true) }),
    metadataWrite,
  ),
  "page.events": pages(
    "GET",
    "/pages/:slug/events",
    none,
    object,
    axes("None", "Read", "Bounded"),
    { format: "stream" },
  ),
};
export type Routes = typeof httpRoutes;
const api = definePeRouteApi(httpRoutes);

export type HttpRead = ReturnType<typeof route> & { axes: CatalogAxes };
export const createPeClient: PeApi<Routes>["createPeClient"] = api.createPeClient;
export type PeRouteId = keyof Routes;

export { type CatalogAxes, type CatalogLink } from "./catalog.ts";

function routedCommandAxes(route: string): DoorPolicy {
  const rows = Object.entries(commandTable).filter(
    ([, row]) => row.via !== "command" && row.via.route === route,
  );
  if (!rows.length) throw Error(`No commands declare route ${route}`);
  const axes = rows.map(([, row]) => row.axes);
  const [subject, ...others] = new Set(axes.map((row) => row.subject));
  const costs = ["Cheap", "Bounded", "Expensive", "Mutation"];
  const effect = axes
    .map((row) => row.effect)
    .reduce((a, b) => (effects.indexOf(a) >= effects.indexOf(b) ? a : b));
  return {
    subject: subject !== undefined && !others.length ? subject : "Session",
    touches: [...new Set(axes.flatMap((row) => row.touches))],
    effect,
    cost: axes
      .map((row) => row.cost)
      .reduce((a, b) => (costs.indexOf(a) >= costs.indexOf(b) ? a : b)),
    cardinality: "One",
    ...(effect === "TransactRead" ? { rollsBack: true } : {}),
    uses: rows.map(([key]) => `command:${key}`),
  };
}
