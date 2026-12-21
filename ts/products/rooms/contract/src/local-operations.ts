import { Schema } from "effect";

const rhvacPathRequestSchema = Schema.Struct({
  path: Schema.String,
});
export type RhvacPathRequest = Schema.Schema.Type<typeof rhvacPathRequestSchema>;

const rhvacAssemblyOptionSchema = Schema.Struct({
  name: Schema.String,
  uValue: Schema.Number,
  shgc: Schema.optional(Schema.Number),
});

const rhvacAssemblyCatalogSchema = Schema.Struct({
  sourceFile: Schema.optional(Schema.String),
  floors: Schema.Array(rhvacAssemblyOptionSchema),
  roofs: Schema.Array(rhvacAssemblyOptionSchema),
  walls: Schema.Array(rhvacAssemblyOptionSchema),
  glass: Schema.Array(rhvacAssemblyOptionSchema),
  doors: Schema.Array(rhvacAssemblyOptionSchema),
});
export type RhvacAssemblyCatalogData = Schema.Schema.Type<typeof rhvacAssemblyCatalogSchema>;

const rhvacRoomFields = {
  number: Schema.Number,
  name: Schema.String,
  systemNumber: Schema.Number,
  zoneNumber: Schema.Number,
  areaSquareFeet: Schema.Number,
  ceilingHeightFeet: Schema.Number,
  people: Schema.Number,
  lightingWatts: Schema.Number,
  equipmentSensibleBtuh: Schema.Number,
  equipmentLatentBtuh: Schema.Number,
  ventilationCfm: Schema.Number,
  loads: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  floors: Schema.Array(
    Schema.Struct({
      assembly: Schema.String,
      uValue: Schema.Number,
      areaSquareFeet: Schema.Number,
      exposedPerimeterFeet: Schema.Number,
    }),
  ),
  roofs: Schema.Array(
    Schema.Struct({
      assembly: Schema.String,
      uValue: Schema.Number,
      areaSquareFeet: Schema.Number,
      areaMultiplier: Schema.Number,
    }),
  ),
  walls: Schema.Array(
    Schema.Struct({
      index1: Schema.Number,
      assembly: Schema.String,
      uValue: Schema.Number,
      lengthFeet: Schema.Number,
      heightFeet: Schema.Number,
      direction: Schema.Number,
    }),
  ),
  glass: Schema.Array(
    Schema.Struct({
      assembly: Schema.String,
      uValue: Schema.Number,
      widthFeet: Schema.Number,
      heightFeet: Schema.Number,
      wallReference: Schema.Number,
      shgc: Schema.Number,
      occurrences: Schema.Number,
    }),
  ),
  doors: Schema.Array(
    Schema.Struct({
      assembly: Schema.String,
      uValue: Schema.Number,
      widthFeet: Schema.Number,
      heightFeet: Schema.Number,
      wallReference: Schema.Number,
    }),
  ),
} as const;

const rhvacInsertRoomSchema = Schema.Struct(rhvacRoomFields);
export type RhvacInsertRoomData = Schema.Schema.Type<typeof rhvacInsertRoomSchema>;

const rhvacRoomSchema = Schema.Struct({
  identifier: Schema.Number,
  ...rhvacRoomFields,
});

const rhvacFileIdentitySchema = Schema.Struct({
  fileName: Schema.String,
  projectTitle: Schema.String,
  clientName: Schema.String,
  stamp: Schema.String,
});

const rhvacExtractSchema = Schema.Struct({
  sourceFile: Schema.String,
  fileIdentity: rhvacFileIdentitySchema,
  building: Schema.Record(Schema.String, Schema.Number),
  systems: Schema.Array(Schema.Struct({ number: Schema.Number, name: Schema.String })),
  rooms: Schema.Array(rhvacRoomSchema),
});
export type RhvacExtractData = Schema.Schema.Type<typeof rhvacExtractSchema>;

const rhvacSyncRequestSchema = Schema.Struct({
  targetPath: Schema.String,
  inserts: Schema.Array(rhvacInsertRoomSchema),
  updates: Schema.Array(rhvacRoomSchema),
  systems: Schema.optional(
    Schema.Array(Schema.Struct({ number: Schema.Number, name: Schema.String })),
  ),
  deleteUntouchedSeedRoom: Schema.optional(Schema.Boolean),
  whatIf: Schema.optional(Schema.Boolean),
});
export type RhvacSyncRequest = Schema.Schema.Type<typeof rhvacSyncRequestSchema>;

const rhvacSyncResultSchema = Schema.Struct({
  targetPath: Schema.String,
  backupPath: Schema.NullOr(Schema.String),
  swapped: Schema.Boolean,
  fileIdentity: rhvacFileIdentitySchema,
  systems: Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      name: Schema.String,
      identifier: Schema.Number,
      seeded: Schema.Boolean,
    }),
  ),
  insertedRooms: Schema.Array(
    Schema.Struct({ number: Schema.Number, name: Schema.String, identifier: Schema.Number }),
  ),
  updated: Schema.Number,
  seedRoom: Schema.Struct({
    identifier: Schema.Number,
    action: Schema.Literals(["deleted", "kept", "not-requested"]),
    reason: Schema.String,
  }),
  assemblyFallbacks: Schema.Array(
    Schema.Struct({
      roomNumber: Schema.Number,
      roomName: Schema.String,
      category: Schema.String,
      assemblies: Schema.Array(Schema.String),
    }),
  ),
  roomsBefore: Schema.Number,
  roomsAfter: Schema.Number,
  log: Schema.String,
});
export type RhvacSyncResult = Schema.Schema.Type<typeof rhvacSyncResultSchema>;

const rhvacLaunchResultSchema = Schema.Struct({
  path: Schema.String,
  launched: Schema.Boolean,
});
export type RhvacLaunchResult = Schema.Schema.Type<typeof rhvacLaunchResultSchema>;

const rhvacListRequestSchema = Schema.Struct({
  dir: Schema.String,
});
export type RhvacListRequest = Schema.Schema.Type<typeof rhvacListRequestSchema>;
const rhvacListDataSchema = Schema.Struct({
  dir: Schema.String,
  exists: Schema.Boolean,
  files: Schema.Array(
    Schema.Struct({ name: Schema.String, path: Schema.String, modifiedUnixMs: Schema.Number }),
  ),
});
export type RhvacListData = Schema.Schema.Type<typeof rhvacListDataSchema>;

const rhvacRoomMapSchema = Schema.Struct({
  matches: Schema.Array(Schema.Struct({ oracleNumber: Schema.Number, candidate: Schema.String })),
  skip: Schema.Array(Schema.Struct({ oracleNumber: Schema.Number, reason: Schema.String })),
});

const rhvacTakeoffDataSchema = Schema.Struct({
  tsvs: Schema.Array(
    Schema.Struct({ name: Schema.String, text: Schema.String, sha256: Schema.String }),
  ),
  roomMap: Schema.NullOr(rhvacRoomMapSchema),
});
export type RhvacTakeoffData = Schema.Schema.Type<typeof rhvacTakeoffDataSchema>;

export const localOperations = {
  "takeoffs.saved": {
    request: Schema.Struct({
      captureId: Schema.optional(Schema.String),
      document: Schema.optional(Schema.String),
      text: Schema.optional(Schema.Boolean),
    }),
    response: Schema.Unknown,
    displayName: "Saved Takeoffs captures",
    says: "Read durable geometry without Revit. With captureId, return that immutable dated capture. Otherwise list capture identities, times and documents; optional document filters the list. Migrated captures explicitly have unknown original target provenance and are never live evidence.",
    requestTypeName: "SavedTakeoffsRequest",
    responseTypeName: "TakeoffCapture",
    searchTerms: ["takeoffs", "saved", "capture", "offline", "geometry", "review"],
  },
  "rhvac.open": {
    request: rhvacPathRequestSchema,
    response: rhvacExtractSchema,
    displayName: "Open RHVAC Project",
    says: "Extract an Elite RHVAC .r10 Manual J project to JSON: building totals, systems, and rooms with identifiers. Runs the repo's 32-bit Jet lane; no Revit session needed.",
    costTier: "Bounded",
    requestTypeName: "RhvacPathRequest",
    responseTypeName: "RhvacExtractData",
    searchTerms: ["rhvac", "r10", "manual j", "open", "extract", "rooms", "loads"],
  },
  "rhvac.assemblies": {
    request: rhvacPathRequestSchema,
    response: rhvacAssemblyCatalogSchema,
    displayName: "RHVAC Assemblies",
    says: "Distinct construction assemblies per category (floors/roofs/walls/glass/doors) used in an .r10 file, with U-values (glass: + SHGC). The editor's assembly picker source.",
    costTier: "Bounded",
    requestTypeName: "RhvacPathRequest",
    responseTypeName: "RhvacAssemblyCatalogData",
    searchTerms: ["rhvac", "r10", "assemblies", "constructions", "u-value", "materials"],
  },
  "rhvac.sync": {
    request: rhvacSyncRequestSchema,
    response: rhvacSyncResultSchema,
    effect: "SessionWrite",
    displayName: "Sync RHVAC Project",
    says: "One atomic sync of an .r10 IN PLACE: seed systems, insert new rooms, update existing ones, optionally drop the template's blank seed room. Refuses while RHVAC holds the file, works on a copy, validates, then swaps with a timestamped backup. Returns each inserted room's assigned identifier plus the file identity to pair with Revit provenance.",
    costTier: "Mutation",
    requestTypeName: "RhvacSyncRequest",
    responseTypeName: "RhvacSyncResult",
    searchTerms: [
      "rhvac",
      "r10",
      "sync",
      "export",
      "insert",
      "rooms",
      "systems",
      "takeoff",
      "backup",
    ],
    effects: (input: RhvacSyncRequest) => [input.targetPath],
  },
  "rhvac.launch": {
    request: rhvacPathRequestSchema,
    response: rhvacLaunchResultSchema,
    effect: "SessionWrite",
    displayName: "Open .r10 in RHVAC",
    says: "Open an .r10 file with its Windows file association (Elite RHVAC). Fire-and-forget: the shell owns the app, and load recalculation is a manual step in RHVAC.",
    requestTypeName: "RhvacPathRequest",
    responseTypeName: "RhvacLaunchResult",
    searchTerms: ["rhvac", "r10", "launch", "open", "start", "elite", "shell"],
    effects: (input: RhvacPathRequest) => [input.path],
  },
  "rhvac.list": {
    request: rhvacListRequestSchema,
    response: rhvacListDataSchema,
    displayName: "List .r10 files",
    says: "List the .r10 Manual J project files in one host-visible folder. The legal-options source for a route's .r10 binding; a missing folder is an empty list with exists=false.",
    requestTypeName: "RhvacListRequest",
    responseTypeName: "RhvacListData",
    searchTerms: ["rhvac", "r10", "list", "folder", "files", "manual j"],
  },
  "rhvac.takeoff": {
    request: rhvacPathRequestSchema,
    response: rhvacTakeoffDataSchema,
    displayName: "RHVAC Takeoff Snapshots",
    says: "Raw takeoff TSV snapshots (<dir>/takeoff/*.tsv) and room-map.json found next to an .r10 file. Empty result when none exist.",
    requestTypeName: "RhvacPathRequest",
    responseTypeName: "RhvacTakeoffData",
    searchTerms: ["rhvac", "takeoff", "tsv", "room map", "plan", "polygons"],
  },
} as const;
