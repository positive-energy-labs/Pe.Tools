/** One canonical Settings renderer on web, PWA, and tray: every machine group, then appearance. */
import type { ReactNode } from "react";
import type { AppSurface, Machine, Reading } from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import { useDiagnostics, type DiagnosticsState } from "#/host/diagnostics";
import { attention } from "@pe/host-contracts/agent";
import { autoOpen, disconnected, hhmm, machineOf, revitState, type GroupKey } from "./model";
import { RevitGroup } from "./revit";
import { OpenControlScope } from "./context";
import { HomesSettings, HostGroup } from "./host";
import { ApertureCard } from "../frame/aperture-card";
import { AppearanceSettings } from "../navigation/options";
import { SettingsActions } from "../navigation/options-actions";
import { OsNoticeSettings } from "./os-notices";
import { StartupSettings } from "./startup";
import { UpdateGroup } from "./update";
import { updateSaid } from "./update-state";
import { SEED_REFUSAL } from "./use-machine";

type Group = {
  key: GroupKey;
  label: string;
  state: string;
  tone?: "caution" | "done";
  body: ReactNode;
};

/**
 * This window's caught faults and whether the host heard them. It reads the diagnostic owner,
 * never `/host/status`, so a host that is down still has its silence drawn here.
 */
function DiagnosticsLine({ state }: { state: DiagnosticsState }) {
  if (state.delivery === "idle")
    return <OutcomeLine kind="advisory" text="This window has detected no problems." />;
  if (state.delivery === "delivered" && !state.pending && !state.dropped && !state.refused)
    return <OutcomeLine kind="ok" text="All problem reports were sent." />;
  if (state.delivery === "sending")
    return <OutcomeLine kind="busy" text="This window is sending a problem report." />;
  return (
    <OutcomeLine
      kind="error"
      text="Some problem reports weren’t delivered."
      detail={JSON.stringify(state, null, 2)}
    />
  );
}

function Diagnostics() {
  return <DiagnosticsLine state={useDiagnostics()} />;
}

export function SettingsBody({
  reading,
  fixture,
  shell,
  group,
  session,
  onGroup,
  appearance = true,
}: {
  reading: Reading<Machine>;
  fixture: boolean;
  shell: AppSurface;
  /** The addressed group; `null` is every group folded, absent is no address (the tray). */
  group?: GroupKey | null;
  session?: string;
  appearance?: boolean;
  onGroup?: (group: GroupKey | null) => void;
}) {
  const machine = machineOf(reading);
  const gap = reading.state !== "ready";
  const waits = machine ? attention(machine) : [];
  const refusal = fixture
    ? SEED_REFUSAL
    : gap
      ? "Settings are out of date. This action is unavailable."
      : null;
  const unread = (key: GroupKey, label: string): Group => ({
    key,
    label,
    tone: "caution",
    state: reading.state === "failed" ? "Unavailable" : "Loading…",
    body:
      reading.state === "failed" ? (
        <OutcomeLine
          kind="error"
          text="Settings can’t connect. Check that Tools is running."
          detail={reading.message}
        />
      ) : (
        <OutcomeLine kind="busy" text="Loading settings…" />
      ),
  });
  const machineGroups: Group[] = machine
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
          key: "host",
          label: "Host",
          state: machine.host
            ? `${machine.host.version} · ${machine.host.payload}`
            : "Unknown version",
          body: (
            <div className="flex flex-col gap-3">
              <HostGroup machine={machine} surface={shell} fixture={fixture} stale={gap} />
              <HomesSettings refusal={refusal} />
              <ApertureCard refusal={refusal} />
              <StartupSettings machine={machine} fixture={fixture} />
            </div>
          ),
        },
      ]
    : [unread("revit", "Revit"), unread("update", "Update"), unread("host", "Host")];
  const groups: Group[] = [
    ...machineGroups,
    ...(shell === "tray"
      ? []
      : [
          {
            key: "notices" as const,
            label: "Notifications",
            state: "this browser",
            body: <OsNoticeSettings />,
          },
        ]),
    ...(appearance
      ? [
          {
            key: "appearance" as const,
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
      {/* One open at a time (`name`); the address owns which, so a closed group stays closed. */}
      <div role="group" aria-label="Settings sections">
        {groups.map((g) => (
          <details
            key={g.key}
            name="settings"
            open={open === g.key}
            aria-label={g.label}
            className="border-t border-line"
            // React's own `open` writes fire toggle too; only a change of hand reaches the address.
            onToggle={(e) =>
              e.newState === "open"
                ? open !== g.key && onGroup?.(g.key)
                : open === g.key &&
                  !e.currentTarget.parentElement!.querySelector("[open]") &&
                  onGroup?.(null)
            }
          >
            <summary className="cursor-pointer py-1">
              <span className="font-strong">{g.label}</span>
              <span
                data-tone={g.tone}
                className={g.tone ? "float-right" : "float-right text-ink-2"}
              >
                {g.state}
              </span>
            </summary>
            {open === g.key && <div className="pb-2 pl-4">{g.body}</div>}
          </details>
        ))}
      </div>
      <Diagnostics />
      {appearance && <SettingsActions />}
    </div>
  );
}
