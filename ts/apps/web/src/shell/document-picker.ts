import { createElement } from "react";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { documentKeyCodec } from "@pe/agent-contracts";
import { inventoryOf, previousOf, useInventory } from "../host/resource-state";
import type { AdmittedAddressPort } from "./typed-address";
import type { PlaceInput } from "./typed-place";

/** A choice pins this Place to a document key. */
export function DocumentPicker({
  place,
  target,
  needs,
  enabled,
  fields = [],
}: {
  place: { address: AdmittedAddressPort };
  target: PlaceInput["target"];
  needs: string;
  enabled: boolean;
  fields?: readonly string[];
}) {
  const inventory = useInventory(enabled);
  if (!enabled) return null;
  const options = inventoryOf(previousOf(inventory)?.sessions ?? []).flatMap((session) =>
    (session.openDocuments ?? [])
      .filter(
        (doc) =>
          (needs !== "project" && needs !== "family") ||
          doc.isFamilyDocument === (needs === "family"),
      )
      .flatMap((doc) => {
        const key = documentKeyCodec.safeParse(doc.key).data;
        return key
          ? [
              {
                key,
                label: doc.title,
                session:
                  session.sdkSessionId ??
                  `Revit${session.processId === null ? "" : ` - pid ${session.processId}`}`,
              },
            ]
          : [];
      }),
  );
  const unique = options.filter(
    (option) => options.filter((row) => row.key === option.key).length === 1,
  );
  const selected = target?.kind === "document" ? target.key : null;
  const chosen = unique.find((option) => option.key === selected)?.label;
  const bound = chosen ? (selected ?? undefined) : undefined;
  return createElement(
    "span",
    {
      className: "contents",
      "data-bound-document": bound,
      "data-bound-session": bound && target?.kind === "document" ? target.ref.session : undefined,
    },
    createElement(ListPopup<(typeof options)[number]>, {
      anchor: "trigger",
      face: "control",
      // The name says what is chosen, and that pressing changes it.
      triggerLabel: chosen ? `Document: ${chosen}; change` : "Choose a document",
      trigger: chosen ?? "Choose a document",
      "aria-label": "Document",
      items: unique,
      keyOf: (option) => option.key,
      labelOf: (option) => option.label,
      filter: "substring",
      select: "single",
      selected: selected ? [selected] : [],
      empty: inventory.state === "loading" ? "Reading documents..." : "No open documents available",
      row: (option) => ({ label: option.label, sub: option.session }),
      onPick: (option) => {
        const search = place.address.read();
        if (option.key !== selected) for (const field of fields) search.delete(field);
        search.set("target", option.key);
        place.address.write(search, "push");
      },
    }),
  );
}
