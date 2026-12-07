/**
 * The entity routes' demo world: one pod and one run. The schedule member's bytes and schema are
 * captured live on 2026-08-17 (`seed-schedule-*.ts`); the pod, its folder, hashes, the receipt
 * and the Pea suggestion lane on the schedule member are fixture, on real pointers of those bytes.
 */
import type { PodRow } from "./pods";

const SCHEDULE_SCHEMA = "/schemas/settings/CmdScheduleManager/schedules.json";
const FAMILIES_SCHEMA = "/schemas/settings/FamilyFoundry/patches.json";
const hash = (n: number) => String(n).repeat(64).slice(0, 64);

const DEMO_SPEC_PATH = "settings/schedule/DX Fan Coil Unit.json";
const DEMO_FAMILIES_SPEC_PATH = "settings/families/Mech equipment standard.json";
const DEMO_HEADER_PATH = "settings/_fields/Header.json";
const DEMO_PERF_HEAT_PATH = "settings/_fields/IU Perf Heat.json";

export const DEMO_PODS: readonly PodRow[] = [
  {
    id: "mech-standards",
    name: "Mech standards",
    version: "0.4.0",
    folder: "Documents/Pe.Tools/Pods/mech-standards",
    entrypoints: [],
    contributions: [
      DEMO_SPEC_PATH,
      DEMO_FAMILIES_SPEC_PATH,
      DEMO_HEADER_PATH,
      DEMO_PERF_HEAT_PATH,
    ].map((path) => ({
      kind: "member" as const,
      path,
      memberPath: path,
      key: `member:@mech-standards/${path}`,
      name: path,
      description: null,
    })),
    members: [
      { path: DEMO_SPEC_PATH, sha256: hash(2), schema: SCHEDULE_SCHEMA },
      { path: DEMO_FAMILIES_SPEC_PATH, sha256: hash(8), schema: FAMILIES_SCHEMA },
      { path: DEMO_HEADER_PATH, sha256: hash(3), schema: null },
      { path: DEMO_PERF_HEAT_PATH, sha256: hash(4), schema: null },
    ],
    diagnostics: [],
  },
  {
    id: "scripts",
    name: "Scripts",
    version: "0.1.0",
    folder: "Documents/Pe.Tools/Pods/scripts",
    entrypoints: [{ sourcePath: "src/Tag.cs" }],
    contributions: [
      {
        kind: "script",
        path: "src/Tag.cs",
        memberPath: "src/Tag.cs",
        key: "script:@scripts/src/Tag.cs",
        name: "src/Tag.cs",
        description: null,
      },
    ],
    members: [{ path: "src/Tag.cs", sha256: hash(7), schema: null }],
    diagnostics: [
      {
        code: "Entrypoint",
        path: "src/Tag.cs",
        severity: "error",
        message: "entrypoint src/Tag.cs: PeScripts.csproj is missing",
      },
    ],
  },
];
