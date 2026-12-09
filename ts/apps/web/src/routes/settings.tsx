import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { bindWork, writeSettingTier, type Machine, type Reading } from "@pe/host-contracts/agent";
import { hostRead } from "@pe/host-contracts/agent/route";
import { SETTINGS_SECTIONS } from "../../../../packages/host-contracts/src/agent/settings-sections.ts";
import { settingOwners } from "@pe/mcps/product-contracts";
import { Button } from "@pe/kit/lang/button";
import { CodeEditor, jsonTextProblems } from "@pe/kit/lang/editor";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Pane, PaneSplit } from "@pe/kit/lang/pane";
import type { TeachingLayout } from "@pe/kit/lang/teach";
import { SettingsBody } from "#/machine/body";
import { useSurfaceHost } from "#/navigation/surface-host";
import { machine } from "#/settings/contract";
import { settingsSheet } from "#/settings/sheet";
import { useHostRead } from "#/work/host-read";
import { useRouteSearchParams } from "#/work/search-params";
import { Sheet } from "#/work/sheet";
import { useCommand } from "#/work/use-command";
import { useWorkTimeline } from "#/work/use-timeline";
import { WorkRoute } from "#/work/work-route";

const loaded = hostRead(machine);
type SettingsData = NonNullable<z.output<typeof loaded.output>["value"]>["data"];
type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

const SETTINGS_TEACHING: TeachingLayout = {
  id: "settings-root",
  axis: "horizontal",
  target: "end",
  size: 320,
  minSize: 280,
  minOtherSize: 360,
  start: {
    id: "settings",
    label: "This machine",
    purpose: "Revit, updates, the host and appearance on this machine",
  },
  end: {
    id: "sheet",
    label: "Settings",
    purpose: "Read and change settings at their saved home",
  },
};

export const Route = createFileRoute("/settings")({
  component: SettingsRoute,
});

export function SettingsRoute() {
  const { params, search, setParams, documentKey, target, fixture } =
    useRouteSearchParams("/settings");
  const host = useSurfaceHost();
  const sectionRaw = params.get("section");
  const section: "none" | SettingsSection | undefined =
    sectionRaw === "none"
      ? "none"
      : SETTINGS_SECTIONS.find((candidate) => candidate === sectionRaw);
  const session = params.get("session") ?? "";

  const core = useHostRead<SettingsData>(loaded, {}, { target, fixture });

  const timelineWorks = useMemo(
    () =>
      core.reading.publication?.works?.length
        ? core.reading.publication.works
        : [bindWork("settings", null)],
    [core.reading.publication?.works],
  );
  const timeline = useWorkTimeline({
    works: timelineWorks,
    document: documentKey,
    route: "settings",
  });

  const machine = core.value?.machine as Machine | undefined;
  const reading: Reading<Machine> =
    core.reading.state === "ready" && machine
      ? { state: "ready", observation: machine }
      : machine
        ? { state: "stale", reason: "disconnected", previous: machine }
        : { state: "absent" };

  return (
    <WorkRoute
      route="settings"
      teaching={SETTINGS_TEACHING}
      documentKey={documentKey}
      status={{
        says:
          core.error ??
          (core.loading && !core.value
            ? "Loading Settings…"
            : core.loading
              ? "Refreshing Settings…"
              : null),
        blocked: Boolean(core.error),
        detail: core.error,
        readiness: core.error ? "blocked" : core.loading ? "pending" : "ready",
      }}
      timeline={timeline.owner}
    >
      <PaneSplit
        id="settings-split"
        axis="horizontal"
        grow
        resize={{ target: "end", defaultSize: 320, minSize: 280, minOtherSize: 360 }}
        start={
          <Pane title="This machine" scroll="auto" busy={core.loading}>
            <main
              data-surface="page"
              className="h-full w-full min-w-0 overflow-x-hidden overflow-y-auto px-3 py-2"
              aria-label="settings"
            >
              <div className="mx-auto w-full max-w-3xl">
                <SettingsBody
                  reading={reading}
                  fixture={false}
                  shell={host.surface}
                  group={section === "none" ? null : section}
                  session={session || undefined}
                  onGroup={(next) => setParams({ section: next ?? "none" })}
                />
              </div>
            </main>
          </Pane>
        }
        end={
          <Pane title="Settings" scroll="auto" busy={core.loading}>
            <div className="flex flex-col gap-3">
              <Sheet
                slot={settingsSheet}
                work={null}
                read={core.value}
                reading={core.reading}
                target={target}
                search={search}
                onSettingSaved={() => core.refresh()}
              />
              <SettingsJsonEditor
                read={core.value}
                target={target}
                onSaved={() => core.refresh()}
              />
            </div>
          </Pane>
        }
      />
    </WorkRoute>
  );
}

type JsonDraft = {
  readonly owner: string;
  readonly tier: "user" | "firm" | "project";
  readonly text: string;
  readonly baseSha256: string | null;
};

/** CodeMirror 6 JSON editor over declared tiered setting homes, saving via `writeSettingTier` (`home_write`). */
function SettingsJsonEditor({
  read,
  target,
  onSaved,
}: {
  read: SettingsData | undefined;
  target: import("@pe/host-contracts/agent").ExecutionTarget | null;
  onSaved: () => void;
}) {
  const owners = useMemo(
    () =>
      Object.entries(settingOwners)
        .filter(([, entry]) => entry.bindings.length > 0)
        .map(([key]) => key),
    [],
  );
  const [owner, setOwner] = useState<string>(() => owners[0] ?? "");
  const [tier, setTier] = useState<"user" | "firm" | "project">("user");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<JsonDraft | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const cmd = useCommand();

  if (!owners.length) return null;
  const tiers = read?.settings?.[owner] ?? [];
  const currentTier = tiers.find((entry) => entry.tier === tier);
  const canonical = JSON.stringify(currentTier?.json ?? {}, null, 2);
  const activeDraft = draft && draft.owner === owner && draft.tier === tier ? draft : null;
  const value = activeDraft ? activeDraft.text : canonical;
  const problems = jsonTextProblems(value);

  const saveJson = async () => {
    setSaid(null);
    if (problems.length) {
      setSaid(problems[0]?.message ?? "Fix JSON syntax errors before saving");
      return;
    }
    if (!currentTier?.home) {
      setSaid(currentTier?.notFound ?? `No ${tier} home was read`);
      return;
    }
    const registry = Object.hasOwn(settingOwners, owner) ? settingOwners[owner] : undefined;
    if (!registry) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      setSaid(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setSaid("Settings JSON must be an object");
      return;
    }
    const dest = target?.kind === "document" ? target : { kind: "host" as const };
    const changes: { path: [string, ...string[]]; value: unknown }[] = [];
    for (const binding of registry.bindings) {
      const nextVal = binding.home.path.reduce<unknown>(
        (acc, seg) =>
          acc && typeof acc === "object" && Object.hasOwn(acc, seg)
            ? (acc as Record<string, unknown>)[seg]
            : undefined,
        parsed,
      );
      if (nextVal === undefined) continue;
      if (!registry.accepts(binding.home.path, nextVal, tier)) {
        setSaid(`${binding.name}: value not accepted at ${tier} tier`);
        return;
      }
      const [first, ...rest] = binding.home.path;
      if (first === undefined) continue;
      changes.push({ path: [first, ...rest], value: nextVal });
    }
    const [first, ...rest] = changes;
    if (!first) {
      setSaid("No declared keys changed");
      return;
    }
    const outcome = await cmd.run(writeSettingTier, dest, {
      owner,
      tier,
      changes: [first, ...rest],
      expectedSha256: activeDraft ? activeDraft.baseSha256 : currentTier.sha256,
    });
    if (outcome.kind === "failed" || outcome.kind === "held") {
      setSaid(outcome.kind === "failed" ? outcome.error : outcome.notice);
      return;
    }
    if (outcome.kind !== "done") return;
    setDraft(null);
    setSaid(`Saved ${changes.length} setting${changes.length === 1 ? "" : "s"} at ${tier}`);
    onSaved();
  };

  return (
    <section
      aria-label="Settings JSON editor"
      className="flex flex-col gap-2 border-t border-line pt-2 t-small"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          kind="quiet"
          pressed={open}
          label={open ? "Hide JSON editor" : "Edit settings JSON"}
          onPress={() => setOpen((was) => !was)}
        >
          {open ? "Hide JSON" : "JSON editor"}
        </Button>
        {open ? (
          <>
            <select
              aria-label="Setting owner"
              value={owner}
              onChange={(event) => {
                setOwner(event.target.value);
                setDraft(null);
                setSaid(null);
              }}
            >
              {owners.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <select
              aria-label="Setting tier"
              value={tier}
              onChange={(event) => {
                setTier(event.target.value as "user" | "firm" | "project");
                setDraft(null);
                setSaid(null);
              }}
            >
              <option value="user">user</option>
              <option value="firm">firm</option>
              <option value="project">project</option>
            </select>
            <Button
              kind="quiet"
              label={`Save JSON to ${tier} home`}
              busy={cmd.pending}
              refusal={
                !currentTier?.home
                  ? (currentTier?.notFound ?? `No ${tier} home`)
                  : problems.length
                    ? problems[0]!.message
                    : null
              }
              onPress={() => void saveJson()}
            >
              Save JSON
            </Button>
          </>
        ) : null}
      </div>
      {open ? (
        <>
          <CodeEditor
            value={value}
            onChange={
              currentTier
                ? (next) =>
                    setDraft((prev) =>
                      prev && prev.owner === owner && prev.tier === tier
                        ? { ...prev, text: next }
                        : { owner, tier, text: next, baseSha256: currentTier.sha256 },
                    )
                : undefined
            }
            aria-label={`${owner} ${tier} settings JSON`}
          />
          {said ? <OutcomeLine kind="advisory" label={said} /> : null}
        </>
      ) : null}
    </section>
  );
}
