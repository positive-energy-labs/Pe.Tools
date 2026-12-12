import {
  contributionKey,
  isCanonicalSlug,
  packageProjectionSchema,
  parseContributionKey,
  type CapabilityCatalog,
} from "@pe/host-contracts/agent";
import { ContentHomeUnavailable, contentRootsReady } from "./content-roots.ts";

import { scriptSourceRevision } from "@pe/host-contracts/node/script-revision";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { CapabilityContent } from "@pe/product-catalog/node/capabilities";
import {
  personalSkillDirectories,
  publishPeaSkills,
} from "@pe/product-catalog/node/skill-publication";
import { skillSnapshot } from "@pe/product-catalog/skill-snapshot";

import { userRoot } from "@pe/host-contracts/node/product-paths";
import { activePackages, createPackageLifecycle } from "./package-lifecycle.ts";
import {
  captureDirectory,
  capturePackage,
  listPackages,
  productPodsRoots,
  projectPodsRoot,
  scriptCapabilityIcon,
  type AdmittedPackage,
  type PackageListing,
} from "./packages.ts";
import {
  packagePageDescriptors,
  pageCapabilityRows,
  pageFolderCollisions,
  productPagesRoots,
  scratchPageDescriptors,
  scratchPageFolders,
  type PageDescriptor,
} from "./page-libraries.ts";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Discovery and publication of Pages, Pods, and skills from the visible content homes. */
export function createContributionContent(options: {
  /** The agent's working directory: the harness skill projections land here, never in a home. */
  worldRoot: import("@pe/host-contracts/storage-types").StateDirectory;
  /** The user home that authors `Skills/` and, by default, `Pages/`; the user root when omitted. */
  homeRoot?: string | (() => string | undefined);
  /** Scratch Pages in read order; the home's `Pages` when omitted (an isolated test world). */
  pagesRoots?: readonly string[] | (() => readonly string[]);
  packages?: typeof listPackages;
  pages?: (packages: readonly AdmittedPackage[]) => Promise<readonly PageDescriptor[]>;
  /** Runs beside the census. Honor cancellation before home writes; shutdown never joins it. */
  bootstrap?: (signal: AbortSignal) => Promise<unknown>;
  decisionsMachine?: import("@pe/host-contracts/storage-types").StateRoot;
  changed?: () => void;
}) {
  const homeRoot = () =>
    typeof options.homeRoot === "function" ? options.homeRoot() : (options.homeRoot ?? userRoot());
  const pagesRoots = () => {
    if (typeof options.pagesRoots === "function") return options.pagesRoots();
    const home = homeRoot();
    return options.pagesRoots ?? (home ? [join(home, "Pages")] : []);
  };
  const revisions = new Map<string, Map<string, StoredMember>>();
  const latest = new Map<string, StoredMember>();
  let snapshot: CapabilityContent | undefined;
  let building: Promise<CapabilityContent> | undefined;
  /** A change signal arrived since the last rebuild began. */
  let stale = true;
  let closed = false;
  let bootstrapProblem: string | undefined;
  let admitted: readonly AdmittedPackage[] = [];
  // One rebuild at a time; a signal during it runs one more, and only the last one's members are
  // kept. Readers keep the last snapshot, and `changed` tells the catalog a new one landed
  // (stale-while-revalidate, toolbar-20261130).
  const refresh = (): Promise<CapabilityContent> =>
    (building ??= (async () => {
      try {
        await lifecycle.ready;
        let next: Awaited<ReturnType<typeof build>>;
        do {
          stale = false;
          next = await build();
        } while (stale && !closed);
        latest.clear();
        for (const [key, value] of next.members) remember(key, value);
        rememberScratchPages(next.scratchPages);
        publish(next.content);
        return next.content;
      } catch (error) {
        const problem = { state: "unknown" as const, reason: message(error) };
        const failed: CapabilityContent = {
          packages: [],
          skills: [],
          pages: [],
          diagnostics: [],
          sources: { packages: problem, skills: problem, pages: problem },
        };
        publish(failed);
        return failed;
      } finally {
        building = undefined;
      }
    })());
  const publish = (content: CapabilityContent) => {
    const replaced = snapshot !== undefined;
    snapshot = content;
    if (replaced && !closed) options.changed?.();
  };
  // A change signal. Member bytes must be fresh, so a Pod key reads its folder again until the
  // rebuild lands; the lists keep serving. Nothing rebuilds before the first read asks.
  const revalidate = () => {
    if (closed) return;
    stale = true;
    latest.clear();
    if (!snapshot) return;
    const { pods, podProblems: _podProblems, ...inventory } = projectInventory();
    const checkingPages = { state: "unknown", reason: "Checking Pages again." } as const;
    const keys = new Set(["product", "skills", "pages", ...pods.map((pod) => pod.id)]);
    // Inventory settles independently, even if a prior Page or skill rebuild is still reading.
    publish({
      ...snapshot,
      ...inventory,
      skills: snapshot.skills.filter((row) => keys.has(row.package.id)),
      pages: snapshot.pages
        ?.filter((row) => !row.package || keys.has(row.package.id))
        .map((row) => ({ ...row, availability: checkingPages })),
      sources: {
        ...snapshot.sources,
        ...inventory.sources,
        pages: checkingPages,
      },
    });
    void refresh();
  };
  let personalSkills: string | undefined;
  let scratchPages: string | undefined;
  let personalSkillsFailed = false;
  let scratchPagesFailed = false;
  const scanPersonal = async () => {
    const [skills, pages] = await Promise.all([
      signature(() => skillSignature(homeRoot())),
      signature(() => pageSignature(pagesRoots())),
    ]);
    const different = skills !== personalSkills || pages !== scratchPages;
    personalSkills = skills;
    scratchPages = pages;
    return different || personalSkillsFailed || (!building && scratchPagesFailed);
  };
  const lifecycle = createPackageLifecycle({
    machine: options.decisionsMachine,
    packages: options.packages,
    changed: revalidate,
    scanPersonal,
  });
  // Shipped examples are optional content, not a prerequisite for the host door. The import races
  // the start census, and `activateImportedPackage` waits for that census, so what the import adds
  // is activated by name either way. Reconcile after import and invalidate the catalog so the home page
  // discovers them without restarting.
  const bootstrapStop = new AbortController();
  void Promise.resolve()
    .then(async () => {
      if (!options.bootstrap) return;
      bootstrapStop.signal.throwIfAborted();
      await options.bootstrap(bootstrapStop.signal);
      bootstrapStop.signal.throwIfAborted();
      await lifecycle.refresh();
      revalidate();
    })
    .catch((error) => {
      if (bootstrapStop.signal.aborted) return;
      bootstrapProblem = `Shipped Pods unavailable: ${String(error)}`;
      revalidate();
    });
  const remember = (key: string, value: StoredMember) => {
    let versions = revisions.get(key);
    if (!versions) revisions.set(key, (versions = new Map()));
    if (!versions.has(value.sha256)) versions.set(value.sha256, value);
    const oldest = versions.keys().next().value;
    if (versions.size > 4 && oldest !== undefined) versions.delete(oldest);
    latest.set(key, value);
  };
  const rememberScratchPages = (pages: readonly PageDescriptor[]) => {
    for (const page of pages)
      if (page.pod === null && page.key && page.openUrl)
        remember(page.key, { bytes: page.entry.bytes, sha256: page.entry.sha256 });
  };
  const globalPodProblems = () => {
    const outcome = lifecycle.listingOutcome();
    return [
      ...(outcome.state === "unknown" ? [outcome.reason] : []),
      ...(bootstrapProblem ? [bootstrapProblem] : []),
      ...packageReadProblems(lifecycle.listing()),
    ];
  };
  const scopedInventory = async (pointer?: string | null) => {
    await contentRootsReady(pointer);
    await lifecycle.ready;
    if (!pointer) return { pods: lifecycle.packages(), errors: globalPodProblems() };
    const roots = productPodsRoots(pointer);
    const project = projectPodsRoot(pointer);
    const listing = await (options.packages ?? listPackages)({ podsRoots: roots });
    const projectIds = project
      ? listing.packages
          .filter((pod) => resolve(dirname(pod.directory)) === resolve(project))
          .map((pod) => pod.id)
      : [];
    return {
      pods: await activePackages(listing.packages, roots, projectIds, lifecycle),
      errors: packageReadProblems(listing),
    };
  };
  async function collectPages(pods: readonly AdmittedPackage[], roots: readonly string[]) {
    if (!options.pages) return readPages(pods, roots);
    try {
      return { rows: await options.pages(pods), errors: [], scratchFailed: false };
    } catch (error) {
      return { rows: [], errors: [message(error)], scratchFailed: false };
    }
  }
  function projectInventory() {
    const listing = lifecycle.listing();
    admitted = lifecycle.packages();
    const packages = admitted.map((pod) =>
      packageProjectionSchema.parse({
        id: pod.id,
        folder: pod.folder,
        members: pod.members.map((m) => ({
          path: m.path,
          sha256: m.sha256,
          sizeBytes: m.bytes.length,
        })),
        diagnostics: pod.diagnostics.map((d) => ({
          code: d.code,
          message: d.message,
          severity: d.severity,
          path: d.path ?? undefined,
        })),
        contributions: pod.contributions.map((c) => ({
          key: c.key,
          sourcePath: c.memberPath,
          title: `${pod.name}: ${c.name}`,
          description: c.description ?? "",
          ...(c.mode ? { mode: c.mode } : {}),
        })),
      }),
    );
    const podProblems = globalPodProblems();
    const packageNotices = [
      ...podProblems,
      ...listing.packages.flatMap((p) =>
        p.diagnostics.map((d) => `${p.id}/${d.path}: ${d.message}`),
      ),
      ...lifecycle
        .inventory()
        .filter((p) => p.status !== "active")
        .map((p) => `${p.id}: ${p.status}${p.error ? `: ${p.error}` : ""}`),
    ];
    const packageStatus = sourceStatus(packageNotices, podProblems.length > 0);
    const scriptIcons = new Map(
      admitted.flatMap((pod) =>
        pod.contributions
          .filter((row) => row.kind === "script" && row.icon)
          .map((row) => [row.key, scriptCapabilityIcon(pod, row)] as const),
      ),
    );
    return {
      pods: admitted,
      podProblems,
      packages,
      scriptIcons,
      sources: { packages: packageStatus },
    };
  }
  async function build() {
    const userHome = homeRoot();
    const { pods, podProblems, ...inventory } = projectInventory();
    const stage = ({ sources, ...part }: Partial<CapabilityContent>) => {
      if (snapshot && !stale && !closed)
        publish({ ...snapshot, ...part, sources: { ...snapshot.sources, ...sources } });
    };
    const [pages, skills] = await Promise.all([
      collectPages(pods, pagesRoots()).then(({ rows, errors, scratchFailed }) => {
        scratchPagesFailed = scratchFailed;
        const { descriptors, diagnostics } = projectPages(rows);
        const part = {
          pages: pageCapabilityRows(descriptors),
          diagnostics,
          sources: { pages: pageStatus(podProblems, errors) },
        };
        stage(part);
        return { ...part, descriptors };
      }),
      readSkills().then(({ skills, notices, problem }) => {
        personalSkillsFailed = problem !== undefined;
        const part = {
          skills,
          sources: { skills: problem ? sourceStatus([problem], true) : sourceStatus(notices) },
        };
        stage(part);
        return part;
      }),
    ]);
    async function readSkills() {
      const builtins = lifecycle.skills();
      try {
        if (!userHome) throw new ContentHomeUnavailable();
        const packagedSkills = pods.flatMap((pod) =>
          pod.diagnostics.some((d) => d.severity === "error")
            ? []
            : pod.contributions
                .filter((c) => c.kind === "skill")
                .map((c) => {
                  const prefix = `${c.path}/`;
                  return skillSnapshot(
                    pod.id,
                    c.path.slice(c.path.lastIndexOf("/") + 1),
                    pod.members
                      .filter((m) => m.path.startsWith(prefix))
                      .map((m) => ({
                        path: m.path.slice(prefix.length),
                        sha256: m.sha256,
                        bytes: m.bytes,
                      })),
                  );
                }),
        );
        const publication = await publishPeaSkills(
          { productHomePath: userHome, agent: options.worldRoot, captureDirectory },
          packagedSkills,
          builtins,
        );
        return { ...publication, problem: undefined };
      } catch (error) {
        return { skills: builtins, notices: [], problem: message(error) };
      }
    }
    // Kept only if this is the rebuild that lands; a member read meanwhile reads its Pod again.
    const members: [string, StoredMember][] = [];
    for (const pod of pods) {
      if (pod.diagnostics.some((d) => d.severity === "error")) continue;
      const frozen = pod.contributions.some((c) => c.kind === "script")
        ? await capturePackage(pod)
        : undefined;
      for (const member of pod.members) {
        const value = { bytes: member.bytes, sha256: member.sha256 };
        members.push([
          contributionKey({ kind: "member", packageId: pod.id, path: member.path }),
          value,
        ]);
        for (const c of pod.contributions.filter((c) => c.memberPath === member.path)) {
          const contribution = { ...value, folder: pod.folder };
          if (c.kind !== "script") {
            members.push([c.key, contribution]);
            continue;
          }
          if (!frozen) throw Error(`Script contribution ${c.key} has no captured source bundle`);
          members.push([
            c.key,
            {
              ...contribution,
              sha256: scriptSourceRevision(pod.members),
              sourceBundle: frozen.sourceBundle,
            },
          ]);
        }
      }
    }
    for (const skill of skills.skills) {
      const entry = skill.files.find((f) => f.path === "SKILL.md");
      if (!entry) throw Error(`Skill ${skill.key} has no SKILL.md`);
      members.push([
        skill.key,
        { bytes: entry.bytes, sha256: entry.sha256, content: skill.content },
      ]);
    }
    const content: CapabilityContent = {
      ...inventory,
      skills: skills.skills,
      pages: pages.pages,
      diagnostics: pages.diagnostics,
      sources: { ...inventory.sources, ...pages.sources, ...skills.sources },
    };
    return { content, members, scratchPages: pages.descriptors };
  }
  return {
    lifecycle,
    close: async () => {
      // Optional first-run imports never hold host shutdown. Their owner checks the signal
      // before publishing more home bytes; an uncancellable read may finish without publishing.
      bootstrapStop.abort();
      closed = true;
      await lifecycle.close();
      // A rebuild writes skill projections; it finishes before the host's state goes away.
      await building?.catch(() => {});
    },
    /** The last snapshot at once; only the first read waits for a rebuild. */
    read: () => {
      if (!snapshot) return refresh();
      return Promise.resolve(snapshot);
    },
    /** A snapshot that includes every change signalled so far: a write awaits its own effect. */
    settled: () => (stale || building || !snapshot ? refresh() : Promise.resolve(snapshot)),
    /** Fresh Page descriptors use exactly the homes visible from the selected target. */
    pages: async (pointer?: string | null, fresh = false) => {
      if (!pointer && !fresh) {
        const current = snapshot ?? (await refresh());
        return { rows: current.pages ?? [], status: current.sources?.pages ?? sourceStatus([]) };
      }
      const { pods, errors } = await scopedInventory(pointer).catch((error) => ({
        pods: [],
        errors: [message(error)],
      }));
      const result = await collectPages(pods, pointer ? productPagesRoots(pointer) : pagesRoots());
      rememberScratchPages(result.rows);
      return {
        rows: pageCapabilityRows(result.rows),
        status: pageStatus(errors, result.errors),
      };
    },
    scopedPackages: async (pointer?: string | null) => (await scopedInventory(pointer)).pods,
    member: async (key: string, sha256?: string) => {
      const ref = parseContributionKey(key);
      // The catalog serves its last snapshot. A named Pod read validates its own bytes and every
      // identity now; explicit hashes still name retained immutable revisions of that member.
      if (ref && (admitted.some((pod) => pod.id === ref.packageId) || !latest.has(key))) {
        const listing = await (options.packages ?? listPackages)({ packageId: ref.packageId });
        const [pod, ...duplicates] = listing.packages.filter((pod) => pod.id === ref.packageId);
        if (!pod || duplicates.length) return undefined;
        if (
          pod.diagnostics.some((issue) => issue.severity === "error") ||
          !(await activePackages([pod], undefined, [], lifecycle)).length
        )
          return undefined;
        const path =
          ref.kind === "member"
            ? ref.path
            : pod.contributions.find((row) => row.key === key)?.memberPath;
        const member = pod.members.find((member) => member.path === path);
        if (!member) return undefined;
        const value = { bytes: member.bytes, sha256: member.sha256 };
        const fresh: StoredMember =
          ref.kind === "script"
            ? {
                ...value,
                folder: pod.folder,
                sha256: scriptSourceRevision(pod.members),
                sourceBundle: (await capturePackage(pod)).sourceBundle,
              }
            : ref.kind === "page"
              ? { ...value, folder: pod.folder }
              : value;
        remember(key, fresh);
        if (!sha256) return memberValue(fresh);
      }
      const found = latest.has(key)
        ? sha256
          ? revisions.get(key)?.get(sha256)
          : latest.get(key)
        : undefined;
      return found && memberValue(found);
    },
  };
}

/** A remembered member keeps its bytes; text and base64 are built for the one member read. */
type StoredMember = { bytes: Uint8Array; sha256: string; content?: string } & Record<
  string,
  unknown
>;
const memberValue = ({ bytes, content, ...value }: StoredMember) => ({
  ...value,
  content: content ?? new TextDecoder().decode(bytes),
  bytesBase64: Buffer.from(bytes).toString("base64"),
});

const sourceStatus = (notices: string[], unknown = false) =>
  unknown
    ? { state: "unknown" as const, reason: notices.join("; ") }
    : { state: "ready" as const, ...(notices.length ? { reason: notices.join("; ") } : {}) };

const pageStatus = (podErrors: string[], pageErrors: string[]) =>
  sourceStatus([...podErrors, ...pageErrors], podErrors.length + pageErrors.length > 0);

function packageReadProblems(listing: PackageListing): string[] {
  return [
    ...listing.unreadable.map(({ folder, message }) => `${folder}: ${message}`),
    ...(listing.unknownHomes ?? [])
      .filter((home) => !listing.unreadable.some(({ folder }) => folder === home))
      .map((home) => `${home}: Pod discovery unavailable`),
  ];
}

const signature = (read: () => Promise<unknown>) =>
  Promise.resolve()
    .then(read)
    .then(
      (value) => JSON.stringify(["ready", value]),
      (error) => JSON.stringify(["unknown", message(error)]),
    );

async function skillSignature(home: string | undefined) {
  if (!home) throw new ContentHomeUnavailable();
  const files = [];
  for (const name of await personalSkillDirectories(home)) {
    try {
      const { members, diagnostics } = await captureDirectory(join(home, "Skills", name));
      files.push([name, members.map((file) => [file.path, file.sha256]), diagnostics]);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return files;
}

async function pageSignature(roots: readonly string[]) {
  const pages = [];
  for (const root of roots)
    for (const folder of (await scratchPageFolders(root)).sort()) {
      const path = join(root, folder, "index.html");
      try {
        pages.push([
          path,
          createHash("sha256")
            .update(await readFile(path))
            .digest("hex"),
        ]);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
  return pages;
}

async function readPages(pods: readonly AdmittedPackage[], roots: readonly string[]) {
  const results = await Promise.allSettled([
    scratchPageDescriptors(roots),
    packagePageDescriptors(pods),
  ]);
  return {
    scratchFailed: results[0].status === "rejected",
    rows: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
    errors: results.flatMap((result) =>
      result.status === "rejected" ? [message(result.reason)] : [],
    ),
  };
}

function projectPages(allDescriptors: readonly PageDescriptor[]) {
  const descriptors = allDescriptors.filter((p) => p.key !== null && p.openUrl !== null);
  const scratch = allDescriptors.filter((p) => p.pod === null).map((p) => p.slug);
  const collisions = pageFolderCollisions(scratch);
  const diagnostics: CapabilityCatalog["diagnostics"] = [
    ...collisions.map((folders) => ({
      code: "page.folder-collision" as const,
      folders,
      message: `Page folders ${folders.join(", ")} differ only by case; none is a Page until all but one are renamed.`,
    })),
    ...allDescriptors
      .filter(
        (p) => p.pod === null && !isCanonicalSlug(p.slug) && !collisions.flat().includes(p.slug),
      )
      .map((p) => {
        const canonicalSlug =
          p.slug
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "") || "page";
        return {
          code: "page.noncanonical-folder" as const,
          folder: p.slug,
          canonicalSlug,
          message: p.key
            ? `'${p.slug}' works as ${p.key}; '${canonicalSlug}' would be its canonical slug.`
            : `${p.reason} Rename it to '${canonicalSlug}' (or another distinct name).`,
        };
      }),
  ];
  return { descriptors, diagnostics };
}

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
