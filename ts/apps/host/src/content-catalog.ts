import {
  contributionKey,
  isCanonicalSlug,
  packageProjectionSchema,
  parseContributionKey,
  type CapabilityCatalog,
} from "@pe/host-contracts/agent";
import { ContentHomeUnavailable, contentRootsReady, firmHomeStatus } from "./content-roots.ts";

import { scriptSourceRevision } from "./script-revision.ts";
import { dirname, join, resolve } from "node:path";
import type { CapabilityContent } from "./catalog/capabilities.ts";
import type { CapabilitySourceStatus } from "./catalog/capability-source-status.ts";
import { readPeaSkills, readPodSkills } from "./catalog/skill-publication.ts";
import type { SkillSnapshot } from "@pe/product-catalog/skill-snapshot";

import { userRoot } from "@pe/host-internal/target-homes";
import {
  activePackages,
  captureDirectory,
  capturePackage,
  createPodIndex,
  listPackages,
  productPodsRoots,
  projectPodsRoot,
  raceTimeout,
  scriptCapabilityIcon,
  type AdmittedPackage,
  type PackageDiscoveryOptions,
  type PackageListing,
} from "./pod-index.ts";
import {
  packagePageDescriptors,
  pageCapabilityRows,
  pageFolderCollisions,
  productPagesRoots,
  scratchPageDescriptors,
  type PageDescriptor,
} from "./page-libraries.ts";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createContributionContent(options: {
  homeRoot?: string | (() => string | undefined);
  pagesRoots?: readonly string[] | (() => readonly string[]);
  packages?: typeof listPackages;
  walkHome?: PackageDiscoveryOptions["walkHome"];
  pages?: (packages: readonly AdmittedPackage[]) => Promise<readonly PageDescriptor[]>;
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
  const projectPodRoots = new Map<string, string>();
  let snapshot: CapabilityContent | undefined;
  let building: Promise<CapabilityContent> | undefined;
  let stale = true;
  let servedFallback = false;
  let closed = false;
  let bootstrapProblem: string | undefined;
  let admitted: readonly AdmittedPackage[] = [];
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
    const replaced = snapshot !== undefined || servedFallback;
    snapshot = content;
    servedFallback = false;
    if (replaced && !closed) options.changed?.();
  };
  const revalidate = () => {
    if (closed) return;
    stale = true;
    latest.clear();
    if (!snapshot) return;
    const { pods, podProblems: _podProblems, ...inventory } = projectInventory();
    const checkingPages = { state: "unknown", reason: "Checking Pages again." } as const;
    const keys = new Set(["product", "skills", "pages", ...pods.map((pod) => pod.id)]);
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
  const lifecycle = createPodIndex({
    machine: options.decisionsMachine,
    packages: options.packages,
    walkHome: options.walkHome,
    changed: revalidate,
    alwaysNotify: () => snapshot !== undefined,
  });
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
  const scopedInventory = async (pointer?: string | null, fresh = false) => {
    await contentRootsReady(pointer);
    await lifecycle.ready;
    if (!pointer && !fresh) return { pods: lifecycle.packages(), errors: globalPodProblems() };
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
      errors: [...(bootstrapProblem ? [bootstrapProblem] : []), ...packageReadProblems(listing)],
    };
  };
  async function collectPages(pods: readonly AdmittedPackage[], roots: readonly string[]) {
    if (!options.pages) return readPages(pods, roots);
    try {
      return { rows: await options.pages(pods), errors: [] };
    } catch (error) {
      return { rows: [], errors: [message(error)] };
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
      collectPages(pods, pagesRoots()).then(({ rows, errors }) => {
        const { descriptors, diagnostics } = projectPages(rows);
        const part = {
          pages: pageCapabilityRows(descriptors),
          diagnostics,
          sources: { pages: pageStatus(podProblems, errors) },
        };
        stage(part);
        return { ...part, descriptors };
      }),
      readPeaSkills({
        home: userHome,
        pods: pods.filter((pod) => !pod.diagnostics.some((d) => d.severity === "error")),
        builtins: lifecycle.skills(),
        capture: captureDirectory,
      }).then(({ skills, notices }) => {
        const missing = userHome ? [] : [new ContentHomeUnavailable().message];
        const part = {
          skills,
          sources: { skills: sourceStatus([...missing, ...notices], !userHome) },
        };
        stage(part);
        return part;
      }),
    ]);
    const members: [string, StoredMember][] = [];
    for (const pod of pods) {
      if (pod.diagnostics.some((d) => d.severity === "error")) continue;
      const sourceBundle = pod.contributions.some((c) => c.kind === "script")
        ? (await capturePackage(pod)).sourceBundle
        : undefined;
      for (const m of pod.members) {
        members.push([
          contributionKey({ kind: "member", packageId: pod.id, path: m.path }),
          podMemberEntry(pod, m, "member"),
        ]);
        for (const c of pod.contributions.filter((row) => row.memberPath === m.path))
          members.push([c.key, podMemberEntry(pod, m, c.kind, sourceBundle)]);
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
      bootstrapStop.abort();
      closed = true;
      await lifecycle.close();
      await building?.catch(() => {});
    },
    read: (timeoutMs?: number) => {
      if (snapshot) return Promise.resolve(snapshot);
      const pending = refresh();
      if (timeoutMs === undefined) return pending;
      return raceTimeout(pending, timeoutMs, (): CapabilityContent => {
        servedFallback = true;
        return {
          packages: [],
          skills: lifecycle.skills(),
          pages: [],
          diagnostics: [],
          sources: {
            packages: { state: "unknown", reason: "Firm folder did not answer in time." },
            skills: { state: "ready" },
            pages: { state: "unknown", reason: "Firm folder did not answer in time." },
          },
        };
      });
    },
    firmStatus: (): CapabilitySourceStatus => {
      const home = firmHomeStatus();
      if (home.state === "unknown") return home;
      const problem = lifecycle.firmProblem();
      if (problem) return { state: "unknown", reason: problem };
      if (!snapshot) return { state: "unknown", reason: "Firm folder did not answer in time." };
      return { state: "ready" };
    },
    projectSkills: async (
      pointers: readonly string[],
      timeoutMs = 500,
    ): Promise<{ skills: SkillSnapshot[]; status?: CapabilitySourceStatus }> => {
      if (!pointers.length) return { skills: [] };
      const work = (async () => {
        const skills: SkillSnapshot[] = [];
        const errors: string[] = [];
        for (const pointer of pointers) {
          await contentRootsReady(pointer);
          const root = projectPodsRoot(pointer);
          if (!root) continue;
          const listing = await (options.packages ?? listPackages)({
            podsRoots: root,
            wait: "background",
            timeoutMs,
            ...(options.walkHome ? { walkHome: options.walkHome } : {}),
          });
          const valid = listing.packages.filter(
            (pod) => !pod.diagnostics.some((d) => d.severity === "error"),
          );
          for (const pod of valid) projectPodRoots.set(pod.id, root);
          const read = await readPodSkills(valid, () => "project");
          for (const skill of read.skills) {
            const entry = skill.files.find((f) => f.path === "SKILL.md");
            if (entry)
              remember(skill.key, {
                bytes: entry.bytes,
                sha256: entry.sha256,
                content: skill.content,
              });
          }
          skills.push(...read.skills);
          errors.push(...packageReadProblems(listing), ...read.notices);
        }
        return {
          skills,
          ...(errors.length
            ? { status: { state: "unknown" as const, reason: errors.join("; ") } }
            : {}),
        };
      })().catch((error) => ({
        skills: [] as SkillSnapshot[],
        status: { state: "unknown" as const, reason: message(error) },
      }));
      return raceTimeout(work, timeoutMs, () => ({
        skills: [],
        status: { state: "unknown", reason: "Project folder did not answer in time." },
      }));
    },
    settled: () => (stale || building || !snapshot ? refresh() : Promise.resolve(snapshot)),
    pages: async (pointer?: string | null, fresh = false) => {
      if (!pointer && !fresh) {
        const current = snapshot ?? (await refresh());
        return { rows: current.pages ?? [], status: current.sources?.pages ?? sourceStatus([]) };
      }
      const { pods, errors } = await scopedInventory(pointer, fresh).catch((error) => ({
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
      if (!sha256 && ref?.packageId === "pages")
        rememberScratchPages((await collectPages([], pagesRoots())).rows);
      if (
        ref &&
        (admitted.some((pod) => pod.id === ref.packageId) ||
          !latest.has(key) ||
          projectPodRoots.has(ref.packageId))
      ) {
        const projectRoot = projectPodRoots.get(ref.packageId);
        const listing = await (options.packages ?? listPackages)({
          ...(projectRoot ? { podsRoots: projectRoot } : {}),
          packageId: ref.packageId,
          ...(options.walkHome ? { walkHome: options.walkHome } : {}),
        });
        const [pod, ...duplicates] = listing.packages.filter((pod) => pod.id === ref.packageId);
        if (!pod || duplicates.length) return undefined;
        if (
          pod.diagnostics.some((issue) => issue.severity === "error") ||
          (!projectRoot && !(await activePackages([pod], undefined, [], lifecycle)).length)
        )
          return undefined;
        const path =
          ref.kind === "member"
            ? ref.path
            : pod.contributions.find((row) => row.key === key)?.memberPath;
        const member = pod.members.find((member) => member.path === path);
        if (!member) return undefined;
        const fresh = podMemberEntry(
          pod,
          member,
          ref.kind,
          ref.kind === "script" ? (await capturePackage(pod)).sourceBundle : undefined,
        );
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

type StoredMember = { bytes: Uint8Array; sha256: string; content?: string } & Record<
  string,
  unknown
>;
const podMemberEntry = (
  pod: AdmittedPackage,
  member: AdmittedPackage["members"][number],
  kind: string,
  sourceBundle?: unknown,
): StoredMember =>
  kind === "script"
    ? {
        bytes: member.bytes,
        folder: pod.folder,
        sha256: scriptSourceRevision(pod.members),
        sourceBundle,
      }
    : kind === "member"
      ? { bytes: member.bytes, sha256: member.sha256 }
      : { bytes: member.bytes, sha256: member.sha256, folder: pod.folder };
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

async function readPages(pods: readonly AdmittedPackage[], roots: readonly string[]) {
  const results = await Promise.allSettled([
    scratchPageDescriptors(roots),
    packagePageDescriptors(pods),
  ]);
  return {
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
