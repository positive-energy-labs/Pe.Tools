import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import type { z } from "zod";
import {
  bindFile,
  settingsRouteState,
  workKey,
  type Machine,
  type Reading,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import { SETTINGS_SECTIONS } from "../../../../packages/host-contracts/src/agent/settings-sections.ts";
import { settingOwners } from "@pe/product-catalog/contracts";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Switcher } from "@pe/ui/write";
import { SettingsBody } from "#/machine/body";
import { useSurfaceHost } from "#/navigation/surface-host";
import { machine } from "#/settings/contract";
import { settingsSheet } from "#/settings/sheet";
import { said } from "#/work/command-button";
import { FileEditor, basisDoor, fileStage, type SavedFile } from "#/work/file-editor";
import { Sheet } from "#/work/sheet";
import { useCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const loaded = hostRead(machine);
type SettingsData = z.output<typeof loaded.output>["value"];
type Surface = WorkSurface<"settings", typeof settingsRouteState.schema>;

const OWNERS = Object.keys(settingOwners).filter((owner) => settingOwners[owner]!.bindings.length);
/** The tiers /settings can address: it has no target model, so no project home. */
const TIERS = ["user", "firm"] as const;
type Pick = { readonly owner: string; readonly tier: (typeof TIERS)[number] };
const fileOf = ({ owner, tier }: Pick) => ({ home: tier, path: `Settings/${owner}.json` });
/** Every owner's user file steps on the Timeline, so a cell saved at its home can be undone. */
const OWNER_WORKS = Object.keys(settingOwners).map((owner) =>
  bindFile(fileOf({ owner, tier: "user" })),
);

export const Route = createFileRoute("/settings")({
  component: SettingsRoute,
});

function SettingsRoute() {
  const [pick, setPick] = useState<Pick>({ owner: OWNERS[0] ?? "", tier: "user" });
  const useScreen = (s: Surface) => useSettingsScreen(s, pick, setPick);
  return (
    <WorkRoute
      route="settings"
      work={{
        schema: settingsRouteState.schema,
        restoreLabel: "Restore recorded Settings Work",
        // The Work is the picked `Settings/<owner>.json` tier file's.
        bind: () => (pick.owner ? { file: fileOf(pick) } : null),
      }}
      screen={useScreen}
    />
  );
}

function useSettingsScreen(s: Surface, pick: Pick, setPick: (pick: Pick) => void): WorkView {
  const { page, patch, search, target, fixture } = s.place;
  const host = useSurfaceHost();
  const cmd = useCommand();
  const section =
    page.section === "none" ? null : SETTINGS_SECTIONS.find((x) => x === page.section);

  const core = useRead<SettingsData>(loaded, {}, { target, fixture });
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
  const unread =
    tier?.error ?? (saved ? null : (tier?.notFound ?? `No ${pick.tier} home was read`));
  const stage = fileStage(s.work.doc, saved);
  const address = s.work.key && workKey(s.work.key);
  const works = useMemo(() => OWNER_WORKS.filter((key) => workKey(key) !== address), [address]);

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
        act={async () => {
          const { key, revision } = s.work;
          if (!key || revision === undefined) return { kind: "refused", text: "Reading Work…" };
          return said(await run("settings.apply")({ work: { key, revision } }));
        }}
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
                fixture={false}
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
                slot={settingsSheet}
                work={null}
                read={core.data}
                search={search}
                settingLock="Saved at its home. Change it in the file editor below"
              />
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
                <select
                  aria-label="Setting owner"
                  value={pick.owner}
                  onChange={(event) => setPick({ ...pick, owner: event.target.value })}
                >
                  {OWNERS.map((owner) => (
                    <option key={owner}>{owner}</option>
                  ))}
                </select>
                <Switcher
                  label="Setting tier"
                  value={pick.tier}
                  options={TIERS.map((value) => ({ value, label: value }))}
                  onChange={(next) => setPick({ ...pick, tier: next })}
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
