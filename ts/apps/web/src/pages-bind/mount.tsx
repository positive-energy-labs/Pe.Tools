import {
  documentKeySchema,
  pageTargetReadingSchema,
  readingKey,
  routeAddress,
} from "@pe/agent-contracts";
import { useEffect, useState } from "react";
import type { PageTargetReading, PageChoice } from "@pe/agent-contracts";
import { inventoryOf } from "../host/resource-state";
import { peReadings } from "../host/resource-stream";
import { BindPicker } from "./bind-picker";
import { PageBindingChip } from "../navigation/chip";
import { useRouteSearch } from "@pe/web-kernel/route/activity";
import { nameOf, oneName } from "@pe/web-kernel/route/typed-route";
import type { BindContext } from "./route";
export function BindBody({ ctx }: { ctx: BindContext }) {
  const page = ctx.page.read(),
    slug = nameOf(page.page),
    data = ctx.value.value;
  const { carry } = routeAddress("bind").read(useRouteSearch());
  const target = page.query.target ?? null;
  const session = target === null ? null : (page.query.session ?? null);
  const key = readingKey({ kind: "page-target", slug, opening: { target, session } });
  const [observed, setObserved] = useState<{
      key: string;
      value?: PageTargetReading;
      refusal?: string;
    } | null>(null),
    [outcome, setOutcome] = useState<{ key: string; ok: boolean; message: string } | null>(null),
    // D40: the bind in flight. The host lists the Pods before it answers (seconds), and until then
    // the form says so and takes no second press.
    [binding, setBinding] = useState(false);
  // Both views share one observation. Its key also fences retained frames on the tab's stream.
  useEffect(() => {
    if (!slug) return;
    let current = true;
    const stop = peReadings.subscribe(
      { kind: "page-target", slug, opening: { target, session } },
      (frame) => {
        if (!current) return;
        if (frame.kind === "stale") return setObserved(null);
        if (frame.stale) return;
        if (frame.kind === "failure") return setObserved({ key, refusal: frame.error });
        if (frame.kind !== "snapshot") return;
        const next = pageTargetReadingSchema.safeParse(frame.value);
        setObserved(
          next.success ? { key, value: next.data } : { key, refusal: next.error.message },
        );
      },
    );
    return () => {
      current = false;
      stop();
    };
  }, [key, slug, target, session]);
  const scoped = observed?.key === key ? observed : null;
  const reading = scoped?.value ?? null;
  const refusal = scoped?.refusal;
  const bind = async (choice: PageChoice) => {
    setOutcome(null);
    setBinding(true);
    try {
      await ctx.verb("bind").run(choice);
      setOutcome({ key, ok: true, message: "Bound. The Page chip follows within 5 s." });
    } catch (error) {
      setOutcome({ key, ok: false, message: String(error) });
    } finally {
      setBinding(false);
    }
  };
  const query = new URLSearchParams(page.query).toString();
  const frameSrc = `/pages/${encodeURIComponent(slug)}/${query ? `?${query}` : ""}${page.fragment ? `#${page.fragment}` : ""}`;
  if (page.view)
    return (
      <>
        {/* D9: the viewed Page carries its chip here, the one place it is drawn. A Page's refusal says
            "Bind it from the chip". */}
        <PageBindingChip
          slug={slug}
          reading={reading}
          refusal={refusal}
          query={page.query}
          fragment={page.fragment}
          onBind={() => ctx.page.pose({ view: false }, "named")}
        />
        <iframe
          key={frameSrc}
          data-page-viewer=""
          className="size-full flex-1"
          title={`Page ${slug}`}
          src={frameSrc}
        />
      </>
    );
  return (
    <>
      {/* The kernel draws the Page chooser from the subject slot (pane head); a route draws no second one. */}
      {ctx.value.reason && <p role="status">{ctx.value.reason}</p>}
      <BindPicker
        slug={slug}
        back={routeAddress("bind").link(
          { page: oneName(slug), view: true, query: page.query, fragment: page.fragment },
          carry,
        )}
        reading={reading}
        documents={
          data
            ? inventoryOf(data.inventory.sessions).flatMap((session) =>
                (session.openDocuments ?? []).flatMap((doc) => {
                  const key = documentKeySchema.safeParse(doc.key).data;
                  return key
                    ? [
                        {
                          title: doc.title,
                          address: doc.address ?? null,
                          revit: `Revit ${session.year ?? ""} / pid ${session.processId ?? ""}`,
                          key,
                        },
                      ]
                    : [];
                }),
              )
            : null
        }
        outcome={refusal ? { ok: false, message: refusal } : outcome?.key === key ? outcome : null}
        binding={binding}
        // D40: a followed href reloads the document and aborts a bind in flight; the pose keeps it.
        onBack={() => ctx.page.pose({ view: true }, "named")}
        onBind={(choice) => void bind(choice)}
      />
    </>
  );
}
