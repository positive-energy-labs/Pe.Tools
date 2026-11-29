import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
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
import {
  setHostSetupWorkNotice,
  useAgentSettings,
  useOfferedModelsReading,
} from "./agent-settings";
import { ProviderSignInFlow } from "./provider-parts";
import {
  isProviderSigningIn,
  parseSetupGatewayUrl,
  peaReadiness,
  readGatewayState,
  visibleProviders,
  type OfferedModel,
} from "./provider-model";
import {
  STEP_RETRY_SHORT,
  apiKeyVarName,
  buildInitialSteps,
  defaultSetupEngineId,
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
  children: (state: { readonly noEngine: boolean }) => ReactNode;
}) {
  const { snapshot, error, hostWorkNotice, apply, refresh } = useAgentSettings(remote);
  const { state: modelsState, models } = useOfferedModelsReading(remote);

  if (!remote) return children({ noEngine: false });
  const readiness = peaReadiness(snapshot, { modelsState, models, settingsError: error });
  if (!allowSetup) return children({ noEngine: readiness === "setup" });
  if (readiness === "ready") return children({ noEngine: false });
  if (readiness === "checking" || !snapshot || !snapshot.providers) {
    return (
      <div className="pointer-events-auto">
        <ComposerFrame>
          <div
            className="dl-composer-box flex min-h-20 items-center px-3"
            data-surface="artifact"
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
      models={models}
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
  models,
  disabled,
  initialHostNotice = null,
  onHostWorkLeftRunning,
  apply,
  refresh,
}: {
  snapshot: AgentSettingsSnapshot;
  models?: readonly OfferedModel[];
  disabled: boolean;
  initialHostNotice?: string | null;
  onHostWorkLeftRunning?: (notice: string) => void;
  apply: (act: AgentSettingsAct, signal?: AbortSignal) => Promise<AgentSettingsSnapshot>;
  refresh: (signal?: AbortSignal) => Promise<AgentSettingsSnapshot | null | undefined>;
}) {
  const gateway = useMemo(() => readGatewayState(snapshot), [snapshot]);
  const providers = useMemo(() => visibleProviders(snapshot), [snapshot]);
  const selectableEngines = useMemo(() => {
    const known = providers.filter((p) => p.id === "codex" || p.id === "pea-claude");
    return known.length > 0 ? known : providers;
  }, [providers]);

  const [path, setPath] = useState<SetupPath>(() =>
    gateway.configured ? "gateway" : "subscription",
  );
  const [engineId, setEngineId] = useState<string>(() => defaultSetupEngineId(snapshot));
  const [gatewayDraft, setGatewayDraft] = useState<string>(
    () => gateway.configured || gateway.applied,
  );
  const [keyDraft, setKeyDraft] = useState<{
    readonly instanceId: string;
    readonly value: string;
  } | null>(null);
  const [replacingKey, setReplacingKey] = useState(false);
  const [running, setRunning] = useState(false);
  const [runSteps, setRunSteps] = useState<readonly SetupStepStatus[] | null>(null);
  const [failedStep, setFailedStep] = useState<SetupStepId | null>(null);
  const [footError, setFootError] = useState<string | null>(null);
  const [footNotice, setFootNotice] = useState<string | null>(initialHostNotice);
  const [ownInstall, setOwnInstall] = useState<{
    readonly instanceId: string;
    readonly operationId: string;
  } | null>(null);
  const [cancellingInstall, setCancellingInstall] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const admittedWorkRef = useRef<AdmittedHostWork | null>(null);
  const onLeftRunningRef = useRef(onHostWorkLeftRunning);
  onLeftRunningRef.current = onHostWorkLeftRunning;
  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const modelsRef = useRef(models);
  modelsRef.current = models;

  const targetEngineId =
    path === "gateway" ? (providers.find((p) => p.id === "codex")?.id ?? engineId) : engineId;
  const activeProvider = findProvider(snapshot, targetEngineId);
  const activeEngineName = engineDisplayName(snapshot, targetEngineId);
  const apiKey = keyDraft?.instanceId === targetEngineId ? keyDraft.value : "";
  const keySaved = hasSavedApiKey(activeProvider);

  const clearKeyDraft = () => {
    setKeyDraft(null);
    setReplacingKey(false);
    if (keyInputRef.current) keyInputRef.current.value = "";
  };

  useEffect(() => {
    setKeyDraft(null);
    setReplacingKey(false);
  }, [path, targetEngineId]);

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

  const effectiveGateway = (
    gateway.firm && !gatewayDraft.trim() ? gateway.firm : gatewayDraft
  ).trim();
  const config = useMemo(
    () => ({
      path,
      instanceId: targetEngineId,
      gatewayUrl: path === "gateway" ? effectiveGateway : "",
      apiKey,
      allowReplaceKey: replacingKey,
    }),
    [path, targetEngineId, effectiveGateway, apiKey, replacingKey],
  );

  const idleSteps = useMemo(
    () => buildInitialSteps(snapshot, config, models),
    [snapshot, config, models],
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

  const primaryRefusal = disabled
    ? "Host unavailable."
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
      const outcome = await runSetupSteps(snapshot, runConfig, {
        act: apply,
        read: refresh,
        readModels: () => modelsRef.current,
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
            setKeyDraft({ instanceId: targetEngineId, value: "" });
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
            setKeyDraft({ instanceId: targetEngineId, value: event.target.value });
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
                  value={targetEngineId}
                  onChange={(next) => {
                    if (next === targetEngineId) return;
                    setEngineId(next);
                    resetRun(running);
                  }}
                  options={selectableEngines.map((row) => ({
                    value: row.id,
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
                label={primaryLabel}
                busy={running}
                refusal={primaryRefusal}
                onClick={() => void startSetup()}
              >
                {primaryLabel}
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
