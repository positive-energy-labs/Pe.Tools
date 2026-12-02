/** One canonical Settings renderer on web, PWA, and tray: every machine group, then appearance. */
import type { AppSurface, Machine, Reading } from "@pe/agent-contracts";
import { Accordion, type AccordionGroup } from "@pe/kit/lang/accordion";
import { OutcomeDetails, OutcomeLine } from "@pe/kit/lang/outcome";
import { useDiagnostics, type DiagnosticsState } from "#/host/diagnostics";
import { attention } from "@pe/agent-contracts";
import {
  autoOpen,
  disconnected,
  hhmm,
  machineOf,
  revitState,
  shareState,
  type GroupKey,
} from "./model";
import { RevitGroup } from "./revit";
import { OpenControlScope } from "./context";
import { HomesSettings, HostGroup } from "./host";
import { useLanes } from "#/host/agent-lanes";
import { MachineAgentSettings, useAgentSettings } from "./agent-settings";
import { providersHeaderState } from "./provider-model";
import { AppearanceSettings } from "../navigation/options";
import { SettingsActions } from "../navigation/options-actions";
import { OsNoticeSettings } from "./os-notices";
import { StartupSettings } from "./startup";
import { ShareSettings } from "./share";
import { UpdateGroup } from "./update";
import { updateSaid } from "./update-state";
import { SEED_REFUSAL } from "./use-machine";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/host/resource-state";

/**
 * This window's caught faults and whether the host heard them. It reads the diagnostic owner,
 * never `/host/status`, so a host that is down still has its silence drawn here.
 */
function DiagnosticsLine({ state }: { state: DiagnosticsState }) {
  if (state.delivery === "idle")
    return <OutcomeLine kind="advisory" label="This window has detected no problems." />;
  if (state.delivery === "delivered" && !state.pending && !state.dropped && !state.refused)
    return <OutcomeLine kind="receipt" label="All problem reports were sent." />;
  if (state.delivery === "sending")
    return <OutcomeLine kind="busy" label="This window is sending a problem report." />;
  return (
    <div>
      <OutcomeLine kind="error" label="Some problem reports weren’t delivered." />
      <OutcomeDetails detail={JSON.stringify(state, null, 2)} />
    </div>
  );
}

function Diagnostics() {
  const state = useDiagnostics();
  const count =
    previousOf(useEnvironmentReading<{ unrecordedSends?: number }>({ kind: "host-status" }).reading)
      ?.unrecordedSends ?? 0;
  return (
    <>
      <DiagnosticsLine state={state} />
      {count > 0 && (
        <OutcomeLine
          kind="advisory"
          label={`${count} ${count === 1 ? "send was" : "sends were"} sent without an audit record since the host started.`}
        />
      )}
    </>
  );
}

export function SettingsBody({
  reading,
  fixture,
  shell,
  group,
  session,
  providerLane,
  onGroup,
  appearance = true,
}: {
  reading: Reading<Machine>;
  fixture: boolean;
  shell: AppSurface;
  /** The addressed group; `null` is every group folded, absent is no address (the tray). */
  group?: GroupKey | null;
  session?: string;
  providerLane?: string;
  appearance?: boolean;
  onGroup?: (group: GroupKey | null) => void;
}) {
  const machine = machineOf(reading);
  const remote = !fixture;
  const { error: agentError } = useAgentSettings(remote);
  const lanes = useLanes(remote);
  const peaHeader = providersHeaderState(lanes, { remote, error: agentError });
  const gap = reading.state !== "ready";
  const waits = machine ? attention(machine) : [];
  const refusal = fixture
    ? SEED_REFUSAL
    : gap
      ? "Settings are out of date. This action is unavailable."
      : null;
  const unread = (key: GroupKey, label: string): AccordionGroup => ({
    key,
    label,
    tone: "caution",
    state: reading.state === "failed" ? "Unavailable" : "Loading…",
    body:
      reading.state === "failed" ? (
        <div>
          <OutcomeLine kind="error" label="Settings can’t connect. Check that Tools is running." />
          <OutcomeDetails detail={reading.message} />
        </div>
      ) : (
        <OutcomeLine kind="busy" label="Loading settings…" />
      ),
  });
  const machineGroups: AccordionGroup[] = machine
    ? [
        {
          key: "revit",
          label: "Revit",
          state: revitState(machine).text,
          tone: revitState(machine).tone,
          body: (
            <OpenControlScope>
              <RevitGroup machine={machine} refusal={refusal} session={session} />
            </OpenControlScope>
          ),
        },
        {
          key: "update",
          label: "Update",
          state: updateSaid(machine).text,
          tone: updateSaid(machine).tone,
          body: <UpdateGroup reading={reading} fixture={fixture} />,
        },
        {
          key: "share",
          label: "Share",
          state: shareState(machine).text,
          tone: shareState(machine).tone,
          body: <ShareSettings machine={machine} fixture={fixture} stale={gap} />,
        },
        {
          key: "pea",
          label: "Pea providers",
          state: peaHeader.text,
          tone: peaHeader.tone,
          body: (
            <MachineAgentSettings
              key={providerLane}
              remote={remote}
              stale={gap}
              lanes={lanes}
              initialProviderId={providerLane}
            />
          ),
        },
        {
          key: "host",
          label: "Host",
          state: machine.host
            ? `${machine.host.version} · ${machine.host.payload}`
            : "Unknown version",
          body: (
            <div className="flex flex-col gap-3">
              <HostGroup machine={machine} surface={shell} fixture={fixture} stale={gap} />
              <HomesSettings refusal={refusal} />
              <StartupSettings machine={machine} fixture={fixture} />
            </div>
          ),
        },
      ]
    : [
        unread("revit", "Revit"),
        unread("update", "Update"),
        unread("share", "Share"),
        unread("pea", "Pea providers"),
        unread("host", "Host"),
      ];
  const groups: AccordionGroup[] = [
    ...machineGroups,
    ...(shell === "tray"
      ? []
      : [
          {
            key: "notices",
            label: "Notifications",
            state: "this browser",
            body: <OsNoticeSettings />,
          },
        ]),
    ...(appearance
      ? [
          {
            key: "appearance",
            label: "Appearance",
            state: "theme",
            body: <AppearanceSettings />,
          },
        ]
      : []),
  ];
  // An address names the group (`null`: all folded); without one (the tray), what waits opens, else
  // the first header that disagrees. The Page owns every subsequent choice.
  const automatic =
    autoOpen(machine) ??
    (machine ? (machineGroups.find((entry) => entry.tone === "caution")?.key ?? null) : null);
  const open = group !== undefined ? group : automatic;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-shell={shell} aria-label="settings">
      <p className="m-0" data-tone={gap || waits.length ? "caution" : undefined} role="status">
        {!machine
          ? reading.state === "failed"
            ? "Tools couldn’t load settings for this computer."
            : "Loading settings for this computer…"
          : disconnected(reading)
            ? `Tools lost its connection. These settings were last checked at ${hhmm(machine.observedAtUtc)} UTC.`
            : gap
              ? "These settings may be out of date. Some actions are unavailable."
              : waits.length
                ? `${waits.join(". ")}.`
                : "Nothing waits on you."}
      </p>
      <Accordion
        label="Settings sections"
        open={open}
        onOpen={(key) => {
          onGroup?.(key as GroupKey | null);
        }}
        groups={groups}
      />
      <Diagnostics />
      {appearance && <SettingsActions />}
    </div>
  );
}
