import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Schema } from "effect";
import { ArrowRight, RefreshCw } from "lucide-react";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { AgentModels } from "@pe/agent-contracts/pea-session";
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
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";
import { useAgentSettings } from "./agent-settings";
import { ProviderSignInFlow } from "./provider-parts";
import {
  canAnyEngineAnswer,
  isProviderInstalling,
  isProviderSigningIn,
  readGatewayState,
  visibleProviders,
  type OfferedModel,
} from "./provider-model";
import {
  STEP_RETRY_SHORT,
  buildInitialSteps,
  defaultSetupEngineId,
  engineDisplayName,
  findProvider,
  runSetupSteps,
  type SetupPath,
  type SetupStepId,
  type SetupStepStatus,
} from "./setup-runner";

const MODELS_REQUEST = { kind: "agent-models" } as const;
const decodeModels = Schema.decodeUnknownOption(AgentModels);

const PATH_OPTIONS: readonly { readonly id: SetupPath; readonly label: string }[] = [
  { id: "gateway", label: "Firm gateway" },
  { id: "subscription", label: "My subscription" },
  { id: "personal-key", label: "My key" },
];

function pathLabel(path: SetupPath): string {
  return PATH_OPTIONS.find((item) => item.id === path)?.label ?? "Firm gateway";
}

function useOfferedModels(remote: boolean): readonly OfferedModel[] | undefined {
  const { reading } = useEnvironmentReading(remote ? MODELS_REQUEST : null);
  const observed = previousOf(reading);
  if (!remote || observed === undefined) return undefined;
  const decoded = decodeModels(observed);
  return decoded._tag === "Some" ? decoded.value.models : undefined;
}

/**
 * Takes the composer's slot in Chat when no engine can answer.
 * Once any engine becomes ready (installed, runnable credential, offered model), yields back to
 * the composer in place with no reload.
 */
export function PeaComposerSlot({ remote, children }: { remote: boolean; children: ReactNode }) {
  const { snapshot, error, apply, refresh } = useAgentSettings(remote);
  const models = useOfferedModels(remote);

  if (!remote) return children;
  if (!snapshot || !snapshot.providers) return children;
  if (canAnyEngineAnswer(snapshot, models)) return children;

  return (
    <PeaSetupFrame
      snapshot={snapshot}
      models={models}
      disabled={error}
      apply={apply}
      refresh={refresh}
    />
  );
}

export function PeaSetupFrame({
  snapshot,
  models,
  disabled,
  apply,
  refresh,
}: {
  snapshot: AgentSettingsSnapshot;
  models?: readonly OfferedModel[];
  disabled: boolean;
  apply: (act: AgentSettingsAct) => Promise<AgentSettingsSnapshot>;
  refresh: () => Promise<AgentSettingsSnapshot | null | undefined>;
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
  const [apiKey, setApiKey] = useState("");
  const [running, setRunning] = useState(false);
  const [runSteps, setRunSteps] = useState<readonly SetupStepStatus[] | null>(null);
  const [failedStep, setFailedStep] = useState<SetupStepId | null>(null);
  const [footError, setFootError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const modelsRef = useRef(models);
  modelsRef.current = models;

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const targetEngineId =
    path === "gateway" ? (providers.find((p) => p.id === "codex")?.id ?? engineId) : engineId;
  const activeProvider = findProvider(snapshot, targetEngineId);
  const activeEngineName = engineDisplayName(snapshot, targetEngineId);

  const effectiveGateway = (
    gateway.firm && !gatewayDraft.trim() ? gateway.firm : gatewayDraft
  ).trim();
  const config = useMemo(
    () => ({
      path,
      instanceId: targetEngineId,
      gatewayUrl: path === "gateway" ? effectiveGateway : "",
      apiKey,
    }),
    [path, targetEngineId, effectiveGateway, apiKey],
  );

  const idleSteps = useMemo(
    () => buildInitialSteps(snapshot, config, models),
    [snapshot, config, models],
  );
  const steps = runSteps ?? idleSteps;

  const isGateway = path === "gateway";
  const gatewayMissing = isGateway && !effectiveGateway;
  const keyMissing =
    path === "personal-key" &&
    !apiKey.trim() &&
    activeProvider?.inference?.credential !== "personal-key";

  const primaryLabel = failedStep
    ? `Retry ${STEP_RETRY_SHORT[failedStep]}`
    : isGateway
      ? "Connect"
      : `Set up ${activeEngineName}`;

  const primaryRefusal = disabled
    ? "Host unavailable."
    : gatewayMissing
      ? "Enter a gateway URL to connect through a firm gateway."
      : keyMissing
        ? "Enter an API key to continue."
        : null;

  const resetRun = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
    setRunSteps(null);
    setFailedStep(null);
    setFootError(null);
  };

  const startSetup = async () => {
    if (running || disabled) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setFailedStep(null);
    setFootError(null);

    try {
      const outcome = await runSetupSteps(snapshot, config, {
        act: apply,
        read: refresh,
        readModels: () => modelsRef.current,
        onSteps: (next) => {
          if (!controller.signal.aborted) setRunSteps(next);
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (outcome.ok) {
        if (path === "personal-key") setApiKey("");
      } else if ("failedStep" in outcome) {
        setFailedStep(outcome.failedStep);
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setFootError(caught instanceof Error ? caught.message : "Setup could not finish.");
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setRunning(false);
      }
    }
  };

  const activeInstall =
    activeProvider && isProviderInstalling(activeProvider)
      ? activeProvider.installation
      : undefined;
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

  const keyField = (
    <Input
      type="password"
      aria-label={`${activeEngineName} API key`}
      face="mono"
      autoComplete="off"
      placeholder={activeProvider?.mark === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"}
      value={apiKey}
      disabled={running}
      onChange={(event) => {
        setApiKey(event.target.value);
        if (failedStep) setFailedStep(null);
        setRunSteps(null);
      }}
    />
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
                    if (running) return;
                    setEngineId(next);
                    resetRun();
                  }}
                  options={selectableEngines.map((row) => ({
                    value: row.id,
                    label: row.displayName,
                    title: row.displayName,
                    disabled: running,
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
                disabled={running}
                row={(item) => ({
                  label: item.label,
                  meta: item.id === "gateway" && gateway.host ? gateway.host : undefined,
                })}
                empty="No paths"
                onPick={(item) => {
                  setPath(item.id);
                  resetRun();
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
                {running && activeInstall?.operationId && activeProvider ? (
                  <Button
                    kind="quiet"
                    label="Cancel installation"
                    onClick={() => {
                      resetRun();
                      void apply({
                        kind: "cancel-install",
                        instanceId: activeProvider.id,
                        operationId: activeInstall.operationId!,
                      });
                    }}
                  >
                    Cancel
                  </Button>
                ) : footError ? (
                  <OutcomeLine kind="error" label="Setup refused" says={footError} />
                ) : null}
              </span>
            </>
          }
        >
          <div className="hairline-rows" role="list" aria-label="Setup steps">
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
                <div key={step.id} role="listitem">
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
