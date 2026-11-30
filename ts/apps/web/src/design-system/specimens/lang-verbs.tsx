import { Row } from "@pe/kit/lang/row";
import { StateCell } from "@pe/kit/lang/cell";
import type { Rung } from "@pe/kit/lang/attention";
import { Fragment, useState } from "react";
import { RefreshCw, Save, Upload } from "lucide-react";

import { SelectInRevitIcon, SelectionBoxKey } from "@pe/kit/lang/gesture-glyph";
import { ActionGroup, Button } from "@pe/kit/lang/button";
import { WriteAction } from "@pe/kit/lang/write-action";
import { HotkeyCommand, HotkeyHint } from "#/components/lang/hotkey-command";
import { Section } from "@pe/kit/lang/section";

import { ShedWords } from "@pe/kit/lang/shed-words";
import { SpecimenFrame } from "./recipe-grid";
import { SituationAction } from "#/route/situation-verbs";

const noop = () => {};

/** A read verb, fresh or with Work Revit changed since the read: stale, the verb wears the mark. */
const handleOf = (changed: boolean) =>
  ({
    manifest: { actions: { read: { rereads: "work" } } },
    readings: {},
    work: { changed },
    outcome: null,
    busy: null,
    stop: noop,
  }) as never;
const readVerb = {
  label: "read families",
  says: "Read the drafted families from this exact document.",
  refusal: null,
  count: null,
  run: noop,
} as never;

const KINDS = ["quiet", "framed", "commit"] as const;

/** A plan-then-apply verb on a fake route: its plan rests on `input`, and moving it makes it stale. */
function WriteActionSpecimen() {
  const [input, setInput] = useState(1);
  const [rest, setRest] = useState<number | null>(null);
  const held = rest === input;
  return (
    <div className="flex items-center gap-3">
      <WriteAction
        label="plan heal"
        says="Plan healing 2 caps from the current Work"
        held={
          held
            ? {
                word: "heal · planned 2",
                summary: "2 pass · 0 refused",
                cells: [
                  {
                    key: "12",
                    label: "duct 12 end 1",
                    before: "open",
                    after: "capped",
                    author: "pea",
                  },
                  {
                    key: "18",
                    label: "duct 18 end 0",
                    before: "open",
                    after: "capped",
                    author: "human",
                  },
                ],
              }
            : null
        }
        stale={rest !== null && !held ? "changed since plan" : null}
        plan={async () => {
          setRest(input);
          return null;
        }}
        apply={{
          label: "apply heal",
          says: "Heal what the plan sealed, in one transaction",
          run: async () => {
            setRest(null);
            return null;
          },
          done: "healed 2",
        }}
      />
      <Button kind="quiet" label="change the inputs" onClick={() => setInput((n) => n + 1)}>
        change the inputs
      </Button>
    </div>
  );
}

export function LangPressSpecimens() {
  return (
    <>
      <SpecimenFrame
        name="Attention: rest / reach / hover / focus / selected"
        importPath="@pe/kit/lang/attention"
      >
        <div className="grid grid-cols-5 gap-3">
          {(["rest", "reach", "hover", "cited", "selected"] satisfies Rung[]).map((rung) => (
            <div
              key={rung}
              ref={(el) => {
                el?.querySelectorAll(".dl-row, .dl-cell, button").forEach((target) =>
                  target.setAttribute("data-reach", rung),
                );
              }}
            >
              <span className="t-small">{rung}</span>
              <Row label="Supply duct" onClick={noop} />
              <StateCell scale="row" value="420" unit={{ label: "cfm" }} onCommit={noop} />
              <Button kind="quiet" label="Frame duct" onClick={noop}>
                Frame duct
              </Button>
            </div>
          ))}
        </div>
      </SpecimenFrame>
      <SpecimenFrame name="ShedWords" importPath="@pe/kit/lang/shed-words">
        <div className="flex flex-col gap-1 t-small">
          {[220, 120, 70, 30].map((width) => (
            <div key={width} className="flex items-center gap-2">
              <span className="w-10 face-mono text-ink-mute">{width}</span>
              <span className="flex border border-line" style={{ width }}>
                <ShedWords>
                  Sonnet 5.5
                  <span className="text-ink-2">High</span>
                </ShedWords>
              </span>
            </div>
          ))}
        </div>
      </SpecimenFrame>
      <SpecimenFrame name="Select and Selection Box" importPath="@pe/kit/lang/gesture-glyph">
        <div className="flex items-center gap-3">
          <SelectInRevitIcon aria-label="Select" />
          <SelectionBoxKey />
        </div>
      </SpecimenFrame>
      <SpecimenFrame
        name="HotkeyCommand · modifier symbols / written chord / name + chord"
        importPath="#/components/lang/hotkey-command"
      >
        <div className="flex flex-wrap gap-4">
          <HotkeyHint hotkey="Mod+Shift+K" face="compact" />
          {(["compact", "medium", "full"] as const).map((face) => (
            <HotkeyCommand
              key={face}
              face={face}
              label={`Save fixture (${face})`}
              word="Save"
              hotkey="Mod+Shift+S"
              invoke={noop}
              bind={false}
            />
          ))}
        </div>
      </SpecimenFrame>
      <SpecimenFrame
        name="Button · kind × state (rest, pressed, refused, busy, icon-only)"
        importPath="@pe/kit/lang/button"
      >
        <div className="grid grid-cols-[auto_repeat(5,auto)] items-center justify-start gap-x-4 gap-y-2">
          {KINDS.map((kind) => (
            <Fragment key={kind}>
              <span className="t-small face-mono text-ink-2">{kind}</span>
              <Button
                kind={kind}
                label="save profile"
                icon={Save}
                reason="Writes the profile"
                onClick={noop}
              >
                save profile
              </Button>
              <Button kind={kind} label="raw json" pressed onClick={noop}>
                raw json
              </Button>
              <Button
                kind={kind}
                label="sync to .r10"
                refusal="no .r10 target is bound"
                onClick={noop}
              >
                sync to .r10
              </Button>
              <Button kind={kind} label="apply" busy onClick={noop}>
                apply
              </Button>
              <Button kind={kind} label="Refresh the read" icon={RefreshCw} onClick={noop} />
            </Fragment>
          ))}
          <span className="t-small face-mono text-ink-2">nav</span>
          <Button kind="nav" direction="back" label="all types" onClick={noop}>
            all types
          </Button>
          <Button kind="nav" direction="forward" label="open" onClick={noop}>
            open
          </Button>
          <Button kind="nav" direction="out" label="open in Explorer" onClick={noop}>
            open in Explorer
          </Button>
        </div>
      </SpecimenFrame>
      <Section label="ActionGroup · blast radius is a label">
        <ActionGroup title="writes beyond the page" radius="document · model · external">
          <Button kind="commit" label="apply to Revit" icon={Upload} onClick={noop}>
            apply to Revit
          </Button>
        </ActionGroup>
      </Section>
      <SpecimenFrame
        name="WriteAction · idle, planning, armed (popover open or closed), stale, committed"
        importPath="@pe/kit/lang/write-action"
      >
        <WriteActionSpecimen />
      </SpecimenFrame>
      <SpecimenFrame
        name="Subject reference · rest, its block hovered, lit (token hovered or focused); the picture's badge"
        importPath="@pe/kit/lang/lang.css"
      >
        <div className="grid grid-cols-[auto_auto] items-center justify-start gap-x-4 gap-y-2 t-prose">
          <span className="t-small face-mono text-ink-2">rest</span>
          <span>
            ends open at{" "}
            <button type="button" className="subject-ref">
              9×9 transition<span className="subject-mark">1</span>
            </button>
          </span>
          <span className="t-small face-mono text-ink-2">block</span>
          <span data-subject-text="" data-lit="">
            ends open at{" "}
            <button type="button" className="subject-ref">
              9×9 transition<span className="subject-mark">1</span>
            </button>
          </span>
          <span className="t-small face-mono text-ink-2">lit</span>
          <span>
            ends open at{" "}
            <button type="button" className="subject-ref" data-lit="">
              9×9 transition<span className="subject-mark">1</span>
            </button>
          </span>
          <span className="t-small face-mono text-ink-2">badge</span>
          <svg width="64" height="24" aria-hidden>
            <g className="subject-badge" transform="translate(12 12)">
              <circle r={9} />
              <text y={3.5} textAnchor="middle">
                1
              </text>
            </g>
            <g className="subject-badge" data-lit="" transform="translate(40 12)">
              <circle r={9} />
              <text y={3.5} textAnchor="middle">
                2
              </text>
            </g>
          </svg>
        </div>
      </SpecimenFrame>
      <Section label="SituationAction · fresh · stale (caution edge and wash)">
        <span className="inline-flex gap-2">
          <SituationAction handle={handleOf(false)} name="read" action={readVerb} chord="R" />
          <SituationAction handle={handleOf(true)} name="read" action={readVerb} chord="R" />
        </span>
      </Section>
    </>
  );
}
