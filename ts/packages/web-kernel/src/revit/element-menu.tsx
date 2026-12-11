/**
 * The element menu: anything on any page that stands for Revit elements (`revitTarget(ids)` spread
 * on any element) answers right-click with Revit's own two verbs, anchored to the thing clicked,
 * Selection Box and Select, and answers BX (Revit's Selection Box shortcut) under the pointer or
 * focus. One delegate at the root serves every surface; a surface only declares its ids.
 * Double-click stays free. The nearest displayed-observation scope is mandatory.
 */
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { Menu, useCollection } from "@pe/ui/list";
import { Select, SelectionBox } from "@pe/ui/teach";
import { Button, Chip } from "@pe/ui/write";
import {
  documentActTargetSchema,
  type ActionAdmission,
  type ActionReceipt,
  type DetachedAction,
} from "@pe/host-contracts/agent";
import {
  elementTargetOf as targetOf,
  prepareElements,
  revitTarget,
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
 * `refProps` for `SubjectText`: each Subject token answers this menu with its own element and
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

/** The thing right-clicked (COHESION 15): a subject, cell or row, else the element declaring the
 * target. A picture canvas has no element per subject, so a caret at the pointer stands in for it. */
const ANCHOR =
  "[data-subject], [role=gridcell], [role=option], [data-revit-ids], [data-revit-refs]";
type Verb = { key: string; label: string; selectOnly?: boolean };
type Open = { target: Target | null; code: string | null; route: string | null; at: Element };

export function ElementMenu() {
  const show = useShowInRevit();
  const [menu, setMenu] = useState<Open | null>(null);
  const [said, setSaid] = useState<{ text: string; at: Element } | null>(null);
  const [caret, out, id] = [
    useRef<HTMLSpanElement>(null),
    useRef<HTMLOutputElement>(null),
    useId(),
  ];
  const anchor = (node: Element | null, x: number, y: number) => {
    const at = node?.closest(ANCHOR);
    if (at && at.localName !== "canvas") return at;
    caret.current!.style.cssText = `left:${x}px;top:${y}px`;
    return caret.current!;
  };
  // The answer stands by the subject: what Revit did, or why it refused.
  const run = useCallback(
    (target: Target, selectOnly: boolean, at: Element) => {
      setSaid({ text: selectOnly ? "selecting…" : "boxing…", at });
      void show(target, selectOnly).then((result) =>
        setSaid({ text: showElementsMessage(result), at }),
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
      setMenu({ target, code, route, at: anchor(node, event.clientX, event.clientY) });
    };
    const onOver = (event: PointerEvent) => {
      pointer = event.target as Element;
      at = { x: event.clientX, y: event.clientY };
    };
    const onKey = (event: KeyboardEvent) => {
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
      const from = pointer?.isConnected ? pointer : null;
      const target = targetOf(from) ?? targetOf(document.activeElement);
      if (!target) return;
      event.preventDefault();
      run(target, false, anchor(targetOf(from) ? from : document.activeElement, at.x, at.y));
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
    if (menu) document.getElementById(id)?.showPopover({ source: menu.at as HTMLElement });
  }, [menu, id]);
  useEffect(() => {
    if (!said) return out.current?.hidePopover();
    out.current?.showPopover({ source: said.at as HTMLElement });
    if (said.text.endsWith("…")) return;
    const t = setTimeout(() => setSaid(null), 4000);
    return () => clearTimeout(t);
  }, [said]);

  const count = menu?.target
    ? new Set([...menu.target.ids, ...(menu.target.refs ?? []).map((ref) => ref.elementId)]).size
    : 0;
  const subject = menu?.target?.family
    ? "current placements across all family types"
    : `${count} element(s)`;
  const verbs: readonly Verb[] = [
    ...(menu?.target ? VERBS : []),
    ...(menu?.code && menu.route ? [{ key: "findings", label: "Findings" }] : []),
  ];
  const of = useCollection<Verb>({
    nodes: verbs.map((item) => ({ key: item.key, item })),
    text: (verb) => verb.label,
    onPick: (key) => {
      if (!menu) return;
      if (key === "findings")
        document.dispatchEvent(
          new CustomEvent("pe:findings", { detail: { code: menu.code, route: menu.route } }),
        );
      else if (menu.target) run(menu.target, key === "select", menu.at);
    },
  });
  return (
    <>
      <span ref={caret} aria-hidden className="pointer-events-none fixed size-px" />
      <Menu
        {...{ id, of, label: menu?.target ? `Revit ${subject}` : "Subject actions" }}
        onClose={() => setMenu(null)}
        row={(verb) => ({
          title: verb.label,
          lead: verb.key === "select" && <Select />,
          trail: verb.key === "box" && <SelectionBox />,
        })}
      />
      <output
        ref={out}
        popover="manual"
        data-element-menu-said=""
        className="inset-auto rounded-(--radius) bg-(--page) px-1.5 text-small text-ink-2 shadow-(--shadow-float)"
        style={{ positionArea: "block-end span-inline-end" }}
      >
        {said?.text}
      </output>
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
        hint={SELECTION_BOX_LABEL}
        onPress={() => {
          setResult(null);
          setBusy(true);
          void show(target, false)
            .then(setResult)
            .finally(() => setBusy(false));
        }}
      >
        <SelectionBox />
      </Button>
      {result ? (
        <Chip hint="what revit.context.show-elements answered">{showElementsMessage(result)}</Chip>
      ) : null}
    </span>
  );
}
