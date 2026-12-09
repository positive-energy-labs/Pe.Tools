/**
 * The element menu: anything on any page that stands for Revit elements (a kit Row's `revit`,
 * or `revitTarget(ids)` spread on any element) answers right-click with Revit's own two verbs,
 * Selection Box and Select, and answers BX (Revit's Selection Box shortcut) under the pointer or
 * focus. One delegate at the root serves every surface; a surface only declares its ids.
 * Double-click stays free. The nearest displayed-observation scope is mandatory.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { SelectInRevitIcon, SelectionBoxKey } from "@pe/kit/lang/key-hint";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent } from "@pe/kit/lang/popover";
import { Button } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { revitTarget } from "@pe/kit/lang/revit-target";
import {
  documentActTargetSchema,
  type ActionAdmission,
  type ActionReceipt,
  type DetachedAction,
} from "@pe/host-contracts/agent";
import {
  elementTargetOf as targetOf,
  prepareElements,
  prepareFamilyPlacements,
  showElementsMessage,
  type ElementTarget as Target,
  type ShowElementsResult,
} from "./element-target.ts";
import { observedElements, readFamilyPlacements, useNativeObservation } from "./observation.tsx";
/** Null and legacy scope declarations form a boundary too: they never inherit a parent scope. */
const revitScope = (scope: Target["scope"] | undefined) => ({
  "data-revit-scope": JSON.stringify(scope ?? null),
});

export type { ShowElementsResult } from "./element-target.ts";

type Submit = (
  admission: ActionAdmission,
  base: string,
  waitMs: number,
) => Promise<ActionReceipt | DetachedAction>;
export const ElementActionSubmission = createContext<Submit>(() => {
  throw Error("This surface has no action submission port.");
});

/**
 * `refProps` for kit `SubjectText`: each Subject token answers this menu with its own element and
 * the displayed-observation scope, which it carries itself because a popover portals it out of the
 * scope's subtree.
 */
export function useRevitSubjectProps() {
  const observation = useNativeObservation();
  return useCallback(
    (id: number) => {
      const target = observedElements(observation, [id]);
      return { ...revitScope(observation.scope), ...revitTarget(target.ids, target.refs) };
    },
    [observation],
  );
}
const SELECTION_BOX_LABEL = "Selection Box in Revit";
/** The right-click verb's name: it section-boxes Revit's {3D} view around the target. */
const SECTION_BOX_LABEL = "Section Box";

/** Box: select and section-box the {3D} view, then zoom to fit. Select: select only. */
export async function showInRevit(
  target: Target,
  selectOnly: boolean,
  submitAction: Submit,
): Promise<ShowElementsResult> {
  const act = documentActTargetSchema.safeParse(
    // A scope read back from a DOM declaration may be a bare legacy string; it carries no act.
    target.scope && typeof target.scope === "object" && "act" in target.scope
      ? target.scope.act
      : null,
  ).data;
  let prepared = prepareElements(target, selectOnly);
  if (prepared.kind === "refused") return prepared;
  if (!act || act.key !== prepared.document)
    return {
      kind: "refused",
      code: "stale-fence",
      message: "The displayed document's execution fence is unavailable.",
    };
  try {
    if (prepared.kind === "family") {
      const captured = prepared;
      const scope = captured.scope;
      const reading = await readFamilyPlacements(captured.request, act);
      if (reading.kind === "refused") return reading;
      if (!target.isCurrent?.())
        return {
          kind: "refused",
          code: "ObservationChanged",
          message:
            "The family information changed before Tools could find its placements. The selection and crop box are unchanged.",
        };
      prepared = prepareFamilyPlacements(reading.data, captured.request, scope, selectOnly);
      if (prepared.kind !== "ready")
        return prepared.kind === "refused"
          ? prepared
          : {
              kind: "refused",
              code: "FamilyResolutionIncomplete",
              message: "No concrete placements were resolved.",
            };
    }
    const action = await submitAction(
      {
        id: crypto.randomUUID(),
        key: "revit.context.show-elements",
        target: { kind: "document", ...act },
        input: { ...prepared.request },
      },
      "",
      30_000,
    );
    const data =
      action.state === "succeeded" && "result" in action
        ? (action.result as import("@pe/host-contracts/operation-types").OpResponseOf<"revit.context.show-elements">)
        : null;
    return {
      kind: "action",
      action,
      data,
      message: `Revit ${action.state}${"error" in action ? `: ${action.error}` : ""}`,
    };
  } catch (error) {
    return {
      kind: "failed",
      error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

const VERBS = [
  { key: "box", label: SECTION_BOX_LABEL, selectOnly: false },
  { key: "select", label: "Select", selectOnly: true },
] as const;

const typing = (el: Element | null) =>
  !!el?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']");

export function useShowInRevit() {
  const submit = useContext(ElementActionSubmission);
  return useCallback(
    (target: Target, selectOnly: boolean) => showInRevit(target, selectOnly, submit),
    [submit],
  );
}

export function ElementMenu() {
  const show = useShowInRevit();
  const [menu, setMenu] = useState<{
    target: Target | null;
    code: string | null;
    route: string | null;
    x: number;
    y: number;
  } | null>(null);
  const count = menu?.target
    ? new Set([...menu.target.ids, ...(menu.target.refs ?? []).map((ref) => ref.elementId)]).size
    : 0;
  const subject = menu?.target?.family
    ? "current placements across all family types"
    : `${count} element(s)`;
  const [said, setSaid] = useState<{ text: string; x: number; y: number } | null>(null);
  const caret = useRef<HTMLSpanElement>(null);
  // The answer stands by the pointer: what Revit did, or why it refused.
  const run = useCallback(
    (target: Target, selectOnly: boolean, x: number, y: number) => {
      setSaid({ text: selectOnly ? "selecting…" : "boxing…", x, y });
      void show(target, selectOnly).then((result) =>
        setSaid({ text: showElementsMessage(result), x, y }),
      );
    },
    [show],
  );

  useEffect(() => {
    let pointer: Element | null = null;
    let at = { x: 0, y: 0 };
    let armed: number | null = null;
    const onMenu = (event: MouseEvent) => {
      // A surface with its own menu (a thread row) already took the press.
      if (event.defaultPrevented) return;
      const target = targetOf(event.target as Element);
      const node = event.target instanceof Element ? event.target : null;
      const raw = node?.closest("[data-subject]")?.getAttribute("data-subject");
      const code = raw && decode(raw).ok ? raw : null;
      const route =
        node?.closest("[data-findings-route]")?.getAttribute("data-findings-route") ?? null;
      if (!target && !(code && route)) return;
      event.preventDefault();
      setMenu({ target, code, route, x: event.clientX, y: event.clientY });
    };
    const onOver = (event: PointerEvent) => {
      pointer = event.target as Element;
      at = { x: event.clientX, y: event.clientY };
    };
    const onKey = (event: KeyboardEvent) => {
      // A right-click leaves focus on the page, so the popup's own Escape never hears it.
      if (event.key === "Escape") return setMenu(null);
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        typing(document.activeElement)
      ) {
        armed = null;
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "b") {
        armed = event.timeStamp;
        return;
      }
      // Revit reads a two-letter shortcut typed within a beat; so does this.
      const wasArmed = armed;
      armed = null;
      if (key !== "x" || wasArmed === null || event.timeStamp - wasArmed > 1500) return;
      const target =
        targetOf(pointer?.isConnected ? pointer : null) ?? targetOf(document.activeElement);
      if (!target) return;
      event.preventDefault();
      run(target, false, at.x, at.y);
    };
    document.addEventListener("contextmenu", onMenu);
    document.addEventListener("pointerover", onOver, { passive: true });
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("contextmenu", onMenu);
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("keydown", onKey);
    };
  }, [run]);

  useEffect(() => {
    if (!said || said.text.endsWith("…")) return;
    const id = setTimeout(() => setSaid(null), 4000);
    return () => clearTimeout(id);
  }, [said]);

  return (
    <>
      <span
        ref={caret}
        aria-hidden
        className="pointer-events-none fixed size-px"
        style={{ left: menu?.x ?? 0, top: menu?.y ?? 0 }}
      />
      {menu ? (
        <Popover
          // The positioner tracks its anchor's scroll and size, not a moved caret: each open mounts anew.
          key={`${menu.x},${menu.y}`}
          open
          onOpenChange={(next) => {
            if (!next) setMenu(null);
          }}
        >
          <PopoverContent
            anchor={caret.current ?? undefined}
            aria-label={menu.target ? `Revit ${subject}` : "Subject actions"}
            className="flex w-[min(18rem,var(--available-width))] flex-col overflow-hidden p-1"
          >
            <Command<CommandItem & { verbKey: string; selectOnly?: boolean }>
              label={menu.target ? `Revit ${subject}` : "Subject actions"}
              searchable={false}
              autoFocus
              groups={[
                {
                  key: "verbs",
                  label: "",
                  items: [
                    ...(menu.target ? VERBS : []),
                    ...(menu.code && menu.route ? [{ key: "findings", label: "Findings" }] : []),
                  ].map((verb) => ({
                    value: verb.key,
                    verbKey: verb.key,
                    selectOnly: "selectOnly" in verb ? verb.selectOnly : undefined,
                    label:
                      verb.key === "box" ? (
                        <span className="inline-flex items-center gap-2">
                          {SECTION_BOX_LABEL}
                          <span aria-hidden>
                            <SelectionBoxKey />
                          </span>
                        </span>
                      ) : (
                        verb.label
                      ),
                    lead: verb.key === "select" ? <SelectInRevitIcon aria-hidden /> : undefined,
                    title:
                      verb.key === "findings"
                        ? "Read and write findings on this subject"
                        : verb.key === "box"
                          ? SECTION_BOX_LABEL
                          : `select ${subject} in Revit; the view stays as it is`,
                  })),
                },
              ]}
              empty="no verbs"
              onEscape={() => setMenu(null)}
              onPick={(verb) => {
                setMenu(null);
                if (verb.verbKey === "findings")
                  document.dispatchEvent(
                    new CustomEvent("pe:findings", {
                      detail: { code: menu.code, route: menu.route },
                    }),
                  );
                else if (menu.target) run(menu.target, verb.selectOnly ?? false, menu.x, menu.y);
              }}
            />
          </PopoverContent>
        </Popover>
      ) : null}
      {said ? (
        <span
          role="status"
          data-element-menu-said=""
          data-surface="artifact"
          className="t-small border-line fixed z-50 max-w-80 rounded-sm border px-1.5 py-0.5 text-ink-2 shadow-sm"
          style={{ left: said.x + 12, top: said.y + 12 }}
        >
          {said.text}
        </span>
      ) : null}
    </>
  );
}

/**
 * The one visible door, for a surface whose selection must offer Revit in plain sight (the
 * selection strip): the BX key and its answer beside it.
 */
export function SelectionBoxButton({ target }: { target: Target }) {
  const show = useShowInRevit();
  const [result, setResult] = useState<ShowElementsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const prepared = prepareElements(target, false);
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1"
      {...revitScope(target.scope)}
      {...revitTarget(target.ids, target.refs)}
    >
      <Button
        kind="quiet"
        busy={busy}
        refusal={prepared.kind === "refused" ? prepared.message : null}
        label={SELECTION_BOX_LABEL}
        reason={SELECTION_BOX_LABEL}
        onClick={() => {
          setResult(null);
          setBusy(true);
          void show(target, false)
            .then(setResult)
            .finally(() => setBusy(false));
        }}
      >
        <SelectionBoxKey />
      </Button>
      {result ? (
        <FactChip title="what revit.context.show-elements answered">
          {showElementsMessage(result)}
        </FactChip>
      ) : null}
    </span>
  );
}
