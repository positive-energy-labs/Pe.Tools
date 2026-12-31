import {
  capabilityRecentSchema,
  instancesLaunchSchema,
  instancesStartSchema,
  mapSdkCustody,
  isCloudSource,
  parseCloudSource,
  nativeProcessSchema,
  type CapabilityRecent,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  type OpenPlan,
} from "@pe/host-contracts/agent";
import { formatProcessStartUtc } from "@pe/host-contracts/node/service-identity";
import type {
  OpenFence as SdkOpenFence,
  SessionStartResult,
  TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { Refused, type BindContext, type Bound, type StepRunner } from "@pe/host-core";
import { productIO, productRefusal, productTry } from "@pe/host-internal/product-command";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { access, constants, readFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { unescape } from "node:querystring";
import { z } from "zod";
import { type DesktopHostConfigValue } from "../desktop-config.ts";
import { resolveSessionLaunchSpec } from "../local/installed-app.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  type RevitOperatorService,
} from "../local/revit-transport.ts";
import { resolveRecent } from "../revit-home.ts";
import {
  type InstancesActionDependencies,
  operatorCall,
  runOperatorStep,
  type CopyEvidence,
} from "./operator.ts";
import { type Target, observeLifecycle, controlDocument, docSummaryToAct } from "./lifecycle.ts";
import { hashFile, plainPath, copyDocument, downloadCopy, inspectCopy } from "./verified-copy.ts";

type InstancesLaunch = z.infer<typeof instancesLaunchSchema>;
type InstancesStart = z.infer<typeof instancesStartSchema>;
type LaunchPrepared = {
  target: Target | null;
  start: InstancesStart | null;
  launch: InstancesLaunch | null;
  plan: PlannedOpen | null;
  reloadFence?: SdkOpenFence;
  launchSpec?: ReturnType<typeof resolveSessionLaunchSpec>;
  id?: string;
  destination?: string;
  sha256?: string;
};

type PlannedOpen = OpenPlan & {
  args: {
    readonly source?: string;
    readonly template?: string;
    readonly detach?: boolean;
    readonly upgrade?: boolean;
    readonly unsynced?: string;
    readonly links?: string;
    readonly worksets?: "discard";
    readonly reload?: DocumentActTarget;
  };
};
type SessionRow = Effect.Success<ReturnType<typeof observeLifecycle>>["row"];

const revitWords = (row: SessionRow, start: InstancesStart | null) => {
  if (!row)
    return start?.owner === "pea"
      ? `a new background Revit ${start.year}`
      : `a new Revit ${start?.year}`;
  const name = row.launchId || `process ${row.process?.pid ?? ""}`;
  return row.shape === "isolated"
    ? `the background Revit ${row.revitMajorYear} (${name})`
    : `Revit ${row.revitMajorYear} (${name})`;
};

const cloudTitle = (source: string) =>
  unescape(source.replace(/^cloud:/i, "").replace(/^.*\//, "")).replace(/^\{[^}]*\}/, "");

function openWords(
  launch: InstancesLaunch,
  where: string,
): { says: string; args: PlannedOpen["args"] } {
  const { source, upgrade, links, worksets } = launch;
  const cloud = isCloudSource(source);
  if (launch.copy)
    return {
      says: `${launch.cloudVersion ? `Downloads the chosen saved version of the cloud model ${cloudTitle(source)}` : `Copies ${source}`} and opens that copy in ${where}, detached${worksets === "discard" ? " without its worksets" : ""} if Revit then finds it is workshared, so nothing can be synchronized back and the original is not changed.`,
      args: { upgrade, links: launch.cloudVersion ? "refuse" : links, worksets },
    };
  const { reload, template, detach, unsynced } = launch;
  if (reload)
    return {
      says: `Brings the latest changes from central into the model already open in ${where}.`,
      args: { source: reload.fence.openId, reload, detach, upgrade, links },
    };
  if (template)
    return {
      says: `Creates a new unsaved document from the template ${source} in ${where}.`,
      args: { template: source, detach, upgrade, links },
    };
  if (cloud) {
    const title = cloudTitle(source);
    if (detach || upgrade)
      throw productRefusal(
        `Nothing was opened. ${title} is a cloud model, and Revit cannot open one ${detach ? "detached" : "with an upgrade"}.`,
        "open.cloud",
      );
    if (!unsynced)
      throw productRefusal(
        `Nothing was opened. Choose what happens to work on this computer that was never synchronized to ${title}: unsynced "keep" opens this computer's copy with that work in it, and unsynced "discard" drops that work and opens the latest from the cloud.`,
        "open.unsynced",
      );
    return {
      says:
        unsynced === "keep"
          ? `Opens this computer's copy of the cloud model ${title} in ${where}, and keeps any work in it that was never synchronized.`
          : `Drops any work on this computer that was never synchronized to the cloud model ${title} and opens the latest from the cloud in ${where}; the dropped work cannot be recovered.`,
      args: { source, unsynced, links },
    };
  }
  const family = /\.r(fa|ft)$/i.test(source);
  if (unsynced || (family && detach))
    throw productRefusal(
      `Nothing was opened. ${unsynced ? `Unsynced belongs to a cloud model, and ${source} is not one` : `${source} is a family, so it has no central to detach from`}.`,
      "open.local",
    );
  return {
    says: family
      ? `Opens ${source} in ${where}.`
      : detach
        ? `Opens a detached copy of ${source}${worksets === "discard" ? " without its worksets" : ""} in ${where}, so nothing done there can be synchronized back and the file keeps any work in it that was never synchronized; if the file is not workshared there is nothing to detach, and Revit may open the original and report a failure.`
        : `Opens ${source} in ${where}; if it is workshared it stays attached to its central and keeps any work in it that was never synchronized, and if it is the central itself, Revit opens the central directly and makes no local copy.`,
    args: { source, detach, upgrade, links, worksets },
  };
}

function planOpen(
  launch: InstancesLaunch,
  row: SessionRow,
  documents: readonly TrackedDocumentSummary[] | null,
): PlannedOpen {
  const start = "start" in launch.into ? launch.into.start : null;
  const where = revitWords(row, start);
  const { says, args } = openWords(launch, where);
  const source = args.source?.toLowerCase();
  const held =
    source &&
    !args.reload &&
    documents?.find((doc) =>
      doc.key.cloudModelGuid
        ? [doc.key.cloudProjectGuid, doc.key.cloudModelGuid].every(
            (id) => id && source.includes(id.toLowerCase()),
          )
        : !doc.key.isDetached && doc.key.modelPath?.toLowerCase() === source,
    );
  if (held)
    throw productRefusal(
      `Nothing was opened. ${held.key.title ?? launch.source} is already open in ${where}.`,
      "open.already-open",
    );
  const whole = [
    says,
    args.upgrade && "It is upgraded to that Revit's year, and saving makes that permanent.",
    args.links === "refuse" && "It is refused if a linked file is missing.",
  ]
    .filter(Boolean)
    .join(" ");
  const id = createHash("sha256")
    .update(JSON.stringify([whole, args]))
    .digest("hex");
  return { id, says: whole, args };
}

export const planLaunch = Effect.fn("Instances.planLaunch")(function* (
  config: DesktopHostConfigValue,
  operator: RevitOperatorService,
  ctx: BindContext,
  input: InstancesLaunch,
) {
  const original = input.copy ? null : input;
  const start = "start" in input.into ? input.into.start : null;
  const selection = "session" in input.into ? input.into.session : undefined;
  if (original?.reload && !selection)
    return yield* productRefusal("Reload requires an existing Revit session", "stale-fence");
  const observed = yield* observeLifecycle(
    config,
    operator,
    ctx,
    selection,
    undefined,
    original?.reload,
    {
      requireControlled: false,
      implicitOriginal: original?.copy === undefined && !original?.template && !original?.reload,
    },
  );
  const reloadFence = original?.reload
    ? controlDocument(observed.documents, original.reload)?.fence
    : undefined;
  if (original?.reload && !reloadFence)
    return yield* productRefusal(
      "The observed SDK open fence for reload is unavailable.",
      "stale-fence",
    );
  let { source } = input;
  if (/^recent:/i.test(source)) {
    const revitState = config.revitState;
    const recents: readonly Pick<CapabilityRecent, "title" | "isCloud" | "path">[] =
      revitState.kind === "isolated"
        ? yield* productIO("open.recent", async () => {
            const raw = await readFile(revitState.recentsFile, "utf8").catch(() => "[]");
            return capabilityRecentSchema.array().parse(JSON.parse(raw));
          })
        : observed.target?.pipeName
          ? (yield* operatorCall(
              (signal) =>
                operator
                  .forPipe(observed.target!.pipeName!, PE_TOOLS_PRODUCT_ID)
                  .listCloudRecent({ signal }),
              "open.recent",
            )).entries.map((entry) => {
              const explicitTitle = entry.title?.trim();
              const normalizedLocal = entry.localPath ? entry.localPath.replace(/\\/g, "/") : "";
              const title =
                explicitTitle ||
                (normalizedLocal
                  ? basename(normalizedLocal, extname(normalizedLocal))
                  : entry.modelGuid);
              const region = entry.region ?? "US";
              return {
                title,
                isCloud: true,
                path: `cld://${region}/{${entry.projectGuid}}p/{${entry.modelGuid}}${encodeURIComponent(title)}.rvt`,
              };
            })
          : [];
    source = yield* productTry("open.recent", () => resolveRecent(recents, input.source));
  }
  if (isAbsolute(source))
    yield* productIO("open.missing", () => access(source, constants.R_OK)).pipe(
      Effect.mapError(() =>
        productRefusal(
          `Nothing was opened. ${source} is not there, or this computer cannot read it.`,
          "open.missing",
        ),
      ),
    );
  const launch = { ...input, source };
  const plan = yield* productTry("open.plan", () =>
    planOpen(launch, observed.row, observed.documents),
  );
  if (input.plan !== undefined && input.plan !== plan.id)
    return yield* productRefusal(
      `Nothing was opened, because what opening would do has changed. Now: ${plan.says}`,
      "open.plan-changed",
    );
  return { ...observed, start, launch, plan, reloadFence };
});

export const bindLaunch = Effect.fn("Instances.bindLaunch")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  deps: InstancesActionDependencies,
  start: InstancesStart | null,
  planned: Effect.Success<ReturnType<typeof planLaunch>> | null,
): Effect.fn.Return<Bound<LaunchPrepared>, Refused> {
  const { target, footprint, consumes, launch, plan, reloadFence } = planned ?? {
    target: null,
    footprint: [] as Footprint,
    consumes: [] as Consumed[],
    launch: null,
    plan: null,
    reloadFence: undefined,
  };
  const id = start && (launch?.copy || start.owner === "pea") ? `pea-${randomUUID()}` : undefined;
  if (start) footprint.push({ kind: "session", session: id ?? `new:${ctx.admissionId}` });
  let destination: string | undefined;
  let sha256: string | undefined;
  if (launch?.copy) {
    const { source, cloudVersion, links } = launch;
    if (
      cloudVersion
        ? !/^cld:\/\//i.test(source) || links === "allow"
        : !isAbsolute(source) || !/\.(rvt|rfa)$/i.test(source)
    )
      return yield* productRefusal(
        "Copy requires an absolute RVT or RFA, or an immutable cld:// cloudVersion with missing links refused.",
      );
    const root = join(deps.peaWork ?? config.stateTree().peaWork, id!);
    destination = join(root, cloudVersion ? "model.rvt" : `model${extname(source).toLowerCase()}`);
    footprint.push({ kind: "directory", path: root }, { kind: "file", path: destination });
    if (!cloudVersion) yield* productIO("file.source", () => plainPath(source));
  }
  if (launch && isAbsolute(launch.source)) {
    const { source } = launch;
    sha256 = (yield* productIO("file.hash", () => hashFile(source))).sha256;
    consumes.push({ kind: "file", probe: { path: source }, expected: sha256 });
  }
  return {
    prepared: {
      target,
      launch,
      plan,
      reloadFence,
      start,
      id,
      destination,
      sha256,
      launchSpec: start ? resolveSessionLaunchSpec(config, Number(start.year)) : undefined,
    },
    target: ctx.target,
    claims: start
      ? [{ kind: "session-slot", selector: { year: start.year, selection: id ? { id } : {} } }]
      : [],
    consumes,
    footprint,
  };
});

export const startSession = Effect.fn("Instances.startSession")(function* (
  step: StepRunner,
  p: LaunchPrepared,
  copy?: CopyEvidence,
) {
  const { id, launchSpec, start } = p;
  const hasProject = Boolean(launchSpec?.projectPaths?.length);
  const result = yield* runOperatorStep<SessionStartResult>(
    step,
    p.launch ? "instances.open.start" : "instances.start",
    {
      rpc: "session.start",
      copy,
      params: {
        revitMajorYear: Number(start!.year),
        ...(id ? { launchId: id } : {}),
        ...(launchSpec?.projectPaths?.length ? { projectPaths: [...launchSpec.projectPaths] } : {}),
        ...(launchSpec?.products?.length ? { products: [...launchSpec.products] } : {}),
        snapshot: !!id && hasProject,
        allAddins: start!.addins === "on",
        background: start!.owner === "pea",
      },
    },
  );
  const { session } = result;
  if (
    !session.launchId ||
    (id && session.launchId !== id) ||
    session.revitMajorYear !== Number(start!.year) ||
    mapSdkCustody(session.custody) !== "controlled" ||
    !session.process
  )
    return yield* productRefusal("SDK start did not prove the requested controlled process");
  const processStartUtc = formatProcessStartUtc(session.process.startTimeUtcTicks);
  const pipeName =
    findPeProduct(session)?.pipeName ??
    result.readyReceipts[0]?.pipeName ??
    session.products[0]?.pipeName ??
    null;
  return {
    result,
    target: {
      selection: { id: session.launchId },
      launchId: session.launchId,
      custody: "controlled" as const,
      pipeName,
      process: yield* productTry("sdk.process", () =>
        nativeProcessSchema.parse({
          pid: session.process!.pid,
          processStartUtc,
          executable: session.process!.executablePath ?? "Revit.exe",
        }),
      ),
    },
  };
});

export const openDocument = Effect.fn("Instances.open")(function* (
  operator: RevitOperatorService,
  p: LaunchPrepared,
  step: StepRunner,
) {
  const spec = p.launch!;
  const { id, says, args } = p.plan!;
  const cloudVersion = spec.copy ? spec.cloudVersion : undefined;
  const local =
    spec.copy && !cloudVersion ? yield* productIO("file.copy", () => copyDocument(p)) : undefined;
  const started = p.start ? yield* startSession(step, p, local) : undefined;
  const target = started?.target ?? p.target!;
  if (!target.pipeName) return yield* productRefusal("Target Revit session has no ready pipe.");
  const copy = cloudVersion
    ? yield* downloadCopy(step, target, p.destination!, cloudVersion)
    : local;
  const opened = copy?.path ?? spec.source;
  const reload = spec.copy ? undefined : spec.reload;
  const detach = copy ? yield* inspectCopy(step, target, copy) : args.detach;
  const cloudTarget =
    !reload && !args.template && !copy && isCloudSource(opened) ? parseCloudSource(opened) : null;
  if (!reload && !args.template && !copy && isCloudSource(opened) && !cloudTarget) {
    return yield* productRefusal(
      "Cloud model source must carry valid region, project GUID, and model GUID.",
      "open.cloud",
    );
  }
  if (reload && !p.reloadFence) {
    return yield* productRefusal(
      "The observed SDK open fence for reload is unavailable.",
      "stale-fence",
    );
  }
  const document = reload
    ? yield* runOperatorStep<unknown>(step, "instances.open", {
        rpc: "docs.reload",
        pipeName: target.pipeName,
        document: reload,
        process: target.process,
        says,
        params: {
          documentKeyId: reload.key,
          reloadLatest: true,
          expectedFence: p.reloadFence,
        },
      })
    : yield* runOperatorStep<TrackedDocumentSummary>(step, "instances.open", {
        rpc: "docs.open",
        pipeName: target.pipeName,
        says,
        params: {
          ...(args.template
            ? { createNew: true, templatePath: args.template }
            : cloudTarget
              ? {
                  cloudProjectGuid: cloudTarget.cloudProjectGuid,
                  cloudModelGuid: cloudTarget.cloudModelGuid,
                  ...(cloudTarget.cloudRegion ? { cloudRegion: cloudTarget.cloudRegion } : {}),
                }
              : { path: opened }),
          ...(detach !== undefined ? { detachFromCentral: detach } : {}),
          ...(detach && args.worksets === "discard" ? { openAs: "detached-discard-worksets" } : {}),
          ...(args.upgrade !== undefined ? { upgrade: args.upgrade } : {}),
          ...(args.unsynced ? { unsyncedPolicy: args.unsynced } : {}),
          ...(args.links ? { linksPolicy: args.links } : {}),
          ...(copy && detach ? { windowMode: "headless" } : {}),
        },
      });
  const result = {
    plan: { id, says },
    opened,
    document,
    detached: detach,
    ...(started ? { session: started.result } : {}),
  };
  if (!copy) return { result };
  const listed = yield* operatorCall(
    async (signal) =>
      (await operator.forPipe(target.pipeName!, PE_TOOLS_PRODUCT_ID).listDocs(signal)).documents,
  );
  const summary = document as TrackedDocumentSummary;
  const native = controlDocument(listed, docSummaryToAct(summary));
  if (!native || native.key.isDetached !== Boolean(detach))
    return yield* productRefusal(
      `Revit did not confirm an independent opening of ${opened}. Inspect the session and copy before continuing.`,
    );
  return {
    result: { ...result, copiedFrom: spec.source, copy, native, detached: native.key.isDetached },
  };
});
