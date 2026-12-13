/**
 * Slide-over Engine & Holdings Cockpit (`@pe/ui/tactile` Drawer).
 *
 * Opens in place in the top layer whenever the user clicks any engine in the Top Engine Strip,
 * any red `waiting on a dialog` / `boot blocked` alert, or an engine row in Year Chart.
 * Fuses Neon B's Workshared Holdings Manifest + Fable B's inline dialog cards + Neon D's
 * observationId TTL & focus-safe seat readout + Muse Pivot 3's Target-Receipt Pea Handover.
 */
import { useState } from "react";
import { Section } from "@pe/ui/pane";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Switcher } from "@pe/ui/write";
import {
  acquisitionOf,
  docsOf,
  planeHref,
  sessionArg,
  sessionLabel,
  type Session,
} from "./model.ts";
import {
  BlockingModalPanel,
  Cli,
  DocVerbs,
  Health,
  HoldingsManifest,
  PeaHandoverPanel,
  Plate,
  RefusalNote,
  SessionWords,
} from "./parts.tsx";
import { useDesk } from "./store.tsx";

const framed = { "data-control": "framed" } as const;
const quiet = { "data-control": "quiet" } as const;

function SessionControlsBar({ session }: { session: Session }) {
  const desk = useDesk();
  const docs = docsOf(desk.world, session.key);
  const dirty = docs.filter((d) => d.modified && !d.acquisition);
  const foreign =
    session.custody === "foreign" ? (session.refusal?.says ?? "Foreign custody") : null;
  const noHr =
    session.reload === "hot"
      ? null
      : "Installed sessions have no hot reload; only a checkout dev session does.";

  const [resetOpen, setResetOpen] = useState(false);
  const [resetPolicy, setResetPolicy] = useState<"keep" | "discard">("keep");
  const [stopOpen, setStopOpen] = useState(false);
  const [stopPolicy, setStopPolicy] = useState<"keep" | "discard">("keep");

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        kind="framed"
        label="HR"
        hint="Hot-apply checkout changes without closing documents"
        refusal={foreign ?? noHr}
        onPress={() => desk.hr(session.key, false)}
      />
      <Button
        kind="framed"
        label="Cold Restart"
        hint="Fresh build, reopens saved documents"
        refusal={foreign ?? (session.payload === "checkout" ? null : "Checkout dev sessions only.")}
        onPress={() => desk.hr(session.key, true)}
      />

      <Popover open={resetOpen} onOpenChange={setResetOpen}>
        <PopoverTrigger {...framed} aria-disabled={!!foreign || undefined}>
          Recover / Reset…
        </PopoverTrigger>
        <PopoverContent aria-label={`Reset ${sessionLabel(session)}`} side="bottom" align="end">
          <PopoverTitle>Recover / Reset {sessionLabel(session)}</PopoverTitle>
          <div className="r2o-form mt-2">
            <p className="m-0 text-ink-2">
              Dismisses dialogs, cancels stalled work, and closes documents.{" "}
              {dirty.length > 0
                ? `${dirty.length} modified document${dirty.length === 1 ? "" : "s"} open.`
                : "No unsaved documents."}
            </p>
            <Switcher
              label="Unsaved policy"
              value={resetPolicy}
              onChange={setResetPolicy}
              options={[
                { value: "keep", label: "Keep unsaved open" },
                { value: "discard", label: "Discard & close" },
              ]}
            />
            <Cli text={`pe-revit session reset ${sessionArg(session)} --unsaved ${resetPolicy}`} />
            <div className="flex justify-end gap-1.5">
              <PopoverClose {...quiet}>Cancel</PopoverClose>
              <Button
                kind="commit"
                label="Run Reset"
                refusal={foreign}
                onPress={() => {
                  desk.reset(session.key, resetPolicy);
                  setResetOpen(false);
                }}
              />
            </div>
          </div>
        </PopoverContent>
      </Popover>

      <Popover open={stopOpen} onOpenChange={setStopOpen}>
        <PopoverTrigger {...quiet} aria-disabled={!!foreign || undefined}>
          Stop…
        </PopoverTrigger>
        <PopoverContent aria-label={`Stop ${sessionLabel(session)}`} side="bottom" align="end">
          <PopoverTitle>Stop {sessionLabel(session)}</PopoverTitle>
          <div className="r2o-form mt-2">
            <p className="m-0 text-ink-2">
              {dirty.length > 0
                ? `${dirty.length} unsaved document(s) open — choose keep or discard explicitly.`
                : `${docs.length} open document(s), none modified.`}
            </p>
            <Switcher
              label="Unsaved policy"
              value={stopPolicy}
              onChange={setStopPolicy}
              options={[
                { value: "keep", label: "Save then stop" },
                { value: "discard", label: "Discard & stop" },
              ]}
            />
            {dirty.length > 0 && stopPolicy === "discard" && (
              <div data-damage="" className="rounded-(--radius) px-2 py-1 text-small">
                Human-only act: unsaved edits in {dirty.map((d) => d.title).join(", ")} will be
                dropped.
              </div>
            )}
            <Cli text={`pe-revit session stop ${sessionArg(session)} --unsaved ${stopPolicy}`} />
            <div className="flex justify-end gap-1.5">
              <PopoverClose {...quiet}>Cancel</PopoverClose>
              <Button
                kind="commit"
                label={stopPolicy === "discard" && dirty.length ? "Discard & Stop" : "Stop Revit"}
                refusal={foreign}
                onPress={() => {
                  desk.stop(session.key, stopPolicy);
                  setStopOpen(false);
                }}
              />
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function CockpitDrawer({
  sessionKey,
  onClose,
}: {
  sessionKey: string | null;
  onClose: () => void;
}) {
  const { world } = useDesk();
  const session = sessionKey ? (world.sessions.find((s) => s.key === sessionKey) ?? null) : null;
  const docs = session ? docsOf(world, session.key) : [];
  const acquisitions = session ? world.acquisitions.filter((a) => a.session === session.key) : [];

  return (
    <Drawer
      open={!!session}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      side="right"
      modal
    >
      <DrawerContent className="r2o-cockpit-drawer">
        {session && (
          <div className="flex flex-col gap-3">
            {/* Drawer Header */}
            <div className="flex items-start justify-between gap-2 border-b border-line pb-2.5">
              <div className="min-w-0">
                <DrawerTitle className="flex flex-wrap items-center gap-2">
                  <Plate year={session.year} />
                  <span className="truncate">{sessionLabel(session)}</span>
                  <Health s={session} compact />
                </DrawerTitle>
                <DrawerDescription className="mt-0.5">
                  <SessionWords s={session} />
                </DrawerDescription>
              </div>
              <DrawerClose {...quiet}>Close</DrawerClose>
            </div>

            {/* Process Telemetry Strip */}
            <div
              data-ground="page"
              className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-(--radius) border border-line p-2.5 sm:grid-cols-4"
            >
              <div>
                <div className="caps text-small text-ink-2">Revit / PID</div>
                <div className="font-mono font-strong">
                  {session.year} · {session.pid ?? "pending"}
                </div>
              </div>
              <div>
                <div className="caps text-small text-ink-2">Custody</div>
                <div className="font-mono">
                  {session.custody} · {session.payload}
                </div>
              </div>
              <div>
                <div className="caps text-small text-ink-2">Memory</div>
                <div className="font-mono">
                  {session.memoryMb ? `${session.memoryMb.toLocaleString()} MB` : "—"}
                </div>
              </div>
              <div>
                <div className="caps text-small text-ink-2">Uptime</div>
                <div className="font-mono">{session.startedAgo}</div>
              </div>
              {(session.worktree || session.descriptorPath) && (
                <div className="col-span-full truncate border-t border-line pt-1 font-mono text-small text-ink-2">
                  {session.worktree ? `worktree: ${session.worktree} · ` : ""}
                  {session.descriptorPath ?? ""}
                </div>
              )}
            </div>

            {/* Session Controls */}
            <Section label="Session Controls">
              <SessionControlsBar session={session} />
            </Section>

            {/* Foreign Custody Refusal */}
            {session.refusal && <RefusalNote r={session.refusal} />}

            {/* Blocking Modal Peek */}
            {session.dialogs.length > 0 && (
              <Section
                label="Blocking Modal Peek"
                aside={
                  <Chip tone="alarm">
                    {session.dialogs.length} dialog{session.dialogs.length === 1 ? "" : "s"}
                  </Chip>
                }
              >
                <div className="flex flex-col gap-2">
                  {session.dialogs.map((d) => (
                    <BlockingModalPanel key={d.id} session={session} dialog={d} />
                  ))}
                </div>
              </Section>
            )}

            {/* Pea Acquisition Target-Receipt Handover (Muse Pivot 3) */}
            {acquisitions.length > 0 && (
              <Section
                label="Pea Acquisition Target-Receipt Handover"
                aside={<Chip tone="pea">{acquisitions.length} active</Chip>}
              >
                <div className="flex flex-col gap-2.5">
                  {acquisitions.map((acq) => (
                    <PeaHandoverPanel key={acq.id} acquisition={acq} />
                  ))}
                </div>
              </Section>
            )}

            {/* Open Documents & Workshared Holdings Manifest */}
            <Section
              label="Open Documents & Workshared Holdings"
              aside={<span className="font-mono text-small text-ink-2">{docs.length} open</span>}
            >
              {session.custody === "foreign" ? (
                <p className="r2o-dashed m-0 text-ink-2">
                  Unread: this caller cannot inspect documents inside a foreign checkout’s Revit.
                </p>
              ) : docs.length === 0 ? (
                <p className="m-0 text-ink-2">
                  Empty engine bay — pick any file in Timetable or Year Chart to open here.
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  {docs.map((doc) => {
                    const acq = acquisitionOf(world, doc.acquisition);
                    return (
                      <div
                        key={doc.openId}
                        data-ground="page"
                        className="flex flex-col gap-2 rounded-(--radius) border border-line p-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <strong className="truncate">
                              {doc.title}
                              {doc.modified ? " •" : ""}
                            </strong>
                            {doc.active && <Chip tone="done">active</Chip>}
                            {/* Single clean persistence chip — fixes Wave 1 duplicate detached chip bug */}
                            <Chip tone={doc.persistence === "detached" ? "caution" : undefined}>
                              {doc.persistence}
                            </Chip>
                            {doc.workshared && <Chip>workshared</Chip>}
                          </div>
                          <div className="flex items-center gap-1">
                            <a
                              href={planeHref(doc.isFamily ? "family" : "sheet", doc.openId)}
                              data-control="framed"
                              className="r2o-link-btn"
                            >
                              {doc.isFamily ? "Structure →" : "Values →"}
                            </a>
                          </div>
                        </div>

                        <div
                          className="truncate font-mono text-small text-ink-2"
                          data-hint={doc.selector}
                        >
                          {doc.selector}
                        </div>

                        {!acq && <HoldingsManifest doc={doc} />}

                        <DocVerbs doc={doc} session={session} />
                      </div>
                    );
                  })}
                </div>
              )}
            </Section>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
}
