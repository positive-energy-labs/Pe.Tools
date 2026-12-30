import type { Machine, NativeProcess } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import type { ProofHost } from "./src/host.ts";
import { ProofError } from "./src/outcome.ts";
import { withRevit } from "./src/with-revit.ts";

const TITLE = "Pe proof question";
const ASK = `using Autodesk.Revit.DB; using Autodesk.Revit.UI; using Autodesk.Revit.UI.Events;
var model = doc; EventHandler<IdlingEventArgs>? once = null;
once = (_, _) => {
  app.Idling -= once;
  var answer = new TaskDialog("${TITLE}") { MainContent = "Which name does the project get?", TitleAutoPrefix = false,
    CommonButtons = TaskDialogCommonButtons.Yes | TaskDialogCommonButtons.No | TaskDialogCommonButtons.Cancel, DefaultButton = TaskDialogResult.Yes }.Show();
  using var change = new Transaction(model, "Proof: answer"); change.Start();
  model.ProjectInformation.Name = "answered " + answer; change.Commit();
}; app.Idling += once; Result(new { asked = true });`;
const NAME = "Result(new { name = doc.ProjectInformation.Name });";
const want = { year: 2026, model: "snowdon-26", screen: true } as const;
type Dialog = { readonly hwndHex: string; readonly title: string };
const titled = <T extends { readonly title: string }>(rows: readonly T[] | null | undefined) =>
  rows?.filter((d) => d.title === TITLE);
const dialogsUrl = (id: string) =>
  `/instances/readings?${new URLSearchParams({ read: "dialogs", session: JSON.stringify({ id }) })}`;
async function readDialogs(host: ProofHost, id: string) {
  const res = await host.fetch(dialogsUrl(id));
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as {
    process: NativeProcess;
    dialogs: readonly Dialog[] | null;
    dialogsUnread: string | null;
  };
}
async function machineDialog(host: ProofHost, pid: number) {
  const res = await host.fetch("/pe/reads/value", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ read: "host.resource", args: { kind: "machine" } }),
  });
  const text = await res.text();
  if (res.status !== 200) {
    if (text.includes("awaiting the current inventory")) return undefined;
    throw Error(`Machine reading HTTP ${res.status}: ${text}`);
  }
  const { value: m } = JSON.parse(text) as { value: Machine };
  if (m.revit.sessions === null && m.legs.sessions?.error)
    throw Error(`Machine census could not read sessions: ${m.legs.sessions.error}`);
  return titled(m.revit.sessions?.find((s) => s.row.process?.pid === pid)?.row.dialogs)?.[0];
}

test(
  "Host reads and answers a blocking dialog in our own Revit, and Revit takes that branch",
  withRevit(want, async ({ host, revit, script, signal }) => {
    const { pid, launchId, client } = revit;
    if ((await client.seatStatus(signal)).isDesktopLocked)
      throw new ProofError("deferred", "An unlocked desktop is needed to answer Revit dialogs.");
    const sdk = async () => titled((await client.seatDialogs(pid, signal)).dialogs);
    const quiet = await readDialogs(host, launchId);
    expect(quiet).toMatchObject({ process: { pid }, dialogsUnread: null });
    expect((await host.fetch(dialogsUrl("no-such-session"))).status).toBe(503);
    revit.expectWindow(/^Pe proof question$/);
    for (const [answer, expectedName] of [
      [{ press: "No" }, "answered No"],
      [{ close: true }, "answered Cancel"],
    ] as const) {
      await script(ASK);
      let dialog: Awaited<ReturnType<typeof machineDialog>>;
      await expect.poll(async () => (dialog = await machineDialog(host, pid))).toBeDefined();
      expect(dialog!.bodyText).toContain("Which name");
      const buttons = dialog!.buttons.map((b) => b.text);
      expect(buttons).toEqual(expect.arrayContaining(["Yes", "No", "Cancel"]));
      const read = await readDialogs(host, launchId);
      expect(titled(read.dialogs)).toMatchObject([{ hwndHex: dialog!.hwndHex }]);
      expect(await sdk()).toMatchObject([{ hwndHex: dialog!.hwndHex }]);
      const receipt = (await host.run("instances.answer", {
        session: { selection: { id: launchId }, process: read.process },
        hwnd: dialog!.hwndHex,
        ...answer,
      })) as { remaining: readonly Dialog[] | null };
      expect(receipt).toMatchObject({
        window: { hwndHex: dialog!.hwndHex, title: TITLE },
        answer: "press" in answer ? { pressed: answer.press } : { closed: true },
        disappeared: true,
      });
      expect(titled(receipt.remaining)).toEqual([]);
      expect(await sdk()).toEqual([]);
      await expect.poll(() => script<{ name: string }>(NAME)).toEqual({ name: expectedName });
    }
  }),
);
