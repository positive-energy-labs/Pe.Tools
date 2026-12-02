import { reveal } from "@pe/host-contracts/credential-read";
import { serviceHeaders } from "./callers.ts";
import { expect, test } from "vite-plus/test";
import { readRequestIdentity, type IdentityOptions } from "../src/request-identity.ts";
import {
  createDevices,
  deviceCredential,
  devicesKind,
  DEVICE_COOKIE,
} from "../src/remote-device.ts";
import { redactDiagnosticText } from "@pe/agent-contracts/diagnostic-redaction";
import { stateTree } from "@pe/host-contracts/service-identity";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const options: IdentityOptions = {
  port: () => 5180,
  frontendOrigin: undefined,
  share: {
    observe: () => {},
    read: async () => ({
      desired: "on",
      state: "on",
      url: "https://box.tailabc.ts.net",
      allowRemoteAdministration: false,
      refusal: null,
      callers: [],
      refused: [],
    }),
  },
};
const remote = { host: "box.tailabc.ts.net", "tailscale-user-login": "person@example.com" };

test("host-issued device credentials are masked in unlabeled diagnostics", () => {
  const devices = createDevices();
  const { token } = devices.claim(devices.pair("mcp").code, "Fixture", "ssh");
  const fake = reveal(token);
  expect(deviceCredential({ authorization: `Bearer ${fake}` })?.audience).toBe("mcp");
  expect(redactDiagnosticText(`Device error ${fake}`)).toBe("Device error [redacted]");
});

test("five wrong attempts exhaust a code across transports, including the correct sixth attempt", () => {
  const devices = createDevices();
  const pairing = devices.pair("browser");
  for (let index = 0; index < 5; index++)
    expect(() => devices.claim("WRONG", "Laptop", index % 2 ? "ssh" : "lan")).toThrow(
      "device.pairing",
    );
  expect(() => devices.claim(pairing.code, "Laptop", "tailnet")).toThrow("attempt");
  const renewed = devices.pair("browser");
  expect(devices.claim(renewed.code.toLowerCase(), "Laptop", "lan").session.label).toBe("Laptop");
});

test("access-084: one device persists across LAN, tailnet and SSH; revoke refuses its next request", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-k-device-"));
  try {
    const file = devicesKind.in(stateTree(root), "test");
    const path = file.path;
    let devices = createDevices(file);
    const pairing = devices.pair("browser");
    const claimed = devices.claim(
      pairing.code,
      "Office laptop",
      "tailnet",
      remote["tailscale-user-login"],
    );
    expect(() => devices.claim(pairing.code, "Replay", "tailnet")).toThrow("device.pairing");
    expect(readFileSync(path, "utf8")).not.toContain(reveal(claimed.token));
    devices = createDevices(file);
    expect(devices.list().environmentId).toBe(pairing.environmentId);
    const settings = { ...options, devices };
    expect(
      await readRequestIdentity(
        { ...remote, cookie: `${DEVICE_COOKIE}=${reveal(claimed.token)}` },
        "/pe/threads",
        settings,
      ),
    ).toMatchObject({
      device: claimed.session.id,
      caller: { kind: "human", device: claimed.session.id },
    });
    // A host name that is neither loopback nor the sharing authority is no door (remote ingress
    // was deleted in homes slice 4), even with a paired credential.
    for (const host of ["office.lan:5180", "localhost:65180"])
      expect(
        await readRequestIdentity(
          { host, cookie: `${DEVICE_COOKIE}=${reveal(claimed.token)}` },
          "/pe/threads",
          settings,
        ),
      ).toMatchObject({ refusal: { code: "identity.host" } });
    expect(devices.list().sessions).toHaveLength(1);
    expect(devices.list().sessions[0]?.transports).toEqual(["tailnet"]);
    devices.revoke(claimed.session.id);
    expect(
      await readRequestIdentity(
        { ...remote, cookie: `${DEVICE_COOKIE}=${reveal(claimed.token)}` },
        "/pe/threads",
        settings,
      ),
    ).toMatchObject({ refusal: { code: "device.revoked" } });
    expect(() => createDevices(file).authenticate(reveal(claimed.token), "ssh")).toThrow(
      "device.revoked",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("access-005/006: paired remote browser cannot grant rw or reach local pairing administration", async () => {
  const devices = createDevices();
  const claimed = devices.claim(devices.pair("browser").code, "Laptop", "tailnet");
  const headers = {
    ...remote,
    cookie: `${DEVICE_COOKIE}=${reveal(claimed.token)}`,
    ...serviceHeaders(),
  };
  expect(
    await readRequestIdentity(headers, "/pe/share/pair", { ...options, devices }, "POST"),
  ).toHaveProperty("refusal");
  const send = (allowRemoteAdministration: boolean) =>
    readRequestIdentity(
      headers,
      "/pe/agent-sessions/send",
      {
        ...options,
        devices,
        share: {
          ...options.share,
          read: async () => ({ ...(await options.share.read()), allowRemoteAdministration }),
        },
      },
      "POST",
    );
  const remoteSend = await send(false);
  expect(remoteSend).toMatchObject({ caller: { kind: "human" } });
});

test("access-029/030: shared content navigation never grants host control", async () => {
  expect(
    await readRequestIdentity(
      { ...remote, accept: "text/html", "sec-fetch-mode": "navigate" },
      "/pages/example/",
      options,
    ),
  ).toMatchObject({ caller: { kind: "anonymous" } });
  expect(await readRequestIdentity(remote, "/pages/example/act", options, "POST")).toMatchObject({
    refusal: { code: "device.unpaired" },
  });
});

test("pairing expires, and credentials cannot cross browser/MCP audiences or tailnet users", async () => {
  let now = Date.now();
  const devices = createDevices(undefined, () => now);
  const expired = devices.pair("browser");
  now += 5 * 60_000;
  expect(() => devices.claim(expired.code, "Laptop", "lan")).toThrow("device.pairing");
  const claimed = devices.claim(devices.pair("browser").code, "Laptop", "tailnet", "owner");
  expect(() => devices.authenticate(reveal(claimed.token), "tailnet", "stranger")).toThrow(
    "device.unpaired",
  );
  expect(
    await readRequestIdentity(
      {
        ...remote,
        "tailscale-user-login": "owner",
        authorization: `Bearer ${reveal(claimed.token)}`,
      },
      "/mcp",
      { ...options, devices },
      "POST",
    ),
  ).toMatchObject({ refusal: { code: "device.unpaired" } });
});
