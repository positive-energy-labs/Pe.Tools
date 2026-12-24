import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import type { z } from "zod";
import {
  bindFile,
  fileAddressSchema,
  settingsRouteState,
  workKey,
  type Machine,
  type Reading,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import { SETTINGS_SECTIONS } from "#/machine/model";
import { settingOwner, settingOwnerNames } from "@pe/product-catalog/contracts";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Switcher } from "@pe/ui/write";
import { SettingsBody } from "#/machine/body";
import { useSurfaceHost } from "#/navigation/surface-host";
import { machine } from "@pe/host-contracts/agent/reads/settings";
import { settingsSheet } from "@pe/product-catalog/settings-sheet";
import { FileEditor, basisDoor, fileStage, saveFile, type SavedFile } from "#/work/file-editor";
import { Sheet } from "#/work/sheet";
import { useCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const loaded = hostRead(machine);
type SettingsData = z.output<typeof loaded.output>["value"];
type Surface = WorkSurface<"settings", typeof settingsRouteState.schema>;

const COMPILED = settingOwnerNames().filter((owner) => settingOwner(owner)!.bindings.length);
const TIERS = ["user", "project", "firm"] as const;
type Pick = {
  readonly owner: string;
  readonly tier: (typeof TIERS)[number];
  readonly project: string | null;
};
const fileOf = ({ owner, tier, project }: Pick) => {
  const home = tier === "project" ? project : tier;
  return fileAddressSchema.safeParse({ home, path: `Settings/${owner}.json` }).data ?? null;
};

export const Route = createFileRoute("/settings")({
  component: SettingsRoute,
});

function SettingsRoute() {
  const [pick, setPick] = useState<Pick>({ owner: COMPILED[0] ?? "", tier: "user", project: null });
  const useScreen = (s: Surface) => useSettingsScreen(s, pick, setPick);
  return (
    <WorkRoute
      route="settings"
      work={{
        schema: settingsRouteState.schema,
        restoreLabel: "Restore recorded Settings Work",
        bind: () => {
          const file = pick.owner ? fileOf(pick) : null;
          return file && { file };
        },
      }}
      screen={useScreen}
    />
  );
}

function useSettingsScreen(s: Surface, pick: Pick, setPick: (pick: Pick) => void): WorkView {
  const { page, patch, search, target, document } = s.place;
  const host = useSurfaceHost();
  const cmd = useCommand();
  const section =
    page.section === "none" ? null : SETTINGS_SECTIONS.find((x) => x === page.section);

  const core = useRead<SettingsData>(loaded, document ? { document } : {}, { target });
  const displayed = useDisplayedRead(core);
  const data = core.data?.machine as Machine | undefined;
  const reading: Reading<Machine> =
    core.status === "ready" && data
      ? { state: "ready", observation: data }
      : data
        ? { state: "stale", reason: "disconnected", previous: data }
        : { state: "absent" };

  const tier = core.data?.settings?.[pick.owner]?.find((entry) => entry.tier === pick.tier);
  const saved: SavedFile | null = tier?.home
    ? { text: JSON.stringify(tier.json ?? {}, null, 2), sha256: tier.sha256 }
    : null;
  const project = core.data?.projectHome ?? null;
  const unread =
    tier?.error ??
    (pick.tier === "project" && !project
      ? "Open a project's model to change its settings"
      : saved
        ? null
        : (tier?.notFound ?? `No ${pick.tier} home was read`));
  const stage = fileStage(s.work.doc, saved);
  const address = s.work.key && workKey(s.work.key);
  const [last, setLast] = useState(core.data);
  if (core.data && core.data !== last) setLast(core.data);
  const served = (core.data ?? last)?.settings;
  const declared = (core.data ?? last)?.declared;
  const owners = useMemo(() => (served ? Object.keys(served) : COMPILED), [served]);
  const slot = useMemo(() => settingsSheet(declared), [declared]);
  const works = useMemo(
    () =>
      owners
        .map((owner) => bindFile({ home: "user", path: `Settings/${owner}.json` }))
        .filter((key) => workKey(key) !== address),
    [owners, address],
  );

  const run = (command: "settings.adopt" | "settings.apply") => (input: Record<string, unknown>) =>
    cmd.run(handle(command), target ?? { kind: "host" }, input);

  return {
    ...displayed,
    works,
    status: s.statusOf(core, "Loading Settings…"),
    verbs: [
      <Button
        key="save"
        name="--pe.settings.save"
        label={`Save ${pick.owner} settings at ${pick.tier}`}
        refusal={
          s.readOnly ??
          unread ??
          stage.error ??
          stage.blocked ??
          (stage.staged.length ? null : "Nothing staged")
        }
        act={() =>
          saveFile({
            work: s.work,
            run: run("settings.apply"),
            read: core,
            put: (data, { sha256, rawContent }, over) => ({
              ...data,
              settings: {
                ...data.settings,
                [pick.owner]: (data.settings[pick.owner] ?? []).map((entry) =>
                  entry.tier === pick.tier && entry.sha256 === over
                    ? { ...entry, sha256, json: JSON.parse(rawContent) }
                    : entry,
                ),
              },
            }),
          })
        }
      />,
    ],
    panes: (
      <Split
        id="settings-split"
        axis="row"
        sized={{ side: "end", px: 320 }}
        startSide={{ floor: 360 }}
        endSide={{ floor: 280 }}
        start={
          <Pane
            id="settings"
            title="This machine"
            help="Revit, updates, the host and appearance on this machine"
            scroll="auto"
            busy={core.status === "loading"}
          >
            <main aria-label="settings" className="mx-auto w-full max-w-192">
              <SettingsBody
                reading={reading}
                shell={host.surface}
                group={section ?? null}
                session={page.session || undefined}
                onGroup={(next) => void patch({ section: next ?? "none" })}
              />
            </main>
          </Pane>
        }
        end={
          <Pane
            id="sheet"
            title="Settings"
            help="Read and change settings at their saved home"
            scroll="auto"
            busy={core.status === "loading"}
          >
            <div className="flex flex-col gap-3">
              <Sheet
                slot={slot}
                work={s.work}
                read={core.data}
                search={search}
                readOnly={s.readOnly ?? unread}
                setting={pick}
                settingLock={`Pick its owner and a tier it is saved at to change it`}
                onWorkOutcome={s.onWorkOutcome}
              />
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
                <select
                  aria-label="Setting owner"
                  value={pick.owner}
                  onChange={(event) => setPick({ ...pick, owner: event.target.value })}
                >
                  {owners.map((owner) => (
                    <option key={owner}>{owner}</option>
                  ))}
                </select>
                <Switcher
                  label="Setting tier"
                  value={pick.tier}
                  options={TIERS.map((value) => ({ value, label: value }))}
                  onChange={(next) => setPick({ ...pick, tier: next, project })}
                />
              </div>
              <FileEditor
                label={`${pick.owner} ${pick.tier} settings`}
                work={s.work}
                saved={saved}
                refusal={s.readOnly ?? unread}
                adoptBasis={basisDoor(run("settings.adopt"), s.work)}
                onOutcome={s.onWorkOutcome}
              />
            </div>
          </Pane>
        }
      />
    ),
  };
}
