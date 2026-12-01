/**
 * Settings → Pea: the picker's list laid open on the page (owner, 2026-11-30: "agreed great. do
 * it!"). A section per engine and payer, its models under it; pressing a model sets where new
 * chats start, and this is the only place that sets it. Settings adds what only it has, in each
 * section's slot: the key field, Sign out, Switch off, and a sign-in or install in flight.
 */
import { laneNeed, laneTitle } from "#/host/agent-lanes";
import { LaneList } from "#/host/lane-list";
import type { Lane, LaneAct, LaneChoice } from "@pe/agent-contracts/pea-session";
import { useState, type ReactNode } from "react";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Accordion, type AccordionGroup } from "@pe/kit/lang/accordion";
import { Button } from "@pe/kit/lang/button";
import { Input } from "@pe/kit/lang/input";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Row } from "@pe/kit/lang/row";
import { Provenance, Section } from "@pe/kit/lang/section";
import { AgentSettingsForm, type ApplySetting } from "./settings-fields";
import { ProviderSignInFlow } from "./provider-parts";
import { isProviderInstalling, isProviderSigningIn, readGatewayState } from "./provider-model";

const keyName = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY" } as const;
const engineName = { claude: "Claude", codex: "Codex" } as const;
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
  const [keying, setKeying] = useState(initialAct === "add-key" ? initialProviderId : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [openExtra, setOpenExtra] = useState<string | null>(
    initialAct === "fix-gateway" ? "defaults" : null,
  );
  const providers = snapshot.providers ?? [];
  const locked = busy || disabled;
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

  // One install serves every payer of an engine: it is one line with one button, not a section each.
  const missing = (["claude", "codex"] as const).flatMap((engine) => {
    const lane = lanes?.find(
      (row) => row.engine === engine && laneNeed(row)?.why === "not-installed",
    );
    return lane ? [lane] : [];
  });
  const listed =
    lanes?.filter((lane) => !missing.some(({ engine }) => engine === lane.engine)) ?? [];
  // The list leaves switched-off sections out; Settings is where they switch back on.
  const off = listed.filter(({ state }) => state.is === "off");

  const button = (words: string, label: string, onPress: () => unknown) => (
    <Button label={label} refusal={wait} onClick={() => void onPress()}>
      {words}
    </Button>
  );

  const action = (lane: Lane, act: LaneAct | undefined) => {
    const need = laneNeed(lane);
    // A cause only the firm can clear says so in its sentence and offers no button.
    if (!act || need?.firm) return null;
    return button(actWords[act], `${actWords[act]}: ${laneTitle(lane)}`, () => {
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

  const signInShown = new Set<string>();
  const below = (lane: Lane): ReactNode => {
    const provider = providers.find(({ id }) => id === lane.id);
    const title = laneTitle(lane);
    const flow =
      provider && isProviderSigningIn(provider) && !signInShown.has(provider.signIn!.flowId!)
        ? (signInShown.add(provider.signIn!.flowId!), provider.signIn!)
        : undefined;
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
      lane.state.is === "ready"
        ? button("Switch off", `Switch off: ${title}`, () =>
            save({ kind: "enable-provider", instanceId: lane.id, enabled: false }),
          )
        : null,
    ].filter(Boolean);
    const parts = [
      controls.length ? (
        <span key="controls" className="flex flex-wrap gap-1">
          {controls}
        </span>
      ) : null,
      keying === lane.id ? (
        <form
          key="key"
          className="flex min-w-0 gap-1"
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
            if (saved) setKeying(undefined);
          }}
        >
          <Input
            name="key"
            type="password"
            aria-label={`API key for ${title}`}
            autoComplete="off"
            required
            disabled={locked}
          />
          <Button label={`Save key: ${title}`} type="submit" refusal={wait}>
            Save
          </Button>
          <Button label="Cancel" onClick={() => setKeying(undefined)}>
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

  // The model new chats start on never folds into "N more". A ready section's first row is its
  // controls (Switch off), so the default's row is its index plus two.
  const fold = Math.max(
    FOLD,
    (defaultLane?.state.is === "ready"
      ? defaultLane.state.models.findIndex(({ model }) => model === defaultChoice?.model)
      : -1) + 2,
  );

  return (
    <section aria-label="Providers" className="flex min-w-0 flex-col gap-3">
      {/* Kept beside the list's marker: a folded section can hold the model new chats start on. */}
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
          {missing.map((lane) => {
            const installing = providers.some(
              (row) => row.mark === lane.engine && isProviderInstalling(row),
            );
            return installing ? (
              <OutcomeLine
                key={lane.engine}
                kind="busy"
                label={`Installing ${engineName[lane.engine]}`}
              />
            ) : (
              <Row
                key={lane.engine}
                label={laneNeed(lane)!.detail}
                persistentActions
                actions={button(
                  `Install ${engineName[lane.engine]}`,
                  `Install ${engineName[lane.engine]}`,
                  () => save({ kind: "install", instanceId: lane.id }),
                )}
              />
            );
          })}
          <LaneList
            aria-label="Where new chats start"
            reading={{
              state: "ready",
              observation: { lanes: listed, ...(defaultChoice ? { default: defaultChoice } : {}) },
            }}
            onChoose={(choice) => void run(() => choose(choice))}
            {...(defaultChoice ? { startsHere: defaultChoice } : {})}
            action={action}
            below={below}
            fold={fold}
            unready={listed.length}
          />
          {off.length ? (
            <Section label="Switched off">
              {off.map((lane) => (
                <Row
                  key={lane.id}
                  label={laneTitle(lane)}
                  persistentActions
                  actions={button("Switch on", `Switch on: ${laneTitle(lane)}`, () =>
                    save({ kind: "enable-provider", instanceId: lane.id, enabled: true }),
                  )}
                />
              ))}
            </Section>
          ) : null}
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
