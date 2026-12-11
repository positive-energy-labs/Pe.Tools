import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  bindFile,
  feedDepSchema,
  readWorks,
  writeSettingTier,
  type Machine,
  type Reading,
} from "@pe/host-contracts/agent";
import { hostRead } from "@pe/host-contracts/agent/route";
import { SETTINGS_SECTIONS } from "../../../../packages/host-contracts/src/agent/settings-sections.ts";
import { settingOwners } from "@pe/mcps/product-contracts";
import { JsonEditor, problemsOf } from "@pe/ui/editor";
import { Pane, Split } from "@pe/ui/pane";
import { Button, OutcomeLine, Switcher, type Outcome } from "@pe/ui/write";
import { SettingsBody } from "#/machine/body";
import { useSurfaceHost } from "#/navigation/surface-host";
import { machine } from "#/settings/contract";
import { settingsSheet } from "#/settings/sheet";
import { useRead } from "#/work/use-read";
import { useRouteSearchParams } from "#/work/search-params";
import { Sheet } from "#/work/sheet";
import { useCommand } from "#/work/use-command";
import { useWorkTimeline } from "#/work/use-timeline";
import { WorkRoute } from "#/work/work-route";

const loaded = hostRead(machine);
type SettingsData = z.output<typeof loaded.output>["value"];
type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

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

  const core = useRead<SettingsData>(loaded, {}, { target, fixture });
  const coreLoading = core.status === "loading";

  const coreWorks = useMemo(
    () => readWorks(core.deps.map((dep) => feedDepSchema.parse(dep))),
    [core.deps],
  );
  const timelineWorks = useMemo(
    () =>
      coreWorks.length
        ? coreWorks
        : Object.keys(settingOwners).map((owner) =>
            bindFile({ home: "user", path: `Settings/${owner}.json` }),
          ),
    [coreWorks],
  );
  const timeline = useWorkTimeline({
    works: timelineWorks,
    document: documentKey,
    route: "settings",
  });

  const machine = core.data?.machine as Machine | undefined;
  const reading: Reading<Machine> =
    core.status === "ready" && machine
      ? { state: "ready", observation: machine }
      : machine
        ? { state: "stale", reason: "disconnected", previous: machine }
        : { state: "absent" };

  return (
    <WorkRoute
      route="settings"
      documentKey={documentKey}
      status={{
        says:
          core.error ??
          (coreLoading && !core.data
            ? "Loading Settings…"
            : coreLoading
              ? "Refreshing Settings…"
              : null),
        blocked: Boolean(core.error),
        detail: core.error,
        readiness: core.error ? "blocked" : coreLoading ? "pending" : "ready",
      }}
      timeline={timeline.owner}
    >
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
            busy={coreLoading}
          >
            <main aria-label="settings" className="mx-auto w-full max-w-192">
              <SettingsBody
                reading={reading}
                fixture={false}
                shell={host.surface}
                group={section === "none" ? null : section}
                session={session || undefined}
                onGroup={(next) => setParams({ section: next ?? "none" })}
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
            busy={coreLoading}
          >
            <div className="flex flex-col gap-3">
              <Sheet
                slot={settingsSheet}
                work={null}
                read={core.data}
                target={target}
                search={search}
                onSettingSaved={() => core.refresh()}
              />
              <SettingsJsonEditor read={core.data} target={target} onSaved={() => core.refresh()} />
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
  const [said, setSaid] = useState<Outcome | null>(null);
  const cmd = useCommand();

  if (!owners.length) return null;
  const tiers = read?.settings?.[owner] ?? [];
  const currentTier = tiers.find((entry) => entry.tier === tier);
  const canonical = JSON.stringify(currentTier?.json ?? {}, null, 2);
  const activeDraft = draft && draft.owner === owner && draft.tier === tier ? draft : null;
  const value = activeDraft ? activeDraft.text : canonical;
  const problems = problemsOf(value);
  const no = (text: string) => setSaid({ kind: "refused", text });

  const saveJson = async () => {
    setSaid(null);
    if (problems.length) return no(problems[0]?.message ?? "Fix JSON syntax errors before saving");
    if (!currentTier?.home) return no(currentTier?.notFound ?? `No ${tier} home was read`);
    const registry = Object.hasOwn(settingOwners, owner) ? settingOwners[owner] : undefined;
    if (!registry) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      return no(error instanceof Error ? error.message : String(error));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return no("Settings JSON must be an object");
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
        no(`${binding.name}: value not accepted at ${tier} tier`);
        return;
      }
      const [first, ...rest] = binding.home.path;
      if (first === undefined) continue;
      changes.push({ path: [first, ...rest], value: nextVal });
    }
    const [first, ...rest] = changes;
    if (!first) {
      setSaid({ kind: "advisory", text: "No declared keys changed" });
      return;
    }
    const outcome = await cmd.run(writeSettingTier, dest, {
      owner,
      tier,
      changes: [first, ...rest],
      expectedSha256: activeDraft ? activeDraft.baseSha256 : currentTier.sha256,
    });
    if (outcome.kind === "failed" || outcome.kind === "held") {
      if (outcome.kind === "failed") setSaid({ kind: "error", text: outcome.error });
      else no(outcome.notice);
      return;
    }
    if (outcome.kind !== "done") return;
    setDraft(null);
    setSaid({
      kind: "ok",
      text: `Saved ${changes.length} setting${changes.length === 1 ? "" : "s"} at ${tier}`,
    });
    onSaved();
  };

  return (
    <section
      aria-label="Settings JSON editor"
      className="flex flex-col gap-2 border-t border-line pt-2"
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
            <Switcher
              label="Setting tier"
              value={tier}
              options={(["user", "firm", "project"] as const).map((t) => ({ value: t, label: t }))}
              onChange={(next) => {
                setTier(next);
                setDraft(null);
                setSaid(null);
              }}
            />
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
          <JsonEditor
            value={value}
            onChange={(next) => {
              if (currentTier)
                setDraft((prev) =>
                  prev && prev.owner === owner && prev.tier === tier
                    ? { ...prev, text: next }
                    : { owner, tier, text: next, baseSha256: currentTier.sha256 },
                );
            }}
            aria-label={`${owner} ${tier} settings JSON`}
          />
          {said ? <OutcomeLine {...said} /> : null}
        </>
      ) : null}
    </section>
  );
}
