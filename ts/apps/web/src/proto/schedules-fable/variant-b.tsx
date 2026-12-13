/**
 * B · Standards desk. The firm's library is the subject and the project is what it is held against.
 * Left: batches, fragments and schedule specs. Middle: the picked spec as an outline or as JSON.
 * Right: what the spec composes to, what applying it would change, and the live rows it governs.
 */
import { useMemo, useState } from "react";
import { Code } from "@pe/ui/editor";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, OutcomeDetails, Switcher } from "@pe/ui/write";
import { adoptSpec, planFor, scheduleFor, useWork, type ProjectSchedule } from "./model.ts";
import { FactBar, Sheet, type ActiveCell } from "./sheet.tsx";
import {
  batchMembers,
  capture,
  compose,
  fragmentFields,
  headerOf,
  usersOf,
  type ComposedField,
  type Plan,
} from "./spec.ts";
import {
  ApplyButton,
  PlanView,
  PlanWord,
  SourceChip,
  SpecJson,
  SpecOutline,
  kindOf,
  libraryOf,
} from "./specui.tsx";
import type { VariantProps } from "./mount.tsx";

type Shelf =
  | { readonly head: string }
  | { readonly path: string; readonly source: string }
  | { readonly orphan: ProjectSchedule };
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function StandardsDesk({ search, go }: VariantProps) {
  const s = useWork();
  const picked = search.spec ?? "MechEquip/Fan";
  const [face, setFace] = useState<"outline" | "json">("outline");
  const library = useMemo(() => libraryOf(s.texts), [s.texts]);
  const orphans = s.schedules.filter((x) => !x.spec);
  const nodes = useMemo((): Node<Shelf>[] => {
    const shelf = (head: string, kind: string) => ({
      key: `h:${head}`,
      item: { head },
      children: library
        .filter((e) => e.kind === kind)
        .map((e) => ({ key: e.path, item: { path: e.path, source: e.source } })),
    });
    return [
      shelf("Batches", "batch"),
      shelf("Fragments", "fragment"),
      shelf("Schedule specs", "schedule"),
      ...(orphans.length
        ? [
            {
              key: "h:orphans",
              item: { head: "In the project, no spec" },
              children: orphans.map((o) => ({ key: `capture:${o.id}`, item: { orphan: o } })),
            },
          ]
        : []),
    ];
  }, [library, orphans]);
  const plans = useMemo(
    () =>
      new Map(
        library.filter((e) => e.kind === "schedule").map((e) => [e.path, planFor(s, e.path)]),
      ),
    [s, library],
  );
  const of = useCollection<Shelf>({
    nodes,
    text: (e) =>
      "head" in e
        ? e.head
        : "orphan" in e
          ? e.orphan.def.name
          : `${e.path} ${plans.get(e.path)?.name ?? ""}`,
    selected: new Set([picked]),
    onPick: (key) => go({ spec: key }),
  });
  const orphan = picked.startsWith("capture:")
    ? orphans.find((o) => o.id === picked.slice(8))
    : undefined;
  const entry = library.find((e) => e.path === picked);
  const kind = kindOf(picked);

  return (
    <Split
      id="sf-b-shelf"
      axis="row"
      sized={{ side: "start", px: 290 }}
      startSide={{ floor: 220, fold: "Standards" }}
      start={
        <Pane title="Firm standards" body="flush" scroll="clip">
          <div className="min-h-0 flex-1">
            <List
              of={of}
              label="Firm standards"
              search="always"
              row={(e) =>
                "head" in e
                  ? { title: e.head }
                  : "orphan" in e
                    ? { title: e.orphan.def.name, meta: "capture" }
                    : kindOf(e.path) === "schedule"
                      ? {
                          title: nameOf(e.path),
                          sub: plans.get(e.path)?.name,
                          trail: plans.get(e.path) && <PlanWord plan={plans.get(e.path)!} />,
                        }
                      : kindOf(e.path) === "fragment"
                        ? {
                            title: nameOf(e.path),
                            meta: `${fragmentFields(s.texts, nameOf(e.path))?.length ?? 0} fields · ${usersOf(s.texts, nameOf(e.path)).length} use it`,
                          }
                        : {
                            title: nameOf(e.path),
                            meta: `${batchMembers(s.texts, e.path).length} schedules`,
                          }
              }
            />
          </div>
        </Pane>
      }
      end={
        orphan ? (
          <CapturePane orphan={orphan} onAdopt={(path) => go({ spec: path })} />
        ) : !entry ? (
          <Pane title={picked}>
            <Empty story="scope" exit="Pick a spec from the shelf.">
              No spec at {picked}.
            </Empty>
          </Pane>
        ) : (
          <Split
            id="sf-b-against"
            axis="row"
            sized={{ side: "end", px: 560 }}
            start={
              <Pane
                title={`${picked}.json`}
                body="flush"
                scroll="clip"
                actions={
                  <>
                    <SourceChip source={entry.source} />
                    {kind !== "batch" && (
                      <Switcher
                        label="Face"
                        value={face}
                        options={[
                          { value: "outline", label: "Outline" },
                          { value: "json", label: "JSON" },
                        ]}
                        onChange={setFace}
                      />
                    )}
                  </>
                }
              >
                {kind === "batch" || face === "json" ? (
                  <SpecJson key={picked} path={picked} />
                ) : (
                  <div className="min-h-0 flex-1 overflow-auto p-gutter" data-scroll="">
                    <SpecOutline path={picked} onOpen={(path) => go({ spec: path })} />
                  </div>
                )}
              </Pane>
            }
            end={
              kind === "batch" ? (
                <BatchPane path={picked} onOpen={(path) => go({ spec: path })} />
              ) : (
                <AgainstPane path={picked} />
              )
            }
          />
        )
      }
    />
  );
}

/** A spec's composed columns as a ribbon: each fragment is a band, so the includes read as structure. */
function Ribbon({ fields }: { fields: readonly ComposedField[] }) {
  const bands: { origin: string | null; fields: ComposedField[] }[] = [];
  for (const f of fields) {
    const last = bands.at(-1);
    if (last && last.origin === f.origin) last.fields.push(f);
    else bands.push({ origin: f.origin, fields: [f] });
  }
  return (
    <div className="sf-ribbon" data-scroll="">
      {bands.map((band, i) => (
        <div key={i} className="sf-ribbon-band" data-inline={band.origin === null || undefined}>
          <span className="caps text-ink-2">{band.origin ?? "inline"}</span>
          <div className="flex">
            {band.fields.map((f) => (
              <span
                key={f.ParameterName}
                className="sf-ribbon-col"
                data-hidden={f.IsHidden || undefined}
                data-hint={f.ParameterName}
              >
                {headerOf(f)}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function AgainstPane({ path }: { path: string }) {
  const s = useWork();
  const [active, setActive] = useState<ActiveCell | null>(null);
  const kind = kindOf(path);
  const composed = kind === "schedule" ? compose(s.texts, path) : null;
  const fragment =
    kind === "fragment"
      ? (fragmentFields(s.texts, path.slice(8)) ?? []).map((f) => ({ ...f, origin: path.slice(8) }))
      : null;
  const schedule = scheduleFor(s, path);
  return (
    <Pane title="Against the open project" body="flush" scroll="clip">
      <div className="grid flex-none gap-2 border-b border-line p-gutter">
        <Ribbon fields={composed?.fields ?? fragment ?? []} />
        <PlanView path={path} />
      </div>
      {kind === "schedule" &&
        (schedule ? (
          <>
            <FactBar
              active={active}
              hint={`${schedule.def.name} as the project holds it now · live rows, editable`}
            />
            <Sheet key={schedule.id} schedule={schedule} onActive={setActive} />
          </>
        ) : (
          <Empty story="scope" exit="Create it from the spec to see its rows.">
            This project has no such schedule yet.
          </Empty>
        ))}
    </Pane>
  );
}

const TALLY: readonly Plan["action"][] = ["create", "update", "match", "invalid"];

function BatchPane({ path, onOpen }: { path: string; onOpen: (path: string) => void }) {
  const s = useWork();
  const plans = useMemo(
    () => batchMembers(s.texts, path).map((member) => planFor(s, member)),
    [s, path],
  );
  const nodes = useMemo(
    () => plans.map((plan): Node<Plan> => ({ key: plan.path, item: plan })),
    [plans],
  );
  const of = useCollection<Plan>({
    nodes,
    text: (plan) => `${plan.name} ${plan.path} ${plan.action}`,
    onPick: onOpen,
  });
  const todo = plans.filter((x) => x.action === "create" || x.action === "update");
  const runs = s.receipts.filter((r) => r.kind === "spec");
  return (
    <Pane
      title={`Batch against the open project · ${plans.length} schedules`}
      body="flush"
      scroll="clip"
      actions={
        <ApplyButton paths={todo.map((x) => x.path)} label={`apply batch · ${todo.length}`} />
      }
    >
      <p className="flex h-row flex-none items-center gap-3 border-b border-line px-gutter font-mono">
        {TALLY.map((action) => {
          const n = plans.filter((x) => x.action === action).length;
          return n ? (
            <span key={action}>
              {n} {action}
            </span>
          ) : null;
        })}
        <span data-tone="caution">
          {plans.filter((x) => x.missing.length && x.action !== "invalid").length} skip fields
        </span>
      </p>
      <div className="min-h-0 flex-1">
        <List
          of={of}
          label="Batch members"
          search={{ label: "Batch members", placeholder: "name or action" }}
          row={(plan) => ({
            title: plan.name,
            sub: plan.missing.length ? (
              <span data-tone="caution">skips {plan.missing.join(", ")}</span>
            ) : plan.diffs.length ? (
              plan.diffs.map((d) => d.says).join(" · ")
            ) : undefined,
            meta: `${plan.fields} fields`,
            trail: <PlanWord plan={plan} />,
          })}
        />
      </div>
      {runs.length > 0 && (
        <div
          className="max-h-40 flex-none overflow-auto border-t border-line p-gutter"
          data-scroll=""
        >
          {runs.map((r) => (
            <div
              key={r.id}
              className="flex flex-wrap items-baseline gap-2"
              data-tone={r.ok ? "done" : "caution"}
            >
              <span>{r.says}</span>
              <OutcomeDetails detail={r.lines.join("\n")} />
            </div>
          ))}
        </div>
      )}
    </Pane>
  );
}

function CapturePane({
  orphan,
  onAdopt,
}: {
  orphan: ProjectSchedule;
  onAdopt: (path: string) => void;
}) {
  const s = useWork();
  const captured = useMemo(() => capture(s.texts, orphan.def), [s.texts, orphan.def]);
  const path = `Captured/${orphan.def.name.replace(/ Schedule$/, "")}`;
  return (
    <Pane
      title={`Capture ${orphan.def.name}`}
      actions={
        <Button
          kind="commit"
          label="adopt into the library"
          onPress={() => {
            adoptSpec(orphan.id, path, captured.text);
            onAdopt(path);
          }}
        />
      }
    >
      <div className="grid gap-2">
        <p>
          Structure only: category, fields, headers, groups, combined columns, hidden fields, sort
          and filters. Never a cell value.
        </p>
        <p className="text-ink-2">
          {captured.folded.length
            ? `${captured.folded.length} runs of fields equal a firm fragment and were folded: ${captured.folded.join(", ")}.`
            : "No run of fields equals a firm fragment, so every field is written inline."}
        </p>
        <Code code={captured.text} lang="json" title={`${path}.json`} lines={40} />
      </div>
    </Pane>
  );
}
