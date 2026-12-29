import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { Failed, runDrive, sha256File, type DocumentRow } from "../src/index.ts";
import { REPORT_V1, REPORT_V2, runBrowserStep, synthesizeReport } from "./j-rooms-fixtures.ts";

const OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });";
const USES = ["CFMSupplyActual", "CFMSupplyCooling", "CFMSupplyHeating"] as const;

interface LoadReportRoom {
  name: string;
  identifier: string;
  values: { CFMSupplyActual: { value: number } };
}

interface LoadReportResult {
  source: { fileName: string; sha256: string };
  rooms: LoadReportRoom[];
}

interface HouseRoomRow {
  name: string;
  subject: string;
  matchSaw: unknown;
  cfmSaw: unknown;
  offer: Record<string, number>;
  accepted: Array<{ cfm: number }>;
  review: { state: string } | null;
}

interface HouseValue {
  rooms: HouseRoomRow[];
  unread: unknown[];
  report: { sha256: string; saw: unknown };
}

function parseJRoomsArgs(argv: readonly string[]): {
  model: string;
  reportV1?: string;
  reportV2?: string;
} {
  let model = "snowdon-26";
  let reportV1: string | undefined;
  let reportV2: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--model" && i + 1 < argv.length) {
      model = argv[i + 1]!;
      i += 1;
    } else if (argv[i] === "--report-v1" && i + 1 < argv.length) {
      reportV1 = argv[i + 1]!;
      i += 1;
    } else if (argv[i] === "--report-v2" && i + 1 < argv.length) {
      reportV2 = argv[i + 1]!;
      i += 1;
    }
  }
  return { model, reportV1, reportV2 };
}

function findBlobFile(rootDir: string, sha: string): string | null {
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === sha && full.includes(join(".pe", "blobs"))) return full;
    }
  }
  return null;
}

await runDrive(
  "j-rooms",
  async (d) => {
    const opts = parseJRoomsArgs(d.args);
    await d.setup("--web", "--year", "2026", "--model", `${opts.model}=A.rvt`);
    await d.command("build Pe.Rhvac.Tool", [
      "python",
      "tools/workstation.py",
      "with-sdk-source",
      "--",
      "dotnet",
      "build",
      "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj",
      "-c",
      "Debug.R25",
      "-v",
      "q",
    ]);

    const shared = join(d.root, "shared");
    const project = `Projects/${d.tag}j-rooms`;
    mkdirSync(join(shared, "Software", "Pe.Tools", "Settings"), { recursive: true });
    mkdirSync(join(shared, project), { recursive: true });
    const firm = { PE_TOOLS_SHARED_ROOT: join(shared, "Software", "Pe.Tools") };
    await d.restartHost({ web: true, env: firm });

    const doc: DocumentRow = await d.document();
    const target = doc.key;
    const opened = await d.script<{ detached: boolean; workshared: boolean }>(
      "verify model copy is detached/local",
      OPENED,
      doc,
    );
    await d.check(
      "the model copy is apart from its central",
      opened.detached || !opened.workshared,
      opened,
    );
    await d.act("bind project folder", "project.home.set", { path: project }, doc);

    let v1Path: string;
    let v2Path: string;
    if (opts.reportV1 && opts.reportV2) {
      v1Path = join(d.root, `v1${extname(opts.reportV1)}`);
      v2Path = join(d.root, `v2${extname(opts.reportV2)}`);
      copyFileSync(opts.reportV1, v1Path);
      copyFileSync(opts.reportV2, v2Path);
    } else if (opts.reportV1 || opts.reportV2) {
      throw new Failed("pass both --report-v1 and --report-v2, or neither");
    } else {
      v1Path = await synthesizeReport(d, "v1", REPORT_V1);
      v2Path = await synthesizeReport(d, "v2", REPORT_V2);
    }

    const v1 = await d.read<LoadReportResult>(
      "read v1 load report",
      "loads.report",
      { path: v1Path },
      { limit: 300 },
    );
    const v2 = await d.read<LoadReportResult>(
      "read v2 load report",
      "loads.report",
      { path: v2Path },
      { limit: 300 },
    );
    await d.check(
      "v1 and v2 reports have distinct SHA-256 and 4 rooms",
      v1.source.sha256 !== v2.source.sha256 && v1.rooms.length >= 4 && v2.rooms.length >= 4,
      { v1: v1.source, v2: v2.source, rooms: [v1.rooms.length, v2.rooms.length] },
    );

    const house = (label: string) => d.value<HouseValue>(label, "rooms.house", doc);
    const drawRoom = async (name: string, view: string, west: number, south: number) => {
      const route = "/pe/route-state/rooms";
      const at = `?target=${encodeURIComponent(target)}`;
      const cur = await d.http<{ revision: number }>(
        `rooms revision for ${name}`,
        "GET",
        route + at,
      );
      await d.http(`stage room ${name}`, "POST", `${route}/apply${at}`, {
        expectedRevision: cur.revision,
        press: randomUUID(),
        label: `Draw ${name}`,
        patches: [
          {
            path: ["writeIntent", "rooms.draw", "edit"],
            value: {
              value: {
                view,
                name,
                loops: [
                  [
                    [west, south],
                    [west + 12, south],
                    [west + 12, south + 10],
                    [west, south + 10],
                  ],
                ],
              },
            },
          },
        ],
      });
      const next = await d.http<{ revision: number }>(
        `rooms new revision for ${name}`,
        "GET",
        route + at,
      );
      const work = {
        work: { key: { binding: "document", route: "rooms", target }, revision: next.revision },
      };
      const preview = await d.act<{ id: string }>(
        `preview room ${name}`,
        "rooms.draw.preview",
        work,
        doc,
      );
      await d.act(`draw room ${name}`, "rooms.draw", { ...work, previewRef: preview.id }, doc);
    };

    const plans = await d.value<{
      levels: Array<{ views: Array<{ view: string; type: string }> }>;
    }>("read floor plans", "rooms.plans", doc);
    const planView = plans.levels
      .flatMap((lv) => lv.views)
      .find((v) => v.type === "FloorPlan")?.view;
    await d.check("model has a FloorPlan view for Rooms", Boolean(planView), plans.levels);

    const targetRooms = v1.rooms.slice(0, 4);
    for (let idx = 0; idx < targetRooms.length; idx += 1) {
      await drawRoom(targetRooms[idx]!.name, planView!, idx * 14.0, 0.0);
    }

    const drawn = await house("read drawn rooms");
    const drawnByName = Object.fromEntries(drawn.rooms.map((r) => [r.name, r]));
    await d.check(
      "Rooms lists all drawn rooms with zero unread",
      targetRooms.every((r) => r.name in drawnByName) && drawn.unread.length === 0,
      { drawn: Object.keys(drawnByName).sort(), unread: drawn.unread },
    );

    const primary = targetRooms[0]!;
    const primaryRow = drawnByName[primary.name]!;
    const primaryId = `name:["${primary.identifier}"]`;

    await runBrowserStep(d, "match-and-accept", target, {
      view: planView!,
      roomSubject: primaryRow.subject,
      roomName: primary.name,
      reportPath: v1Path,
      reportFileName: "v1.r10",
      reportRoomId: primaryId,
      expectedCfm: primary.values.CFMSupplyActual.value,
    });

    const afterUi = await house("rooms after UI match and accept");
    const afterByName = Object.fromEntries(afterUi.rooms.map((r) => [r.name, r]));
    await d.check(
      "primary room matched and accepted via UI",
      afterByName[primary.name]!.accepted.length === 1 &&
        afterByName[primary.name]!.review?.state === "unchanged",
      afterByName[primary.name],
    );

    for (const room of targetRooms.slice(1)) {
      const row = afterByName[room.name]!;
      await d.act(
        `match ${room.name}`,
        "rooms.match",
        { room: row.subject, parts: [{ id: `name:["${room.identifier}"]` }], saw: row.matchSaw },
        doc,
      );
    }
    const matched = await house("rooms after matching remaining rooms");
    const matchedByName = Object.fromEntries(matched.rooms.map((r) => [r.name, r]));
    for (const room of targetRooms.slice(1)) {
      const row = matchedByName[room.name]!;
      await d.act(
        `accept ${room.name} cfm`,
        "rooms.accept-cfm",
        {
          room: row.subject,
          use: USES[0],
          report: matched.report.sha256,
          cfm: row.offer[USES[0]],
          saw: row.cfmSaw,
        },
        doc,
      );
    }

    const held = await house("all rooms accepted under v1");
    const targetNames = new Set(targetRooms.map((r) => r.name));
    await d.check(
      "every room is recorded and unchanged under v1",
      held.rooms
        .filter((row) => targetNames.has(row.name))
        .every((row) => row.accepted.length === 1 && row.review?.state === "unchanged"),
      held.rooms,
    );

    const homeInfo = await d.read<{ set: string }>(
      "model decision set",
      "project.home.get",
      {},
      { doc },
    );
    const place = { folder: project, set: homeInfo.set };
    const mine = (
      await d.act<{ result: { decisions: unknown[] } }>(
        "Host 1 reads decisions",
        "decisions.read",
        place,
      )
    ).result;
    const peer = await d.peer("b", ["--host-only"], { env: firm });
    const theirs = (
      await peer.act<{ result: { decisions: unknown[] } }>(
        "Host 2 reads decisions",
        "decisions.read",
        place,
      )
    ).result;
    await d.check(
      "Host 2 reads identical decisions from shared project folder",
      JSON.stringify(theirs) === JSON.stringify(mine) && theirs.decisions.length > 0,
      { host1: mine.decisions.length, host2: theirs.decisions.length },
    );

    const v1Sha = v1.source.sha256;
    const blobPath = findBlobFile(join(shared, project), v1Sha);
    await d.check("v1 report is stored in shared .pe/blobs/<sha>", Boolean(blobPath), blobPath);
    await d.check("shared blob bytes match v1 SHA-256", sha256File(blobPath!) === v1Sha, blobPath);
    const peerRead = await peer.read<LoadReportResult>(
      "Host 2 reads shared blob by SHA",
      "loads.report",
      { path: blobPath },
      { limit: 300 },
    );
    await d.check(
      "Host 2 reads identical rooms and SHA from nameless .pe/blobs/<sha>",
      peerRead.source.sha256 === v1Sha &&
        JSON.stringify(peerRead.rooms) === JSON.stringify(v1.rooms),
      { source: peerRead.source, rooms: peerRead.rooms.length },
    );

    const v2Source = { fileName: v2.source.fileName, sha256: v2.source.sha256 };
    await d.act(
      "choose revised v2 report",
      "decisions.record",
      {
        decision: {
          kind: "value",
          key: { product: "loads", cell: "report", subject: 'name:["project"]' },
          label: "Load report",
          value: v2Source,
          why: "",
          citations: [{ path: v2Path, sha256: v2Source.sha256, label: v2Source.fileName }],
        },
        saw: held.report.saw,
      },
      doc,
    );

    const flagged = await house("rooms under revised v2 report");
    const flaggedByName = Object.fromEntries(flagged.rooms.map((r) => [r.name, r]));
    const v1Actual = Object.fromEntries(
      targetRooms.map((r) => [r.name, r.values.CFMSupplyActual.value]),
    );
    const v2Actual = Object.fromEntries(
      v2.rooms
        .filter((r) => r.name in v1Actual)
        .map((r) => [r.name, r.values.CFMSupplyActual.value]),
    );
    await d.check(
      "revised report flags ONLY changed rooms and moves no accepted CFM",
      Object.keys(v1Actual).every(
        (name) =>
          (flaggedByName[name]!.review?.state === "changed") ===
            (v1Actual[name] !== v2Actual[name]) &&
          flaggedByName[name]!.accepted[0]?.cfm === v1Actual[name],
      ),
      Object.fromEntries(
        Object.keys(v1Actual).map((n) => [
          n,
          { accepted: flaggedByName[n]!.accepted, review: flaggedByName[n]!.review },
        ]),
      ),
    );

    await runBrowserStep(d, "flagged-keep-withdraw", target, {
      view: planView!,
      roomSubject: primaryRow.subject,
      roomName: primary.name,
      reportFileName: "v2.r10",
      oldCfm: v1Actual[primary.name],
      newCfm: v2Actual[primary.name],
    });

    const settled = await house("rooms after Keep and Withdraw");
    const settledByName = Object.fromEntries(settled.rooms.map((r) => [r.name, r]));
    await d.check(
      "withdrawn primary room holds no accepted CFM and no flag",
      settledByName[primary.name]!.accepted.length === 0 &&
        settledByName[primary.name]!.review === null,
      settledByName[primary.name],
    );
    await d.check(
      "unchanged room remains unchanged and other changed rooms stay flagged",
      Object.keys(v1Actual)
        .filter((name) => name !== primary.name)
        .every(
          (name) =>
            (settledByName[name]!.review?.state === "changed") ===
            (v1Actual[name] !== v2Actual[name]),
        ),
      Object.fromEntries(Object.keys(v1Actual).map((n) => [n, settledByName[n]!.review])),
    );
    const shotPath = join(d.evidence, "j-rooms-flagged.png");
    await d.check(
      "judgeable screenshot ev/j-rooms-flagged.png was saved",
      existsSync(shotPath) && statSync(shotPath).size > 1000,
    );
  },
  { needs: "windows-desk" },
);
