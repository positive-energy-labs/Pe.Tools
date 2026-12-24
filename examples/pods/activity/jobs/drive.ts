import { asked, gatewayTool, observe, type Row } from "./host.ts";

const { fromMs, toMs, given } = asked(1);
const since = new Date(fromMs).toISOString();
const found: Row[] = [];
let pageToken: string | undefined;
for (let page = 0; page < 10; page++) {
  const answer = await gatewayTool("GoogleDrive_search_files", {
    query: `viewedByMeTime > '${since}'`,
    orderBy: "viewedByMeTime desc",
    pageSize: 100,
    excludeContentSnippets: true,
    includeRichMetadata: true,
    ...(pageToken ? { pageToken } : {}),
  });
  for (const file of Array.isArray(answer?.files) ? answer.files : []) {
    if (typeof file?.id !== "string") continue;
    for (const [kind, time, by] of [
      ["modified", file.modifiedTime, file.lastModifyingUserEmail],
      ["viewed", file.viewedByMeTime, null],
    ] as const) {
      const at = Date.parse(time);
      if (!(at >= fromMs && at < toMs)) continue;
      found.push({
        id: `${file.id}:${kind}:${at}`.slice(0, 256),
        at,
        through: at,
        kind,
        title: String(file.title ?? "").slice(0, 256),
        data: {
          file: file.id.slice(0, 256),
          type: String(file.mimeType ?? "").slice(0, 128),
          by: by ? String(by).slice(0, 256) : null,
          link: String(file.viewUrl ?? "").slice(0, 512),
        },
      });
    }
  }
  pageToken = answer?.nextPageToken;
  if (!pageToken) break;
}
const minutes = Map.groupBy(found, (row) => `${row.kind}:${Math.floor(row.at / 60_000)}`);
const rows = [...minutes].flatMap(([minute, group]): Row[] =>
  group.length <= 5
    ? group
    : [
        {
          id: `many:${minute}`,
          at: Math.min(...group.map((row) => row.at)),
          through: Math.max(...group.map((row) => row.at)),
          kind: `${group[0]!.kind}-many`,
          title: `${group.length} files`,
          data: { files: group.length },
        },
      ],
);
await observe("google-drive", rows, given ? undefined : fromMs);
console.log(JSON.stringify({ rows: rows.length, files: found.length, more: Boolean(pageToken) }));
