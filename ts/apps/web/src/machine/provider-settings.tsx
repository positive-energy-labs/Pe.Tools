/**
 * Settings → Pea: the picker's list laid open on the page (owner, 2026-11-30: "agreed great. do
 * it!"). A section per engine and payer, its models under it; pressing a model sets where new
 * chats start, and this is the only place that sets it. Settings adds what only it has, in each
 * section's slot: the key field, Sign out, Switch off, and a sign-in or install in flight.
 */
import { engineName, laneNeed, laneTitle } from "#/host/agent-lanes";
import { LaneList } from "#/host/lane-list";
import type { Lane, LaneAct, LaneChoice } from "@pe/agent-contracts/pea-session";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Accordion, type AccordionGroup } from "@pe/kit/lang/accordion";
import { Button } from "@pe/kit/lang/button";
import { Input } from "@pe/kit/lang/input";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Provenance } from "@pe/kit/lang/section";
import { AgentSettingsForm, type ApplySetting } from "./settings-fields";
import { ProviderSignInFlow } from "./provider-parts";
import {
  isProviderInstalling,
  isProviderSigningIn,
  isProviderUpdating,
  readGatewayState,
} from "./provider-model";

const keyName = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY" } as const;
/** The act's words, as the picker and the chat say them. */
export const actWords: Record<LaneAct, string> = {
  install: "Install",
  "sign-in": "Sign in",
  "add-key": "Add key",
  "fix-gateway": "Fix gateway",
  "check-again": "Check again",
};
/** Settings folds a section after this many rows into "N more". */
const FOLD = 4;
const gatewaySetBy = { override: "set here", firm: "set by your firm", direct: "", none: "" };

export function ProviderSettings({
  snapshot,
  disabled,
  staleError,
  apply,
  choose,
  lanes,
  initialProviderId,
  defaultChoice,
}: {
  snapshot: AgentSettingsSnapshot;
  disabled: boolean;
  staleError?: string;
  apply: (act: AgentSettingsAct) => Promise<void>;
  /** Saves where new chats start. */
  choose: (choice: LaneChoice) => Promise<void>;
  lanes?: readonly Lane[];
  /** A lane another surface sent the person to fix: its key field or the gateway opens. */
  initialProviderId?: string;
  defaultChoice?: LaneChoice;
}) {
  const initialAct = laneNeed(lanes?.find(({ id }) => id === initialProviderId))?.act;
  const [keyChoice, setKeying] = useState<string | null>();
  const [programChoice, setProgramChoice] = useState<string>();
  const keying =
    keyChoice === undefined && initialAct === "add-key" ? initialProviderId : keyChoice;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [extraChoice, setOpenExtra] = useState<string | null>();
  const openExtra =
    extraChoice === undefined && initialAct === "fix-gateway" ? "defaults" : (extraChoice ?? null);
  const providers = snapshot.providers ?? [];
  const locked = busy || disabled;
  const surface = useRef<HTMLElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (locked || focused.current || !initialProviderId) return;
    const selector =
      initialAct === "add-key" && keying === initialProviderId
        ? 'input[name="key"]'
        : initialAct === "fix-gateway" && openExtra === "defaults"
          ? 'input[name="inferenceGateway"]'
          : undefined;
    if (!selector) return;
    const frame = requestAnimationFrame(() => {
      const input = surface.current?.querySelector<HTMLInputElement>(selector);
      if (!input) return;
      input.focus();
      focused.current = document.activeElement === input;
    });
    return () => cancelAnimationFrame(frame);
  }, [initialAct, initialProviderId, keying, locked, openExtra]);
  const wait = locked ? "Wait for the current change to finish." : undefined;

  const run = async (work: () => Promise<void>) => {
    if (locked) return false;
    setBusy(true);
    setError(undefined);
    try {
      await work();
      return true;
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "The provider request could not be completed.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save: ApplySetting = (act) => run(() => apply(act));

  const button = (words: string, label: string, onPress: () => unknown, busy = false) => (
    <Button label={label} refusal={wait} busy={busy} onClick={() => void onPress()}>
      {words}
    </Button>
  );

  const action = (lane: Lane, act: LaneAct | undefined) => {
    if (lane.state.is === "off")
      return button("Switch on", `Switch on: ${laneTitle(lane)}`, () =>
        save({ kind: "enable-provider", instanceId: lane.id, enabled: true }),
      );
    // A cause only the firm can clear says so in its sentence and offers no button.
    if (!act || laneNeed(lane)?.firm) return null;
    // Installing serves every payer of the engine, so its press names the engine alone.
    const name = act === "install" ? engineName(lane) : laneTitle(lane);
    const installing = providers.find(
      (row) => row.mark === lane.engine && isProviderInstalling(row),
    );
    const operationId = installing?.installation?.operationId;
    if (act === "install" && installing)
      return (
        <span className="flex flex-wrap gap-1">
          {button(actWords.install, `${actWords.install}: ${name}`, () => {}, true)}
          {operationId
            ? button("Cancel installation", `Cancel installation: ${name}`, () =>
                save({ kind: "cancel-install", instanceId: installing.id, operationId }),
              )
            : null}
        </span>
      );
    return button(actWords[act], `${actWords[act]}: ${name}`, () => {
      switch (act) {
        case "install":
        case "sign-in":
        case "check-again":
          return save({ kind: act, instanceId: lane.id });
        case "add-key":
          return setKeying(lane.id);
        case "fix-gateway":
          return setOpenExtra("defaults");
      }
    });
  };

  // A sign-in in flight shows once, in the first section of its flow; updating serves every payer
  // of the engine, so Update shows once, in its first section that can. Decided up front, never
  // by what an earlier call drew: a list may draw a section's row more than once.
  const providerOf = (lane: Lane) => providers.find(({ id }) => id === lane.id);
  const firstWith = (lane: Lane, same: (other: Lane) => boolean) =>
    (lanes ?? []).find(same)?.id === lane.id;
  const below = (lane: Lane): ReactNode => {
    const provider = providerOf(lane);
    const title = laneTitle(lane);
    const signIn = provider && isProviderSigningIn(provider) ? provider.signIn : undefined;
    const flowId = signIn?.flowId;
    const flow =
      flowId &&
      firstWith(lane, (other) => {
        const row = providerOf(other);
        return !!row && isProviderSigningIn(row) && row.signIn?.flowId === flowId;
      })
        ? signIn
        : undefined;
    const update =
      provider?.canUpdate &&
      firstWith(lane, (other) => other.engine === lane.engine && !!providerOf(other)?.canUpdate);
    const key = lane.pays === "personal-key";
    const hasKey = key && laneNeed(lane)?.why !== "key-missing";
    const controls = [
      hasKey && keying !== lane.id
        ? button("Replace key", `Replace key: ${title}`, () => setKeying(lane.id))
        : null,
      hasKey
        ? button("Remove key", `Remove key: ${title}`, () =>
            save({ kind: "remove-environment", instanceId: lane.id, name: keyName[lane.engine] }),
          )
        : null,
      lane.pays === "subscription" && provider?.canSignOut
        ? button("Sign out", `Sign out: ${title}`, () =>
            save({ kind: "sign-out", instanceId: lane.id }),
          )
        : null,
      update
        ? button(
            "Update",
            `Update ${engineName(lane)}`,
            () => save({ kind: "update-runtime", instanceId: lane.id }),
            isProviderUpdating(provider),
          )
        : null,
      lane.state.is === "ready"
        ? button("Switch off", `Switch off: ${title}`, () =>
            save({ kind: "enable-provider", instanceId: lane.id, enabled: false }),
          )
        : null,
    ].filter(Boolean);
    const parts = [
      provider?.keyFingerprint ? (
        <span key="fingerprint">
          Key fingerprint <code>{provider.keyFingerprint}</code>
        </span>
      ) : null,
      controls.length ? (
        <span key="controls" className="flex flex-wrap gap-1">
          {controls}
        </span>
      ) : null,
      keying === lane.id ? (
        <form
          key="key"
          className="flex w-full min-w-0 gap-1"
          autoComplete="off"
          onSubmit={async (event) => {
            event.preventDefault();
            const value = String(new FormData(event.currentTarget).get("key") ?? "");
            const saved = await save({
              kind: "set-environment",
              instanceId: lane.id,
              name: keyName[lane.engine],
              value,
              secret: true,
            });
            if (saved) setKeying(null);
          }}
        >
          <span className="min-w-0 flex-1">
            <Input
              name="key"
              type="password"
              aria-label={`API key for ${title}`}
              autoComplete="off"
              required
              disabled={locked}
            />
          </span>
          <Button label={`Save key: ${title}`} type="submit" refusal={wait}>
            Save
          </Button>
          <Button label="Cancel" onClick={() => setKeying(null)}>
            Cancel
          </Button>
        </form>
      ) : null,
      flow ? (
        <ProviderSignInFlow
          key="sign-in"
          instanceId={lane.id}
          state={flow}
          save={save}
          locked={locked}
        />
      ) : null,
    ].filter(Boolean);
    return parts.length ? <span className="flex min-w-0 flex-col gap-1">{parts}</span> : null;
  };

  const gateway = readGatewayState(snapshot);
  const activeGateway = gateway.configured || gateway.applied;
  const extraGroups: AccordionGroup[] = [
    {
      key: "defaults",
      label: "Agent defaults",
      state: gateway.host ? `${gateway.host} · tools configured` : "direct",
      body: (
        <div className="flex min-w-0 flex-col gap-2 pt-1">
          {activeGateway ? (
            <OutcomeLine
              kind="advisory"
              label="Gateway tools configured"
              says={`${activeGateway}/v1/mcp`}
            />
          ) : null}
          <AgentSettingsForm snapshot={snapshot} apply={apply} disabled={locked} />
        </div>
      ),
    },
  ];

  const statusError = error ?? staleError;
  const defaultLane = lanes?.find(({ id }) => id === defaultChoice?.lane);
  const defaultModel =
    defaultLane?.state.is === "ready"
      ? defaultLane.state.models.find(({ model }) => model === defaultChoice?.model)
      : undefined;

  return (
    <section ref={surface} aria-label="Providers" className="flex min-w-0 flex-col gap-3">
      {/* The list marks the model too; this line says it without scrolling to its section. */}
      <OutcomeLine
        kind="advisory"
        label="New chats start with"
        says={
          defaultModel && defaultLane
            ? `${laneTitle(defaultLane)} · ${defaultModel.label}`
            : "Pick a model below."
        }
      />
      {lanes ? (
        <>
          <LaneList
            aria-label="Where new chats start"
            reading={{
              state: "ready",
              observation: { lanes, ...(defaultChoice ? { default: defaultChoice } : {}) },
            }}
            onChoose={(choice) => void run(() => choose(choice))}
            {...(defaultChoice ? { startsHere: defaultChoice } : {})}
            action={action}
            below={below}
            fold={FOLD}
            unready={lanes.length}
            off
          />
          {providers.map((provider) => {
            const lane = lanes.find(({ id }) => id === provider.id);
            if (!lane || provider.binaryPath === undefined) return null;
            const label = `Executable path for ${engineName(lane)}`;
            return (
              <div key={provider.id} className="flex min-w-0">
                {programChoice === provider.id ? (
                  <form
                    className="flex w-full min-w-0 gap-1"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      const value = String(
                        new FormData(event.currentTarget).get("binaryPath") ?? "",
                      );
                      if (
                        await save({
                          kind: "field",
                          instanceId: provider.id,
                          path: ["binaryPath"],
                          value,
                        })
                      )
                        setProgramChoice(undefined);
                    }}
                  >
                    <span className="min-w-0 flex-1">
                      <Input
                        name="binaryPath"
                        aria-label={label}
                        defaultValue={provider.binaryPath ?? ""}
                        placeholder="Auto-detect"
                        disabled={locked}
                      />
                    </span>
                    <Button label="Save executable path" type="submit" refusal={wait}>
                      Save
                    </Button>
                    <Button label="Cancel" onClick={() => setProgramChoice(undefined)}>
                      Cancel
                    </Button>
                  </form>
                ) : (
                  button(label, label, () => setProgramChoice(provider.id))
                )}
              </div>
            );
          })}
          <Provenance>
            {gateway.configured
              ? `Gateway ${gateway.configured} · ${gatewaySetBy[gateway.source]}`
              : "No gateway: engines answer directly."}
          </Provenance>
          <Accordion
            label="More provider settings"
            open={openExtra}
            onOpen={setOpenExtra}
            groups={extraGroups}
          />
        </>
      ) : (
        <OutcomeLine kind="busy" label="Pea is checking the engines" />
      )}

      {/* Reserved single-line slot so errors never shift rows when a control is pressed. */}
      <div className="min-h-(--item-h) flex items-center" aria-live="polite">
        {statusError ? <OutcomeLine kind="error" label={statusError} /> : null}
      </div>
    </section>
  );
}
