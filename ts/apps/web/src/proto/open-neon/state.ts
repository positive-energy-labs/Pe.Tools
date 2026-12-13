import { useCallback, useState } from "react";
import type {
  CatalogDocument,
  LaunchOptions,
  LiveSession,
  OpenDocument,
  PeaAcquisition,
  PreflightIssue,
  PreflightReport,
  RevitYear,
  SdkReceipt,
  WorkstationState,
} from "./fixtures/types.ts";
import { createInitialWorkstation } from "./fixtures/workstation.ts";

const norm = (s: string) => s.trim().toLowerCase();

export function findOpenMatch(
  sessions: readonly LiveSession[],
  doc: Pick<CatalogDocument, "path" | "selector" | "isCloud" | "cloudIdentityKey">,
): { session: LiveSession; document: OpenDocument } | null {
  for (const session of sessions) {
    // Pea background copies are isolated acquisitions, not the user's own open model.
    if (session.owner === "pea") continue;
    for (const open of session.documents) {
      if (doc.isCloud && doc.cloudIdentityKey && open.cloudMeta) {
        const openKey =
          `${open.cloudMeta.region}:${open.cloudMeta.projectGuid}:${open.cloudMeta.modelGuid}`.toLowerCase();
        if (openKey === doc.cloudIdentityKey.toLowerCase()) return { session, document: open };
      } else if (norm(open.path) === norm(doc.path)) {
        return { session, document: open };
      }
    }
  }
  return null;
}

export function defaultLaunchOptionsForCatalog(
  doc: CatalogDocument,
  sessions: readonly LiveSession[],
): LaunchOptions {
  const matchingSession = sessions.find(
    (s) =>
      s.execution.allowed &&
      s.owner === "you" &&
      s.year === doc.savedYear &&
      s.health !== "boot-blocked",
  );
  return {
    source: doc.selector,
    sourceTitle: doc.title,
    sourceKind: doc.kind,
    isCloud: doc.isCloud,
    isWorkshared: doc.isWorkshared,
    isTemplate: doc.kind === "template",
    savedYear: doc.savedYear,
    targetMode: "auto",
    targetSessionId: matchingSession?.id ?? null,
    startYear: doc.savedYear,
    startOwner: "you",
    startAllAddins: doc.savedYear !== 2026,
    startSessionName: "",
    devLane: false,
    devProject: "Pe.App",
    devDevtools: false,
    devSnapshot: false,
    windowMode: "windowed",
    detach: false,
    upgrade: false,
    unsynced: doc.isCloud ? (doc.unsyncedLocalCache ? "unset" : "keep") : "unset",
    links: "refuse",
    reload: false,
    waitMode: "wait",
    deadline: "60s",
    cloudVersionUrn: doc.cloudLocation?.versions[0]?.urn ?? null,
  };
}

export function defaultStartSessionOptions(year: RevitYear): LaunchOptions {
  return {
    source: "",
    sourceTitle: `Empty Revit ${year}`,
    sourceKind: "local",
    isCloud: false,
    isWorkshared: false,
    isTemplate: false,
    savedYear: year,
    targetMode: "start-new",
    targetSessionId: null,
    startYear: year,
    startOwner: "you",
    startAllAddins: year !== 2026,
    startSessionName: "",
    devLane: false,
    devProject: "Pe.App",
    devDevtools: false,
    devSnapshot: false,
    windowMode: "windowed",
    detach: false,
    upgrade: false,
    unsynced: "unset",
    links: "refuse",
    reload: false,
    waitMode: "wait",
    deadline: "90s",
    cloudVersionUrn: null,
  };
}

export function buildOpenCli(
  opts: LaunchOptions,
  resolvedSession: LiveSession | null,
  plan = false,
): string {
  if (!opts.source) {
    const parts = ["pe-revit", "session", "start", `--year ${opts.startYear}`];
    if (opts.startSessionName.trim()) parts.push(`--id ${opts.startSessionName.trim()}`);
    if (opts.startOwner === "pea") parts.push("--background");
    if (opts.startAllAddins) parts.push("--all-addins");
    if (opts.devLane) {
      parts.push(`--project ${opts.devProject || "Pe.App"}`);
      if (opts.devDevtools) parts.push("--devtools");
      if (opts.devSnapshot) parts.push("--snapshot");
    } else {
      parts.push("--installed");
    }
    if (opts.deadline && opts.deadline !== "90s") parts.push(`--deadline ${opts.deadline}`);
    if (plan) parts.push("--plan");
    return parts.join(" ");
  }

  const parts = ["pe-revit", "doc", "open"];
  if (opts.isTemplate) {
    parts.push(`--template "${opts.source}"`);
  } else {
    parts.push(`"${opts.source}"`);
  }

  if (opts.reload) parts.push("--reload");

  if (resolvedSession) {
    if (resolvedSession.custody === "observed") parts.push(`--pid ${resolvedSession.pid}`);
    else parts.push(`--id ${resolvedSession.id}`);
  } else {
    parts.push("--start", `--year ${opts.startYear}`);
    if (opts.startSessionName.trim()) parts.push(`--id ${opts.startSessionName.trim()}`);
    if (opts.startOwner === "pea") parts.push("--background");
    if (opts.startAllAddins) parts.push("--all-addins");
  }

  if (
    opts.windowMode === "headless" ||
    opts.startOwner === "pea" ||
    resolvedSession?.owner === "pea"
  ) {
    parts.push("--window headless");
  }
  if (opts.detach) parts.push("--detach");
  if (opts.upgrade) parts.push("--upgrade");
  if (opts.isCloud && !opts.isTemplate && !opts.reload && opts.unsynced !== "unset") {
    parts.push(`--unsynced ${opts.unsynced}`);
  }
  if (opts.links === "allow") parts.push("--links allow");
  if (opts.waitMode === "no-wait") parts.push("--no-wait");
  if (opts.deadline && opts.deadline !== "60s") parts.push(`--deadline ${opts.deadline}`);
  if (plan) parts.push("--plan");

  return parts.join(" ");
}

export function evaluateLaunchPreflight(
  state: WorkstationState,
  opts: LaunchOptions,
  catalogDoc?: CatalogDocument | null,
): PreflightReport {
  const issues: PreflightIssue[] = [];
  const docMeta =
    catalogDoc ?? state.catalog.find((c) => norm(c.selector) === norm(opts.source)) ?? null;

  // Case 1: Empty session start
  if (!opts.source) {
    const quarantine = opts.startYear === 2026 && !opts.startAllAddins;
    const id =
      opts.startSessionName.trim() ||
      `${opts.startOwner === "pea" ? "pea" : opts.devLane ? "pe-app" : "revit"}-${String(opts.startYear).slice(2)}-${opts.devLane ? "dev" : "main"}`;

    if (opts.startAllAddins) {
      issues.push({
        severity: "caution",
        code: "session.all-addins",
        headline: "Loading all machine add-ins",
        detail:
          "Unsigned third-party add-ins in ProgramData/AppData may trigger a boot security modal.",
      });
    }
    if (opts.startOwner === "pea" && !opts.startSessionName.trim()) {
      issues.push({
        severity: "info",
        code: "session.pea-background",
        headline: "Background Pea acquisition session",
        detail:
          "Opens headlessly without stealing focus. Pea may stop this session while every open doc belongs to its acquisition.",
      });
    }

    const cliPreview = buildOpenCli(opts, null);
    return {
      ready: true,
      resolvedTarget: {
        kind: "start",
        year: opts.startYear,
        owner: opts.startOwner,
        quarantine,
        id,
      },
      issues,
      cliPreview,
      planSteps: [
        `Verify Revit ${opts.startYear} installation & custody boundary (${opts.devLane ? `checkout ${opts.devProject}` : "installed payload"})`,
        `Configure add-in isolation: ${quarantine ? "private quarantine (2026 default)" : "all machine add-in folders"}`,
        `Launch Revit ${opts.startYear} (${opts.startOwner === "pea" ? "background headless" : "foreground windowed"}) as session "${id}"`,
        `Wait for bridge ready within ${opts.deadline || "90s"}`,
      ],
    };
  }

  // Case 2: Opening / creating a document
  const openMatch =
    docMeta && !opts.isTemplate && opts.startOwner !== "pea"
      ? findOpenMatch(state.sessions, docMeta)
      : null;

  if (openMatch && opts.targetMode !== "start-new") {
    if (opts.isCloud && opts.unsynced === "discard") {
      issues.push({
        severity: "blocker",
        code: "doc.unsynced-held",
        headline: "Cannot discard unsynced cloud work while model is open",
        detail: `Revit only prompts to discard unsynced changes during open. Close ${openMatch.document.title} in ${openMatch.session.displayName} first, or focus/reload it.`,
        fixAction: { label: "Switch to Reload Latest", patch: { reload: true, unsynced: "keep" } },
      });
    }
    const cliPreview = buildOpenCli(opts, openMatch.session);
    return {
      ready: issues.every((i) => i.severity !== "blocker"),
      resolvedTarget: { kind: "already-open", session: openMatch.session, doc: openMatch.document },
      issues,
      cliPreview,
      planSteps: opts.reload
        ? [
            `Target open document "${openMatch.document.title}" (${openMatch.document.openId}) in ${openMatch.session.displayName}`,
            `Run Reload Latest from central without writing local edits`,
          ]
        : [
            `Document is already open in ${openMatch.session.displayName} (PID ${openMatch.session.pid})`,
            `Focus active window instead of reopening`,
          ],
    };
  }

  // Determine target session or new start
  let targetSession: LiveSession | null = null;
  if (opts.targetMode === "session" && opts.targetSessionId) {
    targetSession = state.sessions.find((s) => s.id === opts.targetSessionId) ?? null;
  } else if (opts.targetMode === "auto") {
    targetSession =
      state.sessions.find(
        (s) =>
          s.execution.allowed &&
          s.owner === opts.startOwner &&
          s.year === opts.savedYear &&
          s.health !== "boot-blocked",
      ) ?? null;
  }

  if (targetSession && !targetSession.execution.allowed) {
    issues.push({
      severity: "blocker",
      code: targetSession.execution.code ?? "session.foreign-refused",
      headline: `Custody refused: ${targetSession.displayName}`,
      detail:
        targetSession.execution.detail ??
        "This Revit process belongs to a foreign checkout or installation.",
      fixAction: {
        label: `Start clean Revit ${opts.savedYear} instead`,
        patch: { targetMode: "start-new", startYear: opts.savedYear, targetSessionId: null },
      },
    });
    return {
      ready: false,
      resolvedTarget: {
        kind: "refused",
        code: targetSession.execution.code ?? "session.foreign-refused",
        detail: targetSession.execution.detail ?? "Foreign custody",
      },
      issues,
      cliPreview: buildOpenCli(opts, targetSession),
      planSteps: [`REFUSED before dispatch: ${targetSession.execution.code}`],
    };
  }

  const effectiveYear = targetSession ? targetSession.year : opts.startYear;
  const effectiveOwner = targetSession ? targetSession.owner : opts.startOwner;

  if (targetSession?.health === "boot-blocked" || targetSession?.dialog) {
    issues.push({
      severity: "blocker",
      code: "session.boot-blocked",
      headline: `${targetSession.displayName} is blocked by a modal dialog`,
      detail: `Active dialog "${targetSession.dialog?.title ?? "Modal"}" (${targetSession.dialog?.hwnd ?? "?"}) blocks document open until dismissed or answered.`,
      fixAction: {
        label: `Start a fresh Revit ${effectiveYear}`,
        patch: { targetMode: "start-new", startYear: effectiveYear, targetSessionId: null },
      },
    });
  }

  // Year mismatch checks
  if (!opts.isTemplate) {
    if (effectiveYear < opts.savedYear) {
      issues.push({
        severity: "blocker",
        code: "session.year-older",
        headline: `Cannot open Revit ${opts.savedYear} file in Revit ${effectiveYear}`,
        detail: `Revit files cannot open in an older Revit release. Switch target to Revit ${opts.savedYear} or newer.`,
        fixAction: {
          label: `Target Revit ${opts.savedYear}`,
          patch: { targetMode: "auto", startYear: opts.savedYear, targetSessionId: null },
        },
      });
    } else if (effectiveYear > opts.savedYear && !opts.upgrade) {
      issues.push({
        severity: "blocker",
        code: "session.year-mismatch",
        headline: `Upgrade required: ${opts.savedYear} file → Revit ${effectiveYear}`,
        detail: `Opening a Revit ${opts.savedYear} model in Revit ${effectiveYear} triggers a one-way-if-saved upgrade. Pass --upgrade to open in memory without saving.`,
        fixAction: {
          label: "Allow --upgrade (don't save)",
          patch: { upgrade: true },
        },
      });
    } else if (effectiveYear > opts.savedYear && opts.upgrade) {
      issues.push({
        severity: "caution",
        code: "doc.upgrade-in-memory",
        headline: `Upgrading ${opts.savedYear} → ${effectiveYear} in memory`,
        detail:
          "Nothing will be saved automatically; saving later will permanently upgrade the file.",
      });
    }
  }

  // Cloud unsynced rule
  if (opts.isCloud && !opts.isTemplate && effectiveOwner !== "pea") {
    if (opts.unsynced === "unset") {
      issues.push({
        severity: "blocker",
        code: "doc.unsynced-required",
        headline: "Cloud model has no silent default for local unsynced work",
        detail: docMeta?.unsyncedLocalCache
          ? `This machine has ${docMeta.unsyncedLocalCache.editCount} saved unsynced edits from ${docMeta.unsyncedLocalCache.savedAtLabel}. Explicitly choose Keep or Discard.`
          : "Cloud opens require an explicit --unsynced keep|discard choice.",
        fixAction: {
          label: "Keep local unsynced edits",
          patch: { unsynced: "keep" },
        },
      });
    } else if (opts.unsynced === "discard") {
      issues.push({
        severity: "caution",
        code: "doc.unsynced-discard-warning",
        headline: "Discarding local unsynced cache to pull latest from cloud",
        detail:
          "Local edits saved on this machine will be dropped; any borrowed elements stay borrowed until released.",
      });
    }
  }

  // Missing links rule
  const missingLinks = docMeta?.missingLinks ?? [];
  if (missingLinks.length > 0) {
    if (opts.links === "refuse") {
      issues.push({
        severity: "blocker",
        code: "doc.missing-links",
        headline: `${missingLinks.length} missing linked files (${missingLinks.join(", ")})`,
        detail:
          "SDK defaults to --links refuse so you don't unknowingly work on a broken coordination model.",
        fixAction: {
          label: "Set --links allow",
          patch: { links: "allow" },
        },
      });
    } else {
      issues.push({
        severity: "caution",
        code: "doc.links-allowed",
        headline: `Opening without ${missingLinks.length} missing links`,
        detail: `Unresolved links (${missingLinks.join(", ")}) will be reported in the receipt.`,
      });
    }
  }

  // Detach validation
  if (opts.detach && (opts.isCloud || opts.isTemplate)) {
    issues.push({
      severity: "blocker",
      code: "doc.detach-local-only",
      headline: "--detach applies only to local workshared models",
      detail: opts.isCloud
        ? "For an isolated copy of a cloud model, run a Pea acquisition from an immutable APS version."
        : "Templates always create a new unsaved document.",
      fixAction: { label: "Clear --detach", patch: { detach: false } },
    });
  }

  // Pea acquisition notice
  if (effectiveOwner === "pea") {
    issues.push({
      severity: "info",
      code: "pea.acquisition-isolated",
      headline: "Pea isolated acquisition mode",
      detail: opts.isCloud
        ? `Downloads immutable APS version (${opts.cloudVersionUrn ?? "latest"}) into baseline/work folder and opens detached headlessly.`
        : "Copies local bytes into Pea baseline/work folder and opens detached headlessly; original file untouched.",
    });
  }

  const ready = issues.every((i) => i.severity !== "blocker");
  const quarantine = effectiveYear === 2026 && !opts.startAllAddins;
  const startId =
    opts.startSessionName.trim() ||
    `${opts.startOwner === "pea" ? "pea" : "pe-app"}-${String(effectiveYear).slice(2)}-${Math.floor(10 + ((opts.sourceTitle.length * 7) % 89))}`;

  const resolvedTarget = targetSession
    ? ({ kind: "reuse", session: targetSession } as const)
    : ({
        kind: "start",
        year: effectiveYear,
        owner: opts.startOwner,
        quarantine,
        id: startId,
      } as const);

  const planSteps: string[] = [];
  if (targetSession) {
    planSteps.push(
      `Reuse running Revit ${targetSession.year} session "${targetSession.displayName}" (PID ${targetSession.pid}${targetSession.custody === "observed" ? ", will adopt on first mutation" : ""})`,
    );
  } else {
    planSteps.push(
      `Start new Revit ${effectiveYear} (${opts.startOwner === "pea" ? "background Pea" : "foreground"}, ${quarantine ? "private add-ins" : "all add-ins"}) as "${startId}"`,
    );
  }
  if (effectiveOwner === "pea") {
    planSteps.push(
      opts.isCloud
        ? `Download immutable APS version ${opts.cloudVersionUrn ?? "latest"} into pea/baseline + pea/work`
        : `Copy local bytes into pea/baseline + pea/work and certify independence`,
    );
  }
  planSteps.push(
    opts.isTemplate
      ? `Create new unsaved document from template ${opts.sourceTitle} (${opts.windowMode})`
      : `Open ${opts.sourceTitle} (${opts.windowMode}${opts.detach ? ", detached preserving worksets" : ""}${opts.upgrade ? ", in-memory upgrade" : ""}${opts.isCloud && effectiveOwner !== "pea" ? `, unsynced:${opts.unsynced}` : ""}${missingLinks.length ? `, links:${opts.links}` : ""})`,
  );
  planSteps.push(
    opts.waitMode === "no-wait"
      ? `Return requestId immediately after queueing (--no-wait)`
      : `Wait for bridge document roster confirmation within ${opts.deadline || "60s"}`,
  );

  return {
    ready,
    resolvedTarget,
    issues,
    cliPreview: buildOpenCli(opts, targetSession),
    planSteps,
  };
}

function nowTime() {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function makeUuid() {
  return `req-${Math.random().toString(16).slice(2, 10)}-${Date.now().toString(16).slice(-4)}`;
}

export function useOpenNeonWorld() {
  const [state, setState] = useState<WorkstationState>(() => createInitialWorkstation());
  const [lastOutcome, setLastOutcome] = useState<{
    kind: "ok" | "refused" | "plan" | "held";
    text: string;
    code?: string;
    detail?: string;
  } | null>(null);

  const pushReceipt = useCallback((entry: Omit<SdkReceipt, "id" | "requestId" | "timestamp">) => {
    const receipt: SdkReceipt = {
      ...entry,
      id: `rcpt-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      requestId: makeUuid(),
      timestamp: nowTime(),
    };
    setState((prev) => ({ ...prev, receipts: [receipt, ...prev.receipts].slice(0, 40) }));
    setLastOutcome({
      kind: entry.status,
      text: entry.summary,
      code: entry.code,
      detail: entry.detail,
    });
    return receipt;
  }, []);

  const runOpenOrStart = useCallback(
    (opts: LaunchOptions, dryRun = false) => {
      const report = evaluateLaunchPreflight(state, opts);
      const cli = buildOpenCli(
        opts,
        report.resolvedTarget.kind === "reuse" || report.resolvedTarget.kind === "already-open"
          ? report.resolvedTarget.session
          : null,
        dryRun,
      );

      if (dryRun) {
        return pushReceipt({
          command: opts.source ? "doc.open --plan" : "session.start --plan",
          cli,
          status: report.ready ? "plan" : "refused",
          code: report.ready
            ? undefined
            : report.issues.find((i) => i.severity === "blocker")?.code,
          summary: report.ready
            ? `Dry-run plan ready (${report.planSteps.length} steps): ${report.planSteps[0]}`
            : `Dry-run refused: ${report.issues.find((i) => i.severity === "blocker")?.headline ?? "Blocked"}`,
          detail: report.planSteps.join("\n"),
          actor: opts.startOwner === "pea" ? "pea" : "human",
          payloadJson: JSON.stringify(
            {
              plan: true,
              ready: report.ready,
              steps: report.planSteps,
              issues: report.issues.map((i) => ({
                severity: i.severity,
                code: i.code,
                headline: i.headline,
              })),
            },
            null,
            2,
          ),
        });
      }

      if (!report.ready) {
        const blocker = report.issues.find((i) => i.severity === "blocker")!;
        return pushReceipt({
          command: opts.source ? "instances.open" : "instances.start",
          cli,
          status: "refused",
          code: blocker.code,
          summary: `${blocker.headline}`,
          detail: blocker.detail,
          actor: opts.startOwner === "pea" ? "pea" : "human",
          payloadJson: JSON.stringify(
            { ok: false, code: blocker.code, detail: blocker.detail },
            null,
            2,
          ),
        });
      }

      if (report.resolvedTarget.kind === "already-open") {
        const { session, doc } = report.resolvedTarget;
        if (opts.reload) {
          setState((prev) => ({
            ...prev,
            sessions: prev.sessions.map((s) =>
              s.id !== session.id
                ? s
                : {
                    ...s,
                    documents: s.documents.map((d) =>
                      d.openId !== doc.openId
                        ? d
                        : {
                            ...d,
                            holdings: d.holdings
                              ? { ...d.holdings, centralChangesSinceSync: 0, observedAt: nowTime() }
                              : null,
                          },
                    ),
                  },
            ),
          }));
          return pushReceipt({
            command: "doc.open --reload",
            cli,
            status: "ok",
            summary: `Reloaded latest from central into ${doc.title} (${session.displayName})`,
            actor: "human",
            payloadJson: JSON.stringify(
              { ok: true, reloaded: doc.openId, session: session.id },
              null,
              2,
            ),
          });
        }
        setState((prev) => ({
          ...prev,
          sessions: prev.sessions.map((s) =>
            s.id !== session.id
              ? s
              : {
                  ...s,
                  documents: s.documents.map((d) => ({ ...d, isActive: d.openId === doc.openId })),
                },
          ),
        }));
        return pushReceipt({
          command: "session.focus",
          cli: `pe-revit doc focus --id ${session.id} --doc ${doc.openId}`,
          status: "ok",
          summary: `Focused ${doc.title} in ${session.displayName} (already open)`,
          actor: "human",
          payloadJson: JSON.stringify(
            { ok: true, focused: doc.openId, session: session.id },
            null,
            2,
          ),
        });
      }

      // Mutate state: either start a new session or reuse an existing one, and open doc if provided
      const docMeta = state.catalog.find((c) => norm(c.selector) === norm(opts.source)) ?? null;
      const newPid = 28000 + Math.floor(Math.random() * 9000);
      let targetSessionId: string;
      let targetSessionLabel: string;

      let createdSession: LiveSession | null = null;
      if (report.resolvedTarget.kind === "start") {
        const { year, owner, quarantine, id } = report.resolvedTarget;
        targetSessionId = id;
        targetSessionLabel = id;
        createdSession = {
          id,
          displayName: id,
          pid: newPid,
          year,
          owner,
          custody: "controlled",
          posture: owner === "pea" ? "background" : "foreground",
          payload: opts.devLane ? (opts.devSnapshot ? "snapshot" : "checkout") : "installed",
          quarantine,
          reloadCapable: opts.devLane && !opts.devSnapshot,
          health: "ready",
          worktreeOrRoot: opts.devLane
            ? "C:\\Users\\kaitp\\src\\Pe.Tools"
            : "C:\\Users\\kaitp\\AppData\\Local\\Positive Energy\\Pe.Tools",
          descriptorPath: `C:\\Users\\kaitp\\AppData\\Local\\pe-revit\\sessions\\${id}.json`,
          uptimeLabel: "just now",
          memoryMb: 1120,
          queuedOp: null,
          execution: { allowed: true, code: null, detail: null },
          dialog: null,
          documents: [],
          lastBuildStamp: opts.devLane ? "main@1893a46cb" : undefined,
        };
      } else if (report.resolvedTarget.kind === "reuse") {
        targetSessionId = report.resolvedTarget.session.id;
        targetSessionLabel = report.resolvedTarget.session.displayName;
      } else {
        return pushReceipt({
          command: "instances.open",
          cli,
          status: "refused",
          code: report.resolvedTarget.code,
          summary: report.resolvedTarget.detail,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: report.resolvedTarget.code }, null, 2),
        });
      }

      let createdDoc: OpenDocument | null = null;
      let createdAcq: PeaAcquisition | null = null;

      if (opts.source) {
        const isPea =
          (createdSession?.owner ?? state.sessions.find((s) => s.id === targetSessionId)?.owner) ===
          "pea";
        const openId = `${createdSession?.pid ?? state.sessions.find((s) => s.id === targetSessionId)?.pid ?? newPid}-${Math.random().toString(16).slice(2, 6)}`;
        const acqId = isPea ? `acq-${Math.random().toString(16).slice(2, 6)}` : undefined;
        const baseTitle = opts.isTemplate
          ? `Untitled_${opts.sourceTitle.replace(/\.(rte|rft)$/i, "")}${opts.sourceTitle.endsWith(".rft") ? ".rfa" : ".rvt"}`
          : opts.sourceTitle;

        createdDoc = {
          openId,
          key: `doc:open:${openId}`,
          title: isPea ? `${baseTitle} (Pea work copy)` : baseTitle,
          path: isPea
            ? `C:\\Users\\kaitp\\AppData\\Local\\Positive Energy\\Pe.Tools\\pea\\work\\${acqId}\\${baseTitle}`
            : opts.isTemplate
              ? `(unsaved from ${opts.sourceTitle})`
              : opts.source,
          selector: opts.source,
          persistence: opts.isTemplate
            ? "unsaved-template"
            : isPea || opts.detach
              ? "detached"
              : opts.isCloud
                ? "cloud"
                : "local",
          isActive: true,
          isFamily: docMeta?.isFamily ?? /\.(rfa|rft)$/i.test(opts.source),
          isWorkshared: opts.isTemplate ? false : (docMeta?.isWorkshared ?? opts.isCloud),
          isDetached: isPea || opts.detach,
          savedYear: opts.savedYear,
          isModified: opts.isTemplate,
          savedNotSynced: opts.isCloud && opts.unsynced === "keep" && !!docMeta?.unsyncedLocalCache,
          centralPath:
            opts.isCloud && !isPea && !opts.detach
              ? `ACC://${docMeta?.cloudLocation?.hub ?? "Cloud"}/${docMeta?.cloudLocation?.project ?? "Project"}/${baseTitle}`
              : null,
          missingLinks: opts.links === "allow" ? (docMeta?.missingLinks ?? []) : [],
          cloudMeta:
            opts.isCloud && docMeta?.cloudLocation && !isPea
              ? {
                  region: "US",
                  projectGuid: docMeta.cloudLocation.projectId.replace(/^b\./i, ""),
                  modelGuid: docMeta.cloudIdentityKey?.split(":")[2] ?? "0000",
                  hubName: docMeta.cloudLocation.hub,
                  projectName: docMeta.cloudLocation.project,
                  versionNumber: docMeta.cloudLocation.latestVersion,
                }
              : undefined,
          acquisitionId: acqId,
          holdings:
            opts.isWorkshared && !opts.isTemplate
              ? {
                  observedAt: nowTime(),
                  unsavedEdits: 0,
                  savedNotSynced:
                    opts.isCloud && opts.unsynced === "keep" && !!docMeta?.unsyncedLocalCache,
                  centralChangesSinceSync: 0,
                  ownedWorksets: [],
                  borrowedElements: [],
                  requesters: [],
                }
              : null,
        };

        if (isPea && acqId) {
          createdAcq = {
            id: acqId,
            sessionId: targetSessionId,
            sourceTitle: baseTitle,
            sourceSelector: opts.source,
            sourceKind: opts.isCloud ? "aps-cloud-version" : "local-copy",
            cloudVersionUrn: opts.cloudVersionUrn ?? undefined,
            baselinePath: `C:\\Users\\kaitp\\AppData\\Local\\Positive Energy\\Pe.Tools\\pea\\baseline\\${acqId}\\${baseTitle}`,
            workCopyPath: createdDoc.path,
            resultPath: `C:\\Users\\kaitp\\AppData\\Local\\Positive Energy\\Pe.Tools\\pea\\results\\${acqId}\\${baseTitle.replace(/\.(rvt|rfa)$/i, "_result.$1")}`,
            status: "working",
            workSummary: "Fresh Pea acquisition — baseline certified independent",
            changedCount: 0,
            uncomparedNotes: ["No edits recorded yet"],
            diffPreview: [],
            handedOverAt: null,
          };
          if (createdSession) createdSession = { ...createdSession, acquisitionId: acqId };
        }
      }

      setState((prev) => {
        const sessions = createdSession
          ? [
              ...prev.sessions,
              {
                ...createdSession,
                documents: createdDoc ? [createdDoc] : [],
              },
            ]
          : prev.sessions.map((s) => {
              if (s.id !== targetSessionId) return s;
              // Adopting observed session on first mutation!
              const adopted =
                s.custody === "observed"
                  ? {
                      ...s,
                      custody: "controlled" as const,
                      displayName: `revit-${String(s.year).slice(2)}-${s.pid}`,
                      descriptorPath: `C:\\Users\\kaitp\\AppData\\Local\\pe-revit\\sessions\\revit-${String(s.year).slice(2)}-${s.pid}.json`,
                    }
                  : s;
              return {
                ...adopted,
                documents: createdDoc
                  ? [...adopted.documents.map((d) => ({ ...d, isActive: false })), createdDoc]
                  : adopted.documents,
              };
            });

        return {
          ...prev,
          sessions,
          acquisitions: createdAcq ? [createdAcq, ...prev.acquisitions] : prev.acquisitions,
        };
      });

      return pushReceipt({
        command: opts.source ? "instances.open" : "instances.start",
        cli,
        status: "ok",
        summary: createdDoc
          ? `Opened ${createdDoc.title} in ${targetSessionLabel}${opts.upgrade ? " (upgraded in memory)" : ""}${opts.detach ? " (detached)" : ""}`
          : `Started Revit ${opts.startYear} session ${targetSessionLabel}`,
        actor: opts.startOwner === "pea" ? "pea" : "human",
        payloadJson: JSON.stringify(
          {
            ok: true,
            session: targetSessionId,
            openId: createdDoc?.openId ?? null,
            acquisition: createdAcq?.id ?? null,
            window: opts.windowMode,
            missingLinksReported: createdDoc?.missingLinks ?? [],
          },
          null,
          2,
        ),
      });
    },
    [state, pushReceipt],
  );

  const pressDialogButton = useCallback(
    (sessionId: string, buttonId: string) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      if (!session?.dialog) return;
      const btn = session.dialog.buttons.find((b) => b.id === buttonId);
      if (!btn) return;
      const dialog = session.dialog;
      const queuedDoc: OpenDocument | null = session.queuedOp?.includes("Campus_Central_Plant_R26")
        ? {
            openId: `${session.pid}-campus-26`,
            key: "doc:local:campus-26",
            title: "Campus_Central_Plant_R26.rvt",
            path: "C:\\Projects\\Campus\\Campus_Central_Plant_R26.rvt",
            selector: "C:\\Projects\\Campus\\Campus_Central_Plant_R26.rvt",
            persistence: "local",
            isActive: true,
            isFamily: false,
            isWorkshared: true,
            isDetached: false,
            savedYear: 2026,
            isModified: false,
            savedNotSynced: false,
            centralPath: "\\\\filesrv01\\Projects\\2026\\Campus\\Campus_Central_Plant_R26.rvt",
            missingLinks: [],
            holdings: {
              observedAt: nowTime(),
              unsavedEdits: 0,
              savedNotSynced: false,
              centralChangesSinceSync: 0,
              ownedWorksets: [],
              borrowedElements: [],
              requesters: [],
            },
          }
        : null;

      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId
            ? s
            : {
                ...s,
                health: "ready",
                dialog: null,
                queuedOp: null,
                documents: queuedDoc ? [...s.documents, queuedDoc] : s.documents,
              },
        ),
      }));

      pushReceipt({
        command: "instances.dialogs",
        cli: `pe-revit session dialogs --id ${session.id} --press "${btn.label}" --expect-dialog ${dialog.observationId} --lease lease-${session.pid}`,
        status: "ok",
        summary: `Pressed "${btn.label}" on "${dialog.title}" — ${session.displayName} is now ready${queuedDoc ? ` & opened ${queuedDoc.title}` : ""}`,
        detail:
          "Seat lease acquired & released cleanly; foregroundMoved: false (background window untouched).",
        actor: "human",
        payloadJson: JSON.stringify(
          {
            ok: true,
            pressed: btn.label,
            hwnd: dialog.hwnd,
            observationId: dialog.observationId,
            foregroundMoved: false,
            resumedOp: queuedDoc ? queuedDoc.title : null,
          },
          null,
          2,
        ),
      });
    },
    [state.sessions, pushReceipt],
  );

  const dismissDialog = useCallback(
    (sessionId: string) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      if (!session?.dialog) return;
      const dialog = session.dialog;
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId ? s : { ...s, health: "ready", dialog: null, queuedOp: null },
        ),
      }));
      pushReceipt({
        command: "instances.dialogs",
        cli: `pe-revit session dialogs --id ${session.id} --dismiss ${dialog.hwnd} --expect-dialog ${dialog.observationId}`,
        status: "ok",
        summary: `Dismissed "${dialog.title}" (${dialog.hwnd}) in ${session.displayName}`,
        detail: "foregroundMoved: false; queued operation cancelled cleanly.",
        actor: "human",
        payloadJson: JSON.stringify(
          { ok: true, dismissed: dialog.hwnd, foregroundMoved: false },
          null,
          2,
        ),
      });
    },
    [state.sessions, pushReceipt],
  );

  const saveDocument = useCallback(
    (
      sessionId: string,
      openId: string,
      to:
        | { kind: "self" }
        | { kind: "save-as"; out: string; worksets: "preserve" | "strip" }
        | { kind: "central"; comment: string; release: "none" | "all" },
    ) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      const doc = session?.documents.find((d) => d.openId === openId);
      if (!session || !doc) return;
      if (!session.execution.allowed) {
        pushReceipt({
          command: "instances.save",
          cli: `pe-revit doc save --id ${session.id} --doc ${openId}`,
          status: "refused",
          code: session.execution.code ?? "session.foreign-refused",
          summary: `Refused: ${session.execution.code}`,
          detail: session.execution.detail ?? undefined,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: session.execution.code }, null, 2),
        });
        return;
      }

      if (to.kind === "self") {
        setState((prev) => ({
          ...prev,
          sessions: prev.sessions.map((s) =>
            s.id !== sessionId
              ? s
              : {
                  ...s,
                  documents: s.documents.map((d) =>
                    d.openId !== openId
                      ? d
                      : {
                          ...d,
                          isModified: false,
                          savedNotSynced: d.isWorkshared && !d.isDetached ? true : d.savedNotSynced,
                          holdings: d.holdings
                            ? {
                                ...d.holdings,
                                unsavedEdits: 0,
                                savedNotSynced: d.isWorkshared && !d.isDetached,
                                observedAt: nowTime(),
                              }
                            : null,
                        },
                  ),
                },
          ),
        }));
        pushReceipt({
          command: "instances.save",
          cli: `pe-revit doc save --id ${session.id} --doc ${openId}`,
          status: "ok",
          summary: `Saved ${doc.title} in place${doc.persistence === "cloud" ? " (local cloud cache — sync to reach ACC)" : ""}`,
          actor: "human",
          payloadJson: JSON.stringify({ ok: true, kind: "self", openId }, null, 2),
        });
        return;
      }

      if (to.kind === "save-as") {
        const newTitle = to.out.split(/[\\/]/).pop() || to.out;
        setState((prev) => ({
          ...prev,
          sessions: prev.sessions.map((s) =>
            s.id !== sessionId
              ? s
              : {
                  ...s,
                  documents: s.documents.map((d) =>
                    d.openId !== openId
                      ? d
                      : {
                          ...d,
                          title: newTitle,
                          path: to.out,
                          selector: to.out,
                          persistence: to.worksets === "strip" ? "local" : "detached",
                          isWorkshared: to.worksets === "preserve" && d.isWorkshared,
                          isDetached: to.worksets === "preserve",
                          isModified: false,
                          savedNotSynced: false,
                          holdings: d.holdings
                            ? {
                                ...d.holdings,
                                unsavedEdits: 0,
                                savedNotSynced: false,
                                observedAt: nowTime(),
                              }
                            : null,
                        },
                  ),
                },
          ),
        }));
        pushReceipt({
          command: "instances.save",
          cli: `pe-revit doc save --id ${session.id} --doc ${openId} --out "${to.out}" --worksets ${to.worksets}`,
          status: "ok",
          summary: `Saved copy to ${newTitle} (worksets: ${to.worksets}; original untouched)`,
          actor: "human",
          payloadJson: JSON.stringify(
            { ok: true, kind: "save-as", out: to.out, worksets: to.worksets },
            null,
            2,
          ),
        });
        return;
      }

      // Sync with Central
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId
            ? s
            : {
                ...s,
                documents: s.documents.map((d) =>
                  d.openId !== openId
                    ? d
                    : {
                        ...d,
                        isModified: false,
                        savedNotSynced: false,
                        holdings: d.holdings
                          ? {
                              ...d.holdings,
                              unsavedEdits: 0,
                              savedNotSynced: false,
                              centralChangesSinceSync: 0,
                              borrowedElements:
                                to.release === "all" ? [] : d.holdings.borrowedElements,
                              ownedWorksets: to.release === "all" ? [] : d.holdings.ownedWorksets,
                              requesters: to.release === "all" ? [] : d.holdings.requesters,
                              observedAt: nowTime(),
                            }
                          : null,
                      },
                ),
              },
        ),
      }));
      pushReceipt({
        command: "instances.save",
        cli: `pe-revit doc save --id ${session.id} --doc ${openId} --central --release ${to.release}${to.comment ? ` --comment "${to.comment}"` : ""}`,
        status: "ok",
        summary: `Synchronized ${doc.title} with central (released: ${to.release})`,
        detail: to.comment ? `Comment: ${to.comment}` : undefined,
        actor: "human",
        payloadJson: JSON.stringify(
          { ok: true, kind: "central", openId, release: to.release, comment: to.comment },
          null,
          2,
        ),
      });
    },
    [state.sessions, pushReceipt],
  );

  const reloadDocument = useCallback(
    (sessionId: string, openId: string) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      const doc = session?.documents.find((d) => d.openId === openId);
      if (!session || !doc) return;
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId
            ? s
            : {
                ...s,
                documents: s.documents.map((d) =>
                  d.openId !== openId
                    ? d
                    : {
                        ...d,
                        holdings: d.holdings
                          ? { ...d.holdings, centralChangesSinceSync: 0, observedAt: nowTime() }
                          : null,
                      },
                ),
              },
        ),
      }));
      pushReceipt({
        command: "doc.open --reload",
        cli: `pe-revit doc open "${doc.openId}" --id ${session.id} --reload`,
        status: "ok",
        summary: `Reloaded latest central changes into ${doc.title} (local edits untouched)`,
        actor: "human",
        payloadJson: JSON.stringify({ ok: true, reloaded: openId }, null, 2),
      });
    },
    [state.sessions, pushReceipt],
  );

  const closeDocument = useCallback(
    (sessionId: string, openId: string, unsaved: "keep" | "discard", release: "none" | "all") => {
      const session = state.sessions.find((s) => s.id === sessionId);
      const doc = session?.documents.find((d) => d.openId === openId);
      if (!session || !doc) return;
      if (!session.execution.allowed) {
        pushReceipt({
          command: "instances.close",
          cli: `pe-revit doc close --id ${session.id} --doc ${openId} --unsaved ${unsaved}`,
          status: "refused",
          code: session.execution.code ?? "session.foreign-refused",
          summary: `Refused: ${session.execution.code}`,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: session.execution.code }, null, 2),
        });
        return;
      }
      if (unsaved === "keep" && doc.persistence === "unsaved-template") {
        pushReceipt({
          command: "instances.close",
          cli: `pe-revit doc close --id ${session.id} --doc ${openId} --unsaved keep`,
          status: "refused",
          code: "doc.cannot-save-in-place",
          summary: `Refused: ${doc.title} has never been saved — use Save As (--out) or choose Discard`,
          actor: "human",
          payloadJson: JSON.stringify(
            { ok: false, code: "doc.cannot-save-in-place", openId },
            null,
            2,
          ),
        });
        return;
      }
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId
            ? s
            : { ...s, documents: s.documents.filter((d) => d.openId !== openId) },
        ),
      }));
      pushReceipt({
        command: "instances.close",
        cli: `pe-revit doc close --id ${session.id} --doc ${openId} --unsaved ${unsaved}${doc.isWorkshared ? ` --release ${release}` : ""}`,
        status: "ok",
        summary: `Closed ${doc.title} (${unsaved === "keep" ? "saved first" : "discarded unsaved"}${doc.isWorkshared ? `, release: ${release}` : ""})`,
        actor: "human",
        payloadJson: JSON.stringify({ ok: true, closed: openId, unsaved, release }, null, 2),
      });
    },
    [state.sessions, pushReceipt],
  );

  const hotReloadSession = useCallback(
    (sessionId: string, restart: boolean) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      if (!session) return;
      if (!session.reloadCapable) {
        pushReceipt({
          command: "session.hr",
          cli: `pe-revit hr --id ${session.id}${restart ? " --restart" : ""}`,
          status: "refused",
          code: "session.hr-unsupported",
          summary: `Hot reload is only available on checkout dev sessions (${session.displayName} is ${session.payload})`,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: "session.hr-unsupported" }, null, 2),
        });
        return;
      }
      const stamp = `main@${Math.random().toString(16).slice(2, 9)}`;
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId
            ? s
            : { ...s, lastBuildStamp: stamp, uptimeLabel: restart ? "just now" : s.uptimeLabel },
        ),
      }));
      pushReceipt({
        command: "session.hr",
        cli: `pe-revit hr --id ${session.id}${restart ? " --restart" : ""}`,
        status: "ok",
        summary: restart
          ? `Cold-restarted ${session.displayName} at ${stamp} & reopened ${session.documents.length} docs`
          : `Hot-reloaded ${session.displayName} to ${stamp} (all ${session.documents.length} docs preserved)`,
        actor: "human",
        payloadJson: JSON.stringify(
          { ok: true, mode: restart ? "cold-restart" : "hot-apply", buildStamp: stamp },
          null,
          2,
        ),
      });
    },
    [state.sessions, pushReceipt],
  );

  const resetSession = useCallback(
    (sessionId: string, unsaved: "keep" | "discard", release: "none" | "all", restart: boolean) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      if (!session) return;
      if (!session.execution.allowed) {
        pushReceipt({
          command: "instances.reset",
          cli: `pe-revit session reset --id ${session.id} --unsaved ${unsaved}`,
          status: "refused",
          code: session.execution.code ?? "session.foreign-refused",
          summary: `Refused: ${session.execution.code}`,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: session.execution.code }, null, 2),
        });
        return;
      }
      const unsaveable =
        unsaved === "keep"
          ? session.documents.filter((d) => d.persistence === "unsaved-template")
          : [];
      if (unsaveable.length > 0) {
        pushReceipt({
          command: "instances.reset",
          cli: `pe-revit session reset --id ${session.id} --unsaved keep`,
          status: "refused",
          code: "session.reset-unsaved-open",
          summary: `Reset refused under keep: ${unsaveable.map((d) => d.title).join(", ")} cannot save in place`,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: "session.reset-unsaved-open" }, null, 2),
        });
        return;
      }
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.map((s) =>
          s.id !== sessionId
            ? s
            : {
                ...s,
                health: "ready",
                dialog: null,
                queuedOp: null,
                documents: restart ? s.documents.map((d) => ({ ...d, isModified: false })) : [],
                uptimeLabel: restart ? "just now" : s.uptimeLabel,
              },
        ),
      }));
      pushReceipt({
        command: "instances.reset",
        cli: `pe-revit session reset --id ${session.id} --unsaved ${unsaved} --release ${release}${restart ? " --restart" : ""}`,
        status: "ok",
        summary: `Reset ${session.displayName} (dialogs cleared, unsaved: ${unsaved}${restart ? ", restarted" : ""})`,
        actor: "human",
        payloadJson: JSON.stringify(
          { ok: true, session: session.id, unsaved, release, restart },
          null,
          2,
        ),
      });
    },
    [state.sessions, pushReceipt],
  );

  const stopSession = useCallback(
    (sessionId: string, unsaved: "keep" | "discard", force: boolean) => {
      const session = state.sessions.find((s) => s.id === sessionId);
      if (!session) return;
      if (!session.execution.allowed) {
        pushReceipt({
          command: "instances.stop",
          cli: `pe-revit stop --id ${session.id} --unsaved ${unsaved}`,
          status: "refused",
          code: session.execution.code ?? "session.foreign-refused",
          summary: `Refused: ${session.execution.code}`,
          actor: "human",
          payloadJson: JSON.stringify({ ok: false, code: session.execution.code }, null, 2),
        });
        return;
      }
      if (session.dialog && unsaved === "keep") {
        pushReceipt({
          command: "instances.stop",
          cli: `pe-revit stop --id ${session.id} --unsaved keep`,
          status: "refused",
          code: "session.modal-blocks-keep",
          summary: `Refused: modal "${session.dialog.title}" blocks safe save. Use Reset or Dismiss first, or choose Discard.`,
          actor: "human",
          payloadJson: JSON.stringify(
            { ok: false, code: "session.modal-blocks-keep", hwnd: session.dialog.hwnd },
            null,
            2,
          ),
        });
        return;
      }
      setState((prev) => ({
        ...prev,
        sessions: prev.sessions.filter((s) => s.id !== sessionId),
        acquisitions: prev.acquisitions.filter((a) => a.sessionId !== sessionId),
      }));
      pushReceipt({
        command: "instances.stop",
        cli: `pe-revit stop --id ${session.id} --unsaved ${unsaved}${force ? " --force" : ""}`,
        status: "ok",
        summary: `Stopped ${session.displayName} (PID ${session.pid}; save leg: ${unsaved === "keep" ? "ok" : "discarded"})`,
        actor: "human",
        payloadJson: JSON.stringify(
          { ok: true, stopped: session.id, pid: session.pid, unsaved, force },
          null,
          2,
        ),
      });
    },
    [state.sessions, pushReceipt],
  );

  const handoverAcquisition = useCallback(
    (acquisitionId: string) => {
      const acq = state.acquisitions.find((a) => a.id === acquisitionId);
      if (!acq) return;
      setState((prev) => ({
        ...prev,
        acquisitions: prev.acquisitions.map((a) =>
          a.id !== acquisitionId ? a : { ...a, status: "handed-over", handedOverAt: nowTime() },
        ),
        sessions: prev.sessions.map((s) =>
          s.id !== acq.sessionId
            ? s
            : { ...s, documents: s.documents.map((d) => ({ ...d, isModified: false })) },
        ),
      }));
      pushReceipt({
        command: "instances.handover",
        cli: `pe-revit acquisition handover --id ${acq.id}`,
        status: "ok",
        summary: `Handed over ${acq.id}: saved result artifact + diff plan (${acq.changedCount} changes vs baseline; never synced to central)`,
        detail: `Result: ${acq.resultPath}`,
        actor: "pea",
        payloadJson: JSON.stringify(
          {
            ok: true,
            acquisition: acq.id,
            resultPath: acq.resultPath,
            baselinePath: acq.baselinePath,
            changedCount: acq.changedCount,
            centralTouched: false,
          },
          null,
          2,
        ),
      });
    },
    [state.acquisitions, pushReceipt],
  );

  const cleanupAcquisition = useCallback(
    (acquisitionId: string, unsaved: "keep" | "discard") => {
      const acq = state.acquisitions.find((a) => a.id === acquisitionId);
      if (!acq) return;
      if (unsaved === "keep" && acq.status !== "handed-over" && acq.changedCount > 0) {
        pushReceipt({
          command: "instances.cleanup",
          cli: `pe-revit acquisition cleanup --id ${acq.id} --unsaved keep`,
          status: "refused",
          code: "acquisition.unhanded-changes",
          summary: `Cleanup refused under keep: ${acq.id} has ${acq.changedCount} changes not yet handed over. Run Handover first or choose Discard.`,
          actor: "human",
          payloadJson: JSON.stringify(
            { ok: false, code: "acquisition.unhanded-changes", acquisition: acq.id },
            null,
            2,
          ),
        });
        return;
      }
      setState((prev) => ({
        ...prev,
        acquisitions: prev.acquisitions.filter((a) => a.id !== acquisitionId),
        sessions: prev.sessions.filter((s) => s.id !== acq.sessionId),
      }));
      pushReceipt({
        command: "instances.cleanup",
        cli: `pe-revit acquisition cleanup --id ${acq.id} --unsaved ${unsaved}`,
        status: "ok",
        summary: `Cleaned up ${acq.id}: closed work copy, stopped ${acq.sessionId}, kept handover result & baseline`,
        actor: "human",
        payloadJson: JSON.stringify(
          { ok: true, cleaned: acq.id, keptResult: acq.status === "handed-over", unsaved },
          null,
          2,
        ),
      });
    },
    [state.acquisitions, pushReceipt],
  );

  const resetDemoWorld = useCallback(() => {
    setState(createInitialWorkstation());
    setLastOutcome({ kind: "ok", text: "Demo workstation state restored to initial snapshot." });
  }, []);

  return {
    state,
    lastOutcome,
    runOpenOrStart,
    pressDialogButton,
    dismissDialog,
    saveDocument,
    reloadDocument,
    closeDocument,
    hotReloadSession,
    resetSession,
    stopSession,
    handoverAcquisition,
    cleanupAcquisition,
    resetDemoWorld,
  };
}

export type OpenNeonWorld = ReturnType<typeof useOpenNeonWorld>;
