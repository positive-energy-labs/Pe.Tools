import { bundledPeaSkills } from "@pe/product-catalog/skills";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  SESSION_ID,
  jsonReply,
  openMcpSession,
} from "./action-host.ts";
import { runAction, runHost } from "./run-helpers.ts";

test("Pea can recover from a prefixed action, a denied Pod write and a script used as a member", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  try {
    const pea = await openMcpSession(host.baseUrl, {});
    const page = "duct-shape";
    const pod = "shape-tool";
    const html = "<!doctype html><title>Duct shape</title><p>Round</p>";
    const made = await runHost(pea, "page.publish", {
      body: { kind: "page", slug: page, title: "Duct shape", html },
    });
    expect(made.isError, made.text).toBe(false);
    const scratch = join(host.userHome, "Pages", page, "index.html");
    expect(readFileSync(scratch, "utf8")).toBe(html);
    const input = { page, id: pod };
    for (const extra of [{}, { id: crypto.randomUUID(), target: { kind: "host" } }]) {
      const bad = await runHost(pea, "actions.admit", {
        body: { key: "op:pod.promote", input, ...extra },
      });
      expect(bad.isError, bad.text).toBe(true);
      expect(bad.text).toContain("Omit the op: prefix");
      expect(bad.parsed.error).toContain(
        'host("actions.admit", { body: { id: crypto.randomUUID(), key: "pod.promote", target: { kind: "host" }',
      );
      expect(bad.parsed.error).toContain(JSON.stringify(input));
    }
    const skill = bundledPeaSkills.find((s) => s.name === "make-page")!.content;
    const source = /```ts\n([\s\S]*?)\n```/.exec(skill)![1];
    const moved = await pea.callTool("run", { mode: "commit", source, input });
    expect(moved.parsed.result, moved.text).toMatchObject({ state: "succeeded" });
    const dir = join(host.userHome, "Pods", pod);
    expect(existsSync(scratch)).toBe(false);
    expect(readFileSync(join(dir, "pages", page, "index.html"), "utf8")).toBe(html);
    const denied = await pea.callTool("run", {
      mode: "commit",
      source: 'import fs from "node:fs";export default dir=>fs.mkdirSync(dir,{recursive:true})',
      input: join(dir, "src"),
    });
    expect(denied.isError, denied.text).toBe(true);
    expect(denied.text).toContain("pod.member.write");
    expect(denied.text).toContain("pod.member.save");
    expect(denied.text).toContain("file tools on the Host machine");
    expect(denied.text).not.toContain("--allow-fs-write");
    expect(existsSync(join(dir, "src"))).toBe(false);
    const path = "src/echo.ts";
    const content = "console.log(JSON.stringify(JSON.parse(process.argv[2]).size))";
    const wrote = await runAction(
      pea,
      "pod.member.write",
      { pod, path, content },
      { kind: "host" },
    );
    expect(wrote.parsed.result, wrote.text).toMatchObject({ state: "succeeded" });
    expect(readFileSync(join(dir, path), "utf8")).toBe(content);
    const read = await runHost(pea, "operation.call", {
      body: { key: "pod.member.read", request: { pod, path } },
    });
    expect(read.parsed.result, read.text).toMatchObject({ content, sha256: expect.any(String) });
    const amended = content.replace(".size", ".diameter");
    const saved = await runAction(
      pea,
      "pod.member.save",
      {
        pod,
        path,
        content: amended,
        expectedSha256: (read.parsed.result as { sha256: string }).sha256,
      },
      { kind: "host" },
    );
    expect(saved.parsed.result, saved.text).toMatchObject({ state: "succeeded" });
    expect(readFileSync(join(dir, path), "utf8")).toBe(amended);
    const manifest = join(dir, "pod.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        ...JSON.parse(readFileSync(manifest, "utf8")),
        entrypoints: [{ sourcePath: path }],
      }),
    );
    const key = "script:@" + pod + "/" + path;
    const wrong = await pea.callTool("run", {
      member: "script:@shape-tool/src/Units.cs",
      documentKey: DOC_KEY,
      input: {},
    });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("pages.launch");
    expect(wrong.text).toContain("key, fence, session: sessionId");
    const inventory = await runHost(pea, "reads.value", {
      body: { read: "host.resource", args: { kind: "inventory" } },
    });
    expect(inventory.parsed.result, inventory.text).toMatchObject({
      value: {
        sessions: [
          {
            sessionId: SESSION_ID,
            connected: true,
            openDocuments: [{ key: DOC_KEY, fence: DOC_FENCE }],
          },
        ],
      },
    });
    const ts = await pea.callTool("run", { member: key });
    expect(ts.isError).toBe(true);
    expect(ts.text).toContain("pages.launch");
    expect(ts.text).not.toContain("fence");
    const launch = await runHost(pea, "pages.launch", {
      body: { key, input: { input: { diameter: 42 } } },
    });
    expect(launch.parsed.result, launch.text).toMatchObject({
      kind: "executed",
      result: { kind: "immediate", data: { exitCode: 0, output: 42 } },
    });
  } finally {
    await host.close();
  }
}, 60_000);
