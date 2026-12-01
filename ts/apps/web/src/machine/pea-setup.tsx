import { laneRefusal, useLaneReading } from "#/host/agent-lanes";
import type { Lane } from "@pe/agent-contracts/pea-session";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import {
  type AgentSettingsAct,
  type AgentSettingsSnapshot,
  type ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import { ArtifactFrame } from "@pe/kit/lang/artifact-frame";
import { Button } from "@pe/kit/lang/button";
import { Tag } from "@pe/kit/lang/chip";
import { Input } from "@pe/kit/lang/input";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { OutcomeLine, StepMark } from "@pe/kit/lang/outcome";
import { Row } from "@pe/kit/lang/row";
import { Switcher } from "@pe/kit/lang/switcher";
import { ComposerFrame } from "#/components/lang/conversation";
import { ProviderMark } from "#/components/lang/provider-mark";
import { setHostSetupWorkNotice, useAgentSettings } from "./agent-settings";
import { LaneRepair } from "./provider-repair";
import { ProviderSignInFlow } from "./provider-parts";
import {
  isProviderSigningIn,
  parseSetupGatewayUrl,
  laneActLabel,
  laneForProvider,
  readGatewayState,
} from "./provider-model";
import {
  STEP_RETRY_SHORT,
  apiKeyVarName,
  buildInitialSteps,
  defaultSetupEngine,
  engineDisplayName,
  findProvider,
  hasSavedApiKey,
  runSetupSteps,
  type AdmittedHostWork,
  type SetupPath,
  type SetupStepId,
  type SetupStepStatus,
} from "./setup-runner";

const PATH_OPTIONS: readonly { readonly id: SetupPath; readonly label: string }[] = [
  { id: "gateway", label: "Firm gateway" },
  { id: "subscription", label: "My subscription" },
  { id: "personal-key", label: "My key" },
];

function pathLabel(path: SetupPath): string {
  return PATH_OPTIONS.find((item) => item.id === path)?.label ?? "Firm gateway";
}

function hostWorkStillRunningMessage(work: AdmittedHostWork): string {
  return work.kind === "install"
    ? `${work.engineName} installation is still running on the host.`
    : `${work.engineName} sign-in is still waiting on the host.`;
}

/**
 * Takes the composer's slot in Chat only on a fresh draft with no thread when no engine can answer.
 * Existing threads, running threads, and pending or recoverable sends always keep the composer and
 * receive `noEngine: true` so the composer's own refusal announces setup is needed.
 */
export function PeaComposerSlot({
  remote,
  allowSetup,
  children,
}: {
  remote: boolean;
  allowSetup: boolean;
  children: () => ReactNode;
}) {
  const { snapshot, error, hostWorkNotice, apply, refresh } = useAgentSettings(remote);
  const reading = useLaneReading(remote);
  const lanes = reading.state === "ready" ? reading.observation?.lanes : undefined;

  if (!remote) return children();
  const ready = lanes?.some(({ state }) => state.is === "ready");
  const checking =
    reading.state === "loading" || lanes?.every(({ state }) => state.is === "checking");
  if (!allowSetup) return children();
  if (ready) return children();
  if (checking || !snapshot || !snapshot.providers) {
    return (
      <div className="pointer-events-auto">
        <ComposerFrame>
          <div
            className="dl-composer-box flex min-h-20 items-center px-3"
            role="status"
            aria-label="Checking Pea engines"
            aria-busy="true"
          >
            <OutcomeLine kind="busy" label="Checking engines…" />
          </div>
          <div className="h-(--item-h)" aria-hidden />
        </ComposerFrame>
      </div>
    );
  }

  return (
    <PeaSetupFrame
      snapshot={snapshot}
      lanes={lanes}
      disabled={error}
      initialHostNotice={hostWorkNotice}
      onHostWorkLeftRunning={(notice) => setHostSetupWorkNotice(notice)}
      apply={apply}
      refresh={refresh}
    />
  );
}

export function PeaSetupFrame({
  snapshot,
  lanes,
  disabled,
  initialHostNotice = null,
  onHostWorkLeftRunning,
  apply,
  refresh,
}: {
  snapshot: AgentSettingsSnapshot;
  lanes?: readonly Lane[];
  disabled: boolean;
  initialHostNotice?: string | null;
  onHostWorkLeftRunning?: (notice: string) => void;
  apply: (act: AgentSettingsAct, signal?: AbortSignal) => Promise<AgentSettingsSnapshot>;
  refresh: (signal?: AbortSignal) => Promise<AgentSettingsSnapshot | null | undefined>;
}) {
  const gateway = useMemo(() => readGatewayState(snapshot), [snapshot]);
  const selectableEngines = useMemo(() => {
    return (["codex", "claude"] as const).flatMap((engine) => {
      const provider = findProvider(snapshot, engine);
      return provider ? [provider] : [];
    });
  }, [snapshot]);

  const [engine, setEngine] = useState<Lane["engine"]>(() => defaultSetupEngine(snapshot));
  const [path, setPath] = useState<SetupPath>(() => {
    const initial = laneForProvider(findProvider(snapshot, engine), lanes)?.state;
    if (initial?.is === "needs" && initial.act === "add-key") return "personal-key";
    return gateway.configured ? "gateway" : "subscription";
  });
  const [gatewayDraft, setGatewayDraft] = useState<string>(
    () => gateway.configured || gateway.applied,
  );
  const [keyDraft, setKeyDraft] = useState<{
    readonly engine: Lane["engine"];
    readonly value: string;
  } | null>(null);
  const [replacingKey, setReplacingKey] = useState(false);
  const [running, setRunning] = useState(false);
  const [runSteps, setRunSteps] = useState<readonly SetupStepStatus[] | null>(null);
  const [failedStep, setFailedStep] = useState<SetupStepId | null>(null);
  const [footError, setFootError] = useState<string | null>(null);
  const [footNotice, setFootNotice] = useState<string | null>(initialHostNotice);
  const [ownInstall, setOwnInstall] = useState<{
    readonly instanceId: ProviderReading["id"];
    readonly operationId: string;
  } | null>(null);
  const [cancellingInstall, setCancellingInstall] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const admittedWorkRef = useRef<AdmittedHostWork | null>(null);
  const onLeftRunningRef = useRef(onHostWorkLeftRunning);
  onLeftRunningRef.current = onHostWorkLeftRunning;
  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const lanesRef = useRef(lanes);
  lanesRef.current = lanes;

  const targetEngine = path === "gateway" && findProvider(snapshot, "codex") ? "codex" : engine;
  const effectiveGateway = (
    gateway.firm && !gatewayDraft.trim() ? gateway.firm : gatewayDraft
  ).trim();
  const activeProvider = findProvider(
    snapshot,
    targetEngine,
    path,
    parseSetupGatewayUrl(effectiveGateway) ?? "",
  );
  const state = laneForProvider(activeProvider, lanes)?.state;
  const need = state?.is === "needs" ? state : undefined;
  const needs = (lanes ?? []).filter(({ state }) => state.is === "needs");
  const orderedNeeds = [
    ...needs.filter(({ id }) => id === activeProvider?.id),
    ...needs.filter(({ id }) => id !== activeProvider?.id),
  ];
  const activeEngineName = engineDisplayName(snapshot, targetEngine);
  const apiKey = keyDraft?.engine === targetEngine ? keyDraft.value : "";
  const keySaved = hasSavedApiKey(activeProvider);

  const clearKeyDraft = () => {
    setKeyDraft(null);
    setReplacingKey(false);
    if (keyInputRef.current) keyInputRef.current.value = "";
  };

  useEffect(() => {
    setKeyDraft(null);
    setReplacingKey(false);
  }, [path, targetEngine]);

  useEffect(() => {
    return () => {
      if (abortRef.current && admittedWorkRef.current) {
        const notice = hostWorkStillRunningMessage(admittedWorkRef.current);
        onLeftRunningRef.current?.(notice);
      }
      abortRef.current?.abort();
      if (keyInputRef.current) keyInputRef.current.value = "";
    };
  }, []);

  const config = useMemo(
    () => ({
      path,
      engine: targetEngine,
      gatewayUrl: path === "gateway" ? effectiveGateway : "",
      apiKey,
      allowReplaceKey: replacingKey,
    }),
    [path, targetEngine, effectiveGateway, apiKey, replacingKey],
  );

  const idleSteps = useMemo(
    () => buildInitialSteps(snapshot, config, lanes),
    [snapshot, config, lanes],
  );
  const steps = runSteps ?? idleSteps;

  const isGateway = path === "gateway";
  const gatewayMissing = isGateway && !effectiveGateway;
  const gatewayInvalid =
    isGateway && Boolean(effectiveGateway) && !parseSetupGatewayUrl(effectiveGateway);
  const keyMissing = path === "personal-key" && !apiKey.trim() && (!keySaved || replacingKey);

  const primaryLabel = failedStep
    ? `Retry ${STEP_RETRY_SHORT[failedStep]}`
    : isGateway
      ? "Connect"
      : `Set up ${activeEngineName}`;

  const repairAct =
    need?.act === "install" ||
    (need?.act === "sign-in" && path === "subscription") ||
    (need?.act === "add-key" && path === "personal-key") ||
    need?.act === "check-again" ||
    (need?.act === "fix-gateway" && path === "gateway")
      ? need.act
      : undefined;
  const actionLabel = repairAct ? laneActLabel[repairAct] : primaryLabel;
  const primaryRefusal = disabled
    ? "Host unavailable."
    : repairAct === "check-again"
      ? null
      : gatewayMissing
        ? "Enter a gateway URL to connect through a firm gateway."
        : gatewayInvalid
          ? "Enter a full https:// gateway address."
          : keyMissing
            ? "Enter an API key to continue."
            : null;

  const resetRun = (reportLeftRunning = false) => {
    const leftWork = reportLeftRunning ? admittedWorkRef.current : null;
    admittedWorkRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    runningRef.current = false;
    clearKeyDraft();
    setRunning(false);
    setOwnInstall(null);
    setCancellingInstall(false);
    setRunSteps(null);
    setFailedStep(null);
    setFootError(null);
    if (leftWork) {
      const notice = hostWorkStillRunningMessage(leftWork);
      setFootNotice(notice);
      onLeftRunningRef.current?.(notice);
    }
  };

  const cancelOwnInstall = async () => {
    if (!ownInstall || cancellingInstall) return;
    setCancellingInstall(true);
    setFootError(null);
    try {
      await apply({
        kind: "cancel-install",
        instanceId: ownInstall.instanceId,
        operationId: ownInstall.operationId,
      });
      resetRun();
    } catch (caught) {
      setCancellingInstall(false);
      setFootError(caught instanceof Error ? caught.message : "Could not cancel installation.");
    }
  };

  const startSetup = async () => {
    if (runningRef.current || running || disabled) return;
    runningRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    admittedWorkRef.current = null;
    setRunning(true);
    setOwnInstall(null);
    setCancellingInstall(false);
    setFailedStep(null);
    setFootError(null);
    setFootNotice(null);
    const runConfig = config;

    try {
      if (repairAct === "check-again" && activeProvider) {
        await apply({ kind: "check-again", instanceId: activeProvider.id }, controller.signal);
        return;
      }
      const outcome = await runSetupSteps(snapshot, runConfig, {
        act: apply,
        read: refresh,
        readLanes: () => lanesRef.current,
        onSteps: (next) => {
          if (!controller.signal.aborted) setRunSteps(next);
        },
        onKeyWriteSettled: clearKeyDraft,
        onHostWork: (work) => {
          if (controller.signal.aborted) return;
          admittedWorkRef.current = work;
          if (work?.kind === "install" && work.startedByThisRun && work.operationId) {
            setOwnInstall({ instanceId: work.instanceId, operationId: work.operationId });
          } else {
            setOwnInstall(null);
          }
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      admittedWorkRef.current = null;
      setOwnInstall(null);
      if (outcome.ok) {
        if (runConfig.path === "personal-key") clearKeyDraft();
      } else if ("failedStep" in outcome) {
        setFailedStep(outcome.failedStep);
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        admittedWorkRef.current = null;
        setOwnInstall(null);
        const raw = caught instanceof Error ? caught.message : "Setup could not finish.";
        const trimmedKey = runConfig.apiKey.trim();
        setFootError(trimmedKey && raw.includes(trimmedKey) ? "Setup could not finish." : raw);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        runningRef.current = false;
        setOwnInstall(null);
        setCancellingInstall(false);
        setRunning(false);
      }
    }
  };

  const activeSignIn =
    path === "subscription" && activeProvider && isProviderSigningIn(activeProvider)
      ? activeProvider.signIn
      : undefined;

  const gatewayField = (
    <Input
      aria-label="Gateway URL"
      face="mono"
      placeholder="https://aperture.example.ts.net"
      value={gatewayDraft}
      disabled={running}
      onChange={(event) => {
        setGatewayDraft(event.target.value);
        if (failedStep) setFailedStep(null);
        setRunSteps(null);
      }}
    />
  );

  const keyField =
    keySaved && !replacingKey ? (
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate t-small text-ink-2">
          {`${apiKeyVarName(activeProvider)} saved`}
        </span>
        <Button
          kind="quiet"
          label="Replace key"
          refusal={running ? "Setup is running." : undefined}
          onClick={() => {
            setReplacingKey(true);
            setKeyDraft({ engine: targetEngine, value: "" });
            if (failedStep) setFailedStep(null);
            setRunSteps(null);
          }}
        >
          Replace key
        </Button>
      </div>
    ) : (
      <div className="flex min-w-0 items-center gap-1">
        <Input
          ref={keyInputRef}
          type="password"
          aria-label={`${activeEngineName} API key`}
          face="mono"
          autoComplete="off"
          placeholder={apiKeyVarName(activeProvider)}
          value={apiKey}
          disabled={running}
          onChange={(event) => {
            setKeyDraft({ engine: targetEngine, value: event.target.value });
            if (failedStep) setFailedStep(null);
            setRunSteps(null);
          }}
        />
        {keySaved ? (
          <Button
            kind="quiet"
            label="Keep saved key"
            refusal={running ? "Setup is running." : undefined}
            onClick={() => {
              clearKeyDraft();
              if (failedStep) setFailedStep(null);
              setRunSteps(null);
            }}
          >
            Keep saved
          </Button>
        ) : null}
      </div>
    );

  return (
    <div className="pointer-events-auto">
      <ComposerFrame>
        <ArtifactFrame
          label="Pea setup"
          headFit="wrap"
          head={
            <>
              <ProviderMark harness="pea" aria-hidden />
              <Tag>Pea setup</Tag>
            </>
          }
          headTrail={
            <>
              {!isGateway && selectableEngines.length > 1 ? (
                <Switcher<string>
                  ariaLabel="Engine"
                  value={targetEngine}
                  onChange={(next) => {
                    if (next === targetEngine) return;
                    if (next === "codex" || next === "claude") setEngine(next);
                    resetRun(running);
                  }}
                  options={selectableEngines.map((row) => ({
                    value: row.mark ?? row.driver,
                    label: row.displayName,
                    title: row.displayName,
                  }))}
                />
              ) : null}
              <ListPopup<{ readonly id: SetupPath; readonly label: string }>
                anchor="trigger"
                face="inline"
                side="top"
                aria-label="Setup path"
                triggerLabel="Change setup path"
                trigger={pathLabel(path)}
                items={PATH_OPTIONS}
                keyOf={(item) => item.id}
                labelOf={(item) => item.label}
                selected={[path]}
                row={(item) => ({
                  label: item.label,
                  meta: item.id === "gateway" && gateway.host ? gateway.host : undefined,
                })}
                empty="No paths"
                onPick={(item) => {
                  if (item.id === path) return;
                  setPath(item.id);
                  resetRun(running);
                }}
              />
            </>
          }
          foot={
            <>
              <Button
                kind="commit"
                icon={failedStep ? RefreshCw : ArrowRight}
                label={actionLabel}
                busy={running}
                refusal={primaryRefusal}
                onClick={() => void startSetup()}
              >
                {actionLabel}
              </Button>
              <span className="flex min-h-(--control-h) min-w-0 flex-1 items-center gap-1">
                {running && ownInstall ? (
                  <Button
                    kind="quiet"
                    label="Cancel installation"
                    busy={cancellingInstall}
                    onClick={() => void cancelOwnInstall()}
                  >
                    Cancel
                  </Button>
                ) : null}
                {footError ? (
                  <OutcomeLine kind="error" label="Setup refused" says={footError} />
                ) : footNotice ? (
                  <OutcomeLine kind="advisory" label={footNotice} />
                ) : null}
              </span>
            </>
          }
        >
          {orderedNeeds.length ? (
            <div className="hairline-rows" role="group" aria-label="Engines that need attention">
              {orderedNeeds.map((lane) => (
                <Row
                  key={lane.id}
                  label={lane.label}
                  band={<p className="m-0 px-3 pb-1 t-small text-ink-2">{laneRefusal(lane)}</p>}
                  aside={
                    lane.id === activeProvider?.id && repairAct ? undefined : (
                      <LaneRepair lane={lane} />
                    )
                  }
                />
              ))}
            </div>
          ) : null}
          <div className="hairline-rows" role="group" aria-label="Setup steps">
            {steps.map((step) => {
              const field =
                step.id === "route" && isGateway && !gateway.firm ? (
                  gatewayField
                ) : step.id === "credential" && path === "personal-key" ? (
                  keyField
                ) : step.id === "credential" && activeSignIn && activeProvider ? (
                  <ProviderSignInFlow
                    key={activeSignIn.flowId}
                    instanceId={activeProvider.id}
                    state={activeSignIn}
                    locked={disabled}
                    save={async (act) => {
                      try {
                        await apply(act);
                        return true;
                      } catch {
                        return false;
                      }
                    }}
                  />
                ) : undefined;
              return (
                <div key={step.id}>
                  <Row
                    lead={<StepMark state={step.state} />}
                    label={step.label}
                    meta={
                      step.fact ? (
                        <span data-tone={step.state === "error" ? "caution" : undefined}>
                          {step.fact}
                        </span>
                      ) : undefined
                    }
                    pending={step.state === "busy"}
                    failed={step.state === "error"}
                  />
                  {field ? <div className="px-(--item-mark-pad-x) pb-1">{field}</div> : null}
                </div>
              );
            })}
          </div>
        </ArtifactFrame>
      </ComposerFrame>
    </div>
  );
}
