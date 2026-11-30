import { pageRosterData, executionTargetSchema, type CapabilityCatalog } from "@pe/agent-contracts";
import { contract } from "@pe/agent-contracts/handle";
import { z } from "zod";

/** The Page roster the subject picker draws: the pane and the host body both take it from here. */
export const roster = contract("page.roster", {
  input: z.object({ target: executionTargetSchema }),
  data: pageRosterData,
  uses: [],
  subject: "None",
});

/** The Pages in a capability catalogue: a Page row's open URL is `/pages/<slug>/`, the slug the subject names. */
export const pagesOf = (catalog: CapabilityCatalog | undefined) =>
  (catalog?.capabilities ?? []).flatMap((row) => {
    const slug =
      row.kind === "page"
        ? /^\/pages\/([^/]+)\//.exec(row.projection?.openUrl ?? "")?.[1]
        : undefined;
    return slug
      ? [
          {
            slug: decodeURIComponent(slug),
            title: row.title,
            needs: row.projection?.pageNeeds ?? ("none" as const),
          },
        ]
      : [];
  });
