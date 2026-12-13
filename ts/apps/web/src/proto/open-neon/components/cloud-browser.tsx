import { useMemo, useState } from "react";
import { Button, Chip, Input } from "@pe/ui/write";
import type { CatalogDocument, RevitYear } from "../fixtures/types.ts";

export function CloudBrowser(p: {
  docs: readonly CatalogDocument[];
  selectedId: string | null;
  onSelect: (doc: CatalogDocument) => void;
}) {
  const cloudDocs = useMemo(() => p.docs.filter((d) => d.cloudLocation), [p.docs]);
  const hubs = useMemo(() => [...new Set(cloudDocs.map((d) => d.cloudLocation!.hub))], [cloudDocs]);
  const [hub, setHub] = useState<string>(hubs[0] ?? "");
  const projects = useMemo(
    () => [
      ...new Set(
        cloudDocs.filter((d) => d.cloudLocation!.hub === hub).map((d) => d.cloudLocation!.project),
      ),
    ],
    [cloudDocs, hub],
  );
  const [project, setProject] = useState<string>(projects[0] ?? "");
  const activeProject = projects.includes(project) ? project : (projects[0] ?? "");
  const folders = useMemo(
    () => [
      ...new Set(
        cloudDocs
          .filter((d) => d.cloudLocation!.hub === hub && d.cloudLocation!.project === activeProject)
          .map((d) => d.cloudLocation!.folder),
      ),
    ],
    [cloudDocs, hub, activeProject],
  );
  const [folder, setFolder] = useState<string>("__all__");
  const activeFolder = folder === "__all__" || folders.includes(folder) ? folder : "__all__";

  const models = useMemo(
    () =>
      cloudDocs.filter(
        (d) =>
          d.cloudLocation!.hub === hub &&
          d.cloudLocation!.project === activeProject &&
          (activeFolder === "__all__" || d.cloudLocation!.folder === activeFolder),
      ),
    [cloudDocs, hub, activeProject, activeFolder],
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1 border-b border-line pb-1.5 font-mono text-[11px]">
        <span className="text-ink-2">Hub:</span>
        {hubs.map((h) => (
          <button
            key={h}
            type="button"
            aria-pressed={h === hub}
            onClick={() => {
              setHub(h);
              setFolder("__all__");
            }}
            className="rounded-(--radius) border border-line px-1.5 py-0.5 hover:bg-(--hover)"
          >
            {h}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-[minmax(140px,1fr)_minmax(140px,1fr)] gap-2 border-b border-line pb-2">
        <div className="flex flex-col gap-1">
          <span className="caps text-ink-2">Project</span>
          {projects.map((pr) => (
            <button
              key={pr}
              type="button"
              aria-selected={pr === activeProject}
              onClick={() => {
                setProject(pr);
                setFolder("__all__");
              }}
              className="truncate rounded-(--radius) px-1.5 py-1 text-left hover:bg-(--hover)"
            >
              {pr}
            </button>
          ))}
        </div>
        <div className="flex flex-col gap-1 border-l border-line pl-2">
          <span className="caps text-ink-2">Folder</span>
          <button
            type="button"
            aria-selected={activeFolder === "__all__"}
            onClick={() => setFolder("__all__")}
            className="truncate rounded-(--radius) px-1.5 py-1 text-left hover:bg-(--hover)"
          >
            All folders ({folders.length})
          </button>
          {folders.map((f) => (
            <button
              key={f}
              type="button"
              aria-selected={f === activeFolder}
              onClick={() => setFolder(f)}
              className="truncate rounded-(--radius) px-1.5 py-1 text-left font-mono hover:bg-(--hover)"
            >
              {f}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col">
        {models.map((doc) => (
          <button
            key={doc.id}
            type="button"
            aria-selected={p.selectedId === doc.id}
            onClick={() => p.onSelect(doc)}
            className="flex items-center justify-between gap-2 border-b border-line px-2 py-1.5 text-left hover:bg-(--hover)"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-strong">{doc.title}</span>
                <Chip>{doc.savedYear}</Chip>
                <Chip>v{doc.cloudLocation?.latestVersion}</Chip>
                {doc.unsyncedLocalCache && (
                  <Chip tone="caution">{doc.unsyncedLocalCache.editCount} unsynced local</Chip>
                )}
              </div>
              <div className="truncate font-mono text-[11px] text-ink-2">
                {doc.cloudLocation?.folder} · {doc.selector.slice(0, 48)}…
              </div>
            </div>
            <span className="font-mono text-ink-2">→</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function LocalPathForm(p: { onPickPath: (doc: CatalogDocument) => void }) {
  const [pathText, setPathText] = useState("C:\\Projects\\NewTower\\Tower_Mechanical_R25.rvt");
  const inferredYear: RevitYear = /26|2026/.test(pathText)
    ? 2026
    : /24|2024/.test(pathText)
      ? 2024
      : 2025;
  const isTemplate = /\.(rte|rft)$/i.test(pathText);
  const isFamily = /\.(rfa|rft)$/i.test(pathText);
  const isCloud = /^(cld:\/\/|cloud:)/i.test(pathText.trim());
  const title = pathText.trim().split(/[\\/]/).pop() || "Custom.rvt";

  return (
    <div data-ground="artifact" className="flex flex-col gap-2 rounded-(--radius) p-2.5">
      <div className="flex items-center justify-between">
        <span className="caps text-ink-2">Direct path or cld:// selector</span>
        <div className="flex items-center gap-1">
          <Chip>{inferredYear}</Chip>
          <Chip>
            {isTemplate ? "template" : isCloud ? "cloud" : isFamily ? "family" : "local rvt"}
          </Chip>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            aria-label="Local file or cld selector"
            value={pathText}
            onChange={(e) => setPathText(e.target.value)}
            placeholder="C:\Projects\Model.rvt or cld://US/..."
          />
        </div>
        <Button
          kind="commit"
          label="Stage into launcher"
          refusal={!pathText.trim() ? "Enter a path or cld:// URI" : null}
          onPress={() => {
            const clean = pathText.trim();
            p.onPickPath({
              id: `custom-${clean}`,
              title,
              path: clean,
              selector: clean,
              kind: isTemplate ? "template" : isCloud ? "cloud" : "local",
              isFamily,
              isCloud,
              isWorkshared: !isFamily && !isTemplate,
              savedYear: inferredYear,
              lastOpenedLabel: "Custom path",
              cloudIdentityKey: null,
              unsyncedLocalCache: null,
              missingLinks: [],
            });
          }}
        />
      </div>
    </div>
  );
}
